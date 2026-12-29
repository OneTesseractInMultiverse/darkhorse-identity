import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { closeBrowserResources } from "./browser-cleanup.mjs";

const diagnostic = Buffer.from(
  "Refresh credential cleanup unavailable; retrying next interval.",
);

// Forward all stderr to the existing disclosure check. Retain only the
// position in an exact line match and a count for the current child.
export function refreshFailureMonitor(
  forward = (data) => process.stderr.write(data),
) {
  let matches = 0;
  let position = 0;
  function accept(chunk) {
    forward(chunk);
    for (const byte of chunk) {
      if (byte === 10) {
        if (position === diagnostic.length) matches++;
        position = 0;
      } else if (position >= 0) {
        position = diagnostic[position] === byte ? position + 1 : -1;
      }
    }
  }
  return { accept, count: () => matches };
}

// Never count the supervisor's forced teardown as graceful cancellation.
export async function terminateProvider(server, timeoutMs = 2000) {
  assert.ok(server.signal("SIGTERM"), "Provider was not running.");
  let timer;
  try {
    const exit = await Promise.race([
      server.done,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Provider did not exit gracefully.")),
          timeoutMs,
        );
      }),
    ]);
    assert.deepEqual(exit, { code: 0, signal: null });
  } finally {
    clearTimeout(timer);
  }
}

function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function nextTick({ signal, sleep }, probe, initialDelay = 0) {
  const timer = deadline(signal, 75000);
  timer.throwIfAborted();
  if (initialDelay) await sleep(initialDelay, undefined, { signal: timer });
  for (;;) {
    timer.throwIfAborted();
    const result = await probe(timer);
    timer.throwIfAborted();
    if (result) return;
    await sleep(200, undefined, { signal: timer });
  }
}

async function interruptRetry(options) {
  const { provider, fixture, signal } = options;
  assert.equal(provider.failures(), 0);
  await fixture.prepare(deadline(signal, 10000));
  await nextTick(options, () => provider.failures() > 0);
  assert.equal(provider.failures(), 1);
  assert.equal(await fixture.attempts(deadline(signal, 5000)), 1);
  await fixture.intact(deadline(signal, 5000));

  // The two probes above can take ten seconds of the minute between ticks.
  // Start polling early enough to observe the second DELETE while it is open.
  await nextTick(options, fixture.paused, 40000);
  assert.equal(provider.failures(), 1);
  await provider.shutdown();
  assert.equal(provider.failures(), 1);
}

export async function verifyRefreshMaintenance({
  fixture,
  provider,
  signal,
  sleep = delay,
}) {
  signal?.throwIfAborted();
  const options = { fixture, provider, signal, sleep };
  let failure;
  try {
    await interruptRetry(options);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // PostgreSQL can keep running a statement after the client exits.
    // Dropping the trigger drains that transaction even on cancellation.
    await closeBrowserResources(
      [() => fixture.cleanup(AbortSignal.timeout(10000))],
      failure,
    );
  }
  signal?.throwIfAborted();
  await fixture.intact(deadline(signal, 5000));
  await provider.start();
  await nextTick(options, fixture.swept, 50000);
  assert.equal(provider.failures(), 0);
}
