import assert from "node:assert/strict";
import test from "node:test";
import {
  interruptProvider,
  verifyRefreshRestarts,
} from "../../lib/refresh-restart-browser.mjs";

test("interruption requires the owned provider to exit by SIGKILL", async () => {
  const signals = [];
  const provider = {
    signal: (signal) => signals.push(signal) > 0,
    done: Promise.resolve({ code: null, signal: "SIGKILL" }),
  };
  await interruptProvider(provider);
  assert.deepEqual(signals, ["SIGKILL"]);
  await assert.rejects(interruptProvider({ ...provider, signal: () => false }));
  await assert.rejects(
    interruptProvider({
      ...provider,
      done: Promise.resolve({ code: 0, signal: null }),
    }),
  );
});

const issued = {
  revoked: false,
  consumed: [false],
  access: [0],
  audit: ["refresh_issued:0"],
};
const rotated = {
  revoked: false,
  consumed: [true, false],
  access: [0, 1],
  audit: [...issued.audit, "refresh_rotated:1"],
};
const replayed = {
  ...rotated,
  revoked: true,
  audit: [...rotated.audit, "refresh_replayed:0"],
};

function fixture(states = [issued, rotated, replayed]) {
  const events = [];
  const family = "00000000-0000-4000-8000-000000000002";
  const request = Promise.withResolvers();
  let rotations = 0;
  const options = {
    client: "00000000-0000-4000-8000-000000000001",
    runSql: async (sql) => {
      if (sql.includes("CREATE TRIGGER")) {
        assert.ok(sql.includes(family));
        events.push("install");
      } else if (sql.includes("DROP TRIGGER")) {
        events.push("remove");
      } else if (sql.includes("pg_stat_activity")) {
        events.push("pause");
        return { stdout: "1\n" };
      } else if (sql.includes("json_build_object")) {
        events.push("inspect");
        return { stdout: JSON.stringify(states.shift()) };
      } else {
        assert.ok(sql.includes(options.client));
        return { stdout: family };
      }
    },
    rotate: async (discard) => {
      events.push(discard ? "discard" : "rotate");
      rotations++;
      if (rotations === 1) {
        const timer = setTimeout(
          () => request.reject(new Error("Fixture request timed out.")),
          1000,
        );
        return request.promise.finally(() => clearTimeout(timer));
      }
      if (rotations === 2) return { status: 200 };
      return { status: 400, body: { error: "invalid_grant" } };
    },
    provider: {
      interrupt: async () => {
        events.push("interrupt");
        request.reject(new Error("Reference request failed."));
      },
      start: async () => {
        events.push("start");
      },
    },
    profile: async () => {
      events.push("profile");
      return { status: rotations === 3 ? 401 : 200 };
    },
    assertApiJsonResponse: () => {},
  };
  return { options, events, request };
}

test("wait for the interrupted transaction before restart and verify rotation before replay", async () => {
  const { options, events } = fixture();
  await verifyRefreshRestarts(options);
  assert.deepEqual(events, [
    "install",
    "rotate",
    "pause",
    "interrupt",
    "remove",
    "start",
    "inspect",
    "discard",
    "interrupt",
    "start",
    "inspect",
    "profile",
    "rotate",
    "inspect",
    "profile",
  ]);
});

test("the provider stays stopped when the rollback barrier fails", async () => {
  const { options, events } = fixture();
  const sql = options.runSql;
  options.runSql = async (statement) => {
    if (statement.includes("DROP TRIGGER")) throw new Error("lock timeout");
    return sql(statement);
  };
  await assert.rejects(verifyRefreshRestarts(options), AggregateError);
  assert.deepEqual(events, ["install", "rotate", "pause", "interrupt"]);
});

test("a completed response is never evidence of a pre-commit interruption", async () => {
  const { options, events, request } = fixture();
  request.resolve({ status: 503 });
  await assert.rejects(verifyRefreshRestarts(options));
  assert.ok(events.includes("remove"));
  assert.ok(!events.includes("discard"));
});

test("failure to observe the pause cleans up without interrupting the provider", async () => {
  const { options, events, request } = fixture();
  const sql = options.runSql;
  options.runSql = async (statement) => {
    if (statement.includes("pg_stat_activity")) {
      request.resolve({ status: 503 });
      throw new Error("probe failed");
    }
    return sql(statement);
  };
  await assert.rejects(verifyRefreshRestarts(options), /probe failed/);
  assert.deepEqual(events, ["install", "rotate", "remove"]);
});

test("cancellation during setup removes the pause without starting a rotation", async () => {
  const { options, events, request } = fixture();
  const controller = new AbortController();
  options.signal = controller.signal;
  const sql = options.runSql;
  options.runSql = async (statement, config) => {
    if (statement.includes("CREATE TRIGGER")) controller.abort();
    if (statement.includes("DROP TRIGGER")) {
      assert.ok(config.signal instanceof AbortSignal);
      assert.equal(config.signal.aborted, false);
    }
    return sql(statement);
  };
  request.resolve({ status: 503 });
  await assert.rejects(verifyRefreshRestarts(options), { name: "AbortError" });
  assert.deepEqual(events, ["install", "remove"]);
});

test("reject ambiguous or malformed family identities before installing a pause", async () => {
  for (const stdout of [
    "",
    "00000000-0000-4000-8000-000000000001\n00000000-0000-4000-8000-000000000002",
    "private fixture details",
  ]) {
    const { options } = fixture();
    let calls = 0;
    options.runSql = async () => {
      calls++;
      return { stdout };
    };
    await assert.rejects(
      verifyRefreshRestarts(options),
      (error) => !error.message.includes("private fixture details"),
    );
    assert.equal(calls, 1);
  }
});

test("partial writes and missing replay audit both fail qualification", async () => {
  for (const states of [
    [{ ...issued, consumed: [true] }],
    [issued, { ...rotated, access: [0] }],
    [issued, rotated, { ...replayed, audit: rotated.audit }],
  ]) {
    const { options } = fixture(states);
    await assert.rejects(verifyRefreshRestarts(options), assert.AssertionError);
  }
});
