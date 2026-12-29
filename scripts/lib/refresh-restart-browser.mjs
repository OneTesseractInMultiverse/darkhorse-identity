import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { closeBrowserResources } from "./browser-cleanup.mjs";

// Signal only the child owned by this browser run. A normal exit cannot
// satisfy the interruption check, even if a replacement becomes healthy.
export async function interruptProvider(server) {
  assert.ok(server.signal("SIGKILL"), "Provider was not running.");
  let timer;
  try {
    const exit = await Promise.race([
      server.done,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Provider did not exit.")),
          5000,
        );
      }),
    ]);
    assert.equal(exit.signal, "SIGKILL");
  } finally {
    clearTimeout(timer);
  }
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const paused = `SELECT count(*) FROM pg_stat_activity
  WHERE datname=current_database() AND application_name='darkhorse'
    AND state='active' AND wait_event='PgSleep'
    AND query LIKE 'INSERT INTO token_audit(%'`;

function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function interruptRotation({
  family,
  runSql,
  read,
  rotate,
  provider,
  signal,
}) {
  let pending, failure;
  try {
    // The audit insert follows consumption and both replacement writes. The
    // fixture pauses only this family, below the server's 5s statement limit.
    await runSql(
      `BEGIN; SET LOCAL lock_timeout='3s';
      CREATE FUNCTION browser_pause_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
      CREATE TRIGGER browser_pause_rotation AFTER INSERT ON token_audit
        FOR EACH ROW WHEN (NEW.event='refresh_rotated' AND NEW.refresh_family_id='${family}')
        EXECUTE FUNCTION browser_pause_rotation();
      COMMIT;`,
      { signal: deadline(signal, 6000) },
    );
    signal?.throwIfAborted();
    const started = performance.now();
    const probe = deadline(signal, 3000);
    let settled = false;
    pending = rotate(false)
      .then(
        () => false,
        (error) =>
          error.message === "Reference request failed." &&
          performance.now() - started < 4500,
      )
      .finally(() => {
        settled = true;
      });
    for (;;) {
      const waiting = await read(paused, probe);
      probe.throwIfAborted();
      assert.ok(
        !settled && performance.now() - started < 3000,
        "Rotation did not reach the audit pause in time.",
      );
      if (waiting === "1") break;
      await delay(40, undefined, { signal: probe });
    }
    await provider.interrupt();
    assert.ok(
      await pending,
      "Expected the in-flight HTTPS request to disconnect.",
    );
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // PostgreSQL may continue sleeping after the client dies. DROP waits for
    // that transaction to release its locks before startup takes the exclusive
    // security_state lock to check persisted storage identity.
    await closeBrowserResources(
      [
        () => pending,
        () =>
          runSql(
            `BEGIN; SET LOCAL lock_timeout='7s';
              DROP TRIGGER IF EXISTS browser_pause_rotation ON token_audit;
              DROP FUNCTION IF EXISTS browser_pause_rotation();
            COMMIT;`,
            { signal: AbortSignal.timeout(10000) },
          ),
      ],
      failure,
    );
  }
}

export async function verifyRefreshRestarts({
  client,
  runSql,
  rotate,
  profile,
  provider,
  assertApiJsonResponse,
  signal,
}) {
  signal?.throwIfAborted();
  const read = async (select, probe = deadline(signal, 5000)) =>
    (
      await runSql(`COPY (${select}) TO STDOUT`, { signal: probe })
    ).stdout.trim();
  assert.ok(uuid.test(client));
  // Earlier families for this client have already been revoked. Require one
  // live family and keep its ID fixed across restarts, including revocation.
  const family = await read(`SELECT f.id FROM refresh_families f
    JOIN authorization_codes c ON c.digest=f.code_digest
    WHERE c.client_id='${client}' AND NOT f.revoked`);
  assert.ok(uuid.test(family), "Expected a single live refresh family.");
  const state = async () =>
    JSON.parse(
      await read(`SELECT json_build_object(
    'revoked',f.revoked,
    'consumed',(SELECT json_agg(consumed ORDER BY generation)
      FROM refresh_tokens WHERE code_digest=f.code_digest),
    'access',(SELECT json_agg(refresh_generation ORDER BY refresh_generation)
      FROM access_tokens WHERE code_digest=f.code_digest),
    'audit',(SELECT json_agg(event||':'||refresh_generation ORDER BY id)
      FROM token_audit WHERE refresh_family_id=f.id))
    FROM refresh_families f WHERE f.id='${family}'`),
    );

  await interruptRotation({
    family,
    runSql,
    read,
    rotate,
    provider,
    signal,
  });
  await provider.start();
  assert.deepEqual(await state(), {
    revoked: false,
    consumed: [false],
    access: [0],
    audit: ["refresh_issued:0"],
  });
  // Only fixture-owner SQL can establish rollback. An ordinary client with
  // an uncertain result must start a new authorization flow.
  signal?.throwIfAborted();
  assert.equal((await rotate(true)).status, 200);
  await provider.interrupt();
  await provider.start();
  const committed = {
    revoked: false,
    consumed: [true, false],
    access: [0, 1],
    audit: ["refresh_issued:0", "refresh_rotated:1"],
  };
  assert.deepEqual(await state(), committed);
  const live = await profile();
  assert.equal(live.status, 200);
  assertApiJsonResponse("get", "/userinfo", live);
  signal?.throwIfAborted();
  const replay = await rotate(false);
  assert.equal(replay.status, 400);
  assertApiJsonResponse("post", "/token", replay);
  assert.deepEqual(replay.body, { error: "invalid_grant" });
  assert.deepEqual(await state(), {
    ...committed,
    revoked: true,
    audit: [...committed.audit, "refresh_replayed:0"],
  });
  const denied = await profile();
  assert.equal(denied.status, 401);
  assertApiJsonResponse("get", "/userinfo", denied);
}
