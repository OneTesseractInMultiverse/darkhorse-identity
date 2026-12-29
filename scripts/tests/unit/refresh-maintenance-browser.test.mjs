import assert from "node:assert/strict";
import test from "node:test";
import {
  refreshFailureMonitor,
  terminateProvider,
  verifyRefreshMaintenance,
} from "../../lib/refresh-maintenance-browser.mjs";

const message =
  "Refresh credential cleanup unavailable; retrying next interval.";

test("only an exact complete retry diagnostic counts across stderr chunks", () => {
  const forwarded = [];
  const monitor = refreshFailureMonitor((data) => forwarded.push(data));
  const input = [
    "x".repeat(10000),
    message + "\n",
    "other\n" + message.slice(0, 8),
    message.slice(8),
    "\n" + message + " private detail\n",
    message + "\n",
  ].map((part) => Buffer.from(part));
  for (const [i, chunk] of input.entries()) {
    monitor.accept(chunk);
    assert.equal(monitor.count(), [0, 0, 0, 0, 1, 2][i]);
  }
  assert.deepEqual(forwarded, input);
  assert.equal(refreshFailureMonitor().count(), 0);
});

test("only a clean owned SIGTERM exit qualifies as a graceful shutdown", async () => {
  const signals = [];
  const child = {
    signal: (signal) => signals.push(signal) > 0,
    done: Promise.resolve({ code: 0, signal: null }),
  };
  await terminateProvider(child);
  assert.deepEqual(signals, ["SIGTERM"]);
  await assert.rejects(terminateProvider({ ...child, signal: () => false }));
  for (const exit of [
    { code: 1, signal: null },
    { code: null, signal: "SIGTERM" },
    { code: null, signal: "SIGKILL" },
  ]) {
    await assert.rejects(
      terminateProvider({ ...child, done: Promise.resolve(exit) }),
    );
  }
  await assert.rejects(
    terminateProvider({ ...child, done: new Promise(() => {}) }, 1),
    /exit/,
  );
});

function setup() {
  const steps = [];
  const abort = new AbortController();
  let restarts = 0;
  let failures = 0;
  const fixture = {
    prepare: async () => steps.push("prepare"),
    attempts: async () => {
      steps.push("attempts");
      return 1;
    },
    intact: async () => steps.push("intact"),
    paused: async () => {
      steps.push("pause");
      return true;
    },
    cleanup: async (signal) => {
      assert.equal(signal.aborted, false);
      assert.notEqual(signal, abort.signal);
      steps.push("cleanup");
    },
    swept: async () => {
      steps.push("swept");
      return true;
    },
  };
  const provider = {
    failures: () => (restarts ? 0 : failures),
    shutdown: async () => steps.push("shutdown"),
    start: async () => {
      steps.push("restart");
      restarts++;
    },
  };
  const sleep = async () => {
    failures = 1;
  };
  const options = { fixture, provider, signal: abort.signal, sleep };
  return { steps, options, abort };
}

test("observe failure and same-process retry before shutdown, rollback and restart", async () => {
  const { steps, options } = setup();
  await verifyRefreshMaintenance(options);
  assert.deepEqual(steps, [
    "prepare",
    "attempts",
    "intact",
    "pause",
    "shutdown",
    "cleanup",
    "intact",
    "restart",
    "swept",
  ]);
});

test("missing failure or pause never qualifies and cancellation still removes probes", async () => {
  for (const stage of ["prepare", "pause", "diagnostic"]) {
    const { steps, options, abort } = setup();
    if (stage === "prepare")
      options.fixture.prepare = async () => abort.abort();
    if (stage === "diagnostic") options.sleep = async () => abort.abort();
    if (stage === "pause")
      options.fixture.paused = async () => {
        abort.abort();
        return false;
      };
    await assert.rejects(verifyRefreshMaintenance(options), {
      name: "AbortError",
    });
    assert.equal(steps.at(-1), "cleanup");
    assert.ok(!steps.includes("shutdown"));
  }
});

test("the second sweep has polling headroom even if both SQL checks use their full deadlines", async () => {
  const { options } = setup();
  const sleeps = [];
  const original = options.sleep;
  options.sleep = async (ms, ...args) => {
    sleeps.push(ms);
    await original(ms, ...args);
  };
  await verifyRefreshMaintenance(options);
  // There are two five-second database checks before the retry wait.
  // Leave at least ten more seconds before the fixed one-minute tick.
  assert.ok(sleeps[1] + 2 * 5000 <= 50000);
});

test("refuse restart after ambiguous attempt, missing rollback, failed shutdown or blocked teardown", async () => {
  for (const stage of ["attempts", "rollback", "shutdown", "cleanup"]) {
    const { steps, options } = setup();
    if (stage === "attempts") options.fixture.attempts = async () => 2;
    if (stage === "rollback")
      options.fixture.intact = async () => {
        if (steps.includes("cleanup")) throw Error("changed state");
      };
    if (stage === "shutdown")
      options.provider.shutdown = async () => {
        throw Error("exit");
      };
    if (stage === "cleanup")
      options.fixture.cleanup = async () => {
        throw Error("locked");
      };
    await assert.rejects(verifyRefreshMaintenance(options));
    assert.ok(!steps.includes("restart"));
    if (stage !== "cleanup") assert.ok(steps.includes("cleanup"));
  }
});

test("restart needs a successful sweep without new failures", async () => {
  for (const reason of ["database", "diagnostic"]) {
    const { options, steps } = setup();
    options.fixture.swept = async () => {
      if (reason === "database") throw Error("lost audit");
      options.provider.failures = () => 1;
      return true;
    };
    await assert.rejects(verifyRefreshMaintenance(options));
    assert.ok(steps.includes("restart"));
  }
});
