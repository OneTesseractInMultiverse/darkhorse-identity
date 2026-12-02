import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { compose } from "./deployment-operations.mjs";
import {
  assertQuarantineConnectionsDenied,
  requireQuarantine,
} from "./restore-quarantine-fixture.mjs";

// The disposable source accepts the row immediately. In the quarantine its
// COPY waits long enough to observe the real import and cancel that backend.
export const restoreProbe = `BEGIN;
CREATE FUNCTION public.restore_qualification_wait() RETURNS boolean
LANGUAGE plpgsql AS $probe$
BEGIN
  IF current_database() <> 'darkhorse' THEN
    PERFORM pg_catalog.pg_sleep(20);
  END IF;
  RETURN true;
END $probe$;
CREATE TABLE public.restore_qualification_probe
  (marker integer PRIMARY KEY, CHECK (public.restore_qualification_wait()));
INSERT INTO public.restore_qualification_probe VALUES (1);
COMMIT;`;

export async function assertNoRecoveryObjects(query) {
  assert.equal(
    await query(`SELECT
    (SELECT count(*) FROM pg_database WHERE starts_with(datname, 'dh_recovery_')),
    (SELECT count(*) FROM pg_roles WHERE starts_with(rolname, 'dh_recovery_') OR starts_with(rolname, 'dh_restore_'))`),
    "0|0",
    "denied restore must leave no target or roles",
  );
}

async function assertRestrictedRoles(query, database, owner, closed) {
  assert.equal(
    await query(`SELECT
    count(*)=2 AND bool_and(NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)),
    bool_and(rolpassword IS NULL),
    bool_and(NOT rolcanlogin) FILTER (WHERE rolname='${owner}'),
    NOT EXISTS (SELECT FROM pg_auth_members m
      WHERE m.member IN ('${database}'::regrole, '${owner}'::regrole)
      AND (m.member <> '${database}'::regrole OR m.roleid <> '${owner}'::regrole OR m.admin_option)),
    (SELECT datdba='postgres'::regrole FROM pg_database WHERE datname='${database}')
    FROM pg_authid WHERE rolname IN ('${database}', '${owner}')`),
    "t|t|t|t|t",
    "isolated import identities must remain unprivileged and cannot own the database",
  );
  if (closed)
    assert.equal(
      await query(
        `SELECT rolcanlogin FROM pg_roles WHERE rolname='${database}'`,
      ),
      "f",
      "finished import login must be disabled",
    );
}

async function interruptImport(stack, restore, query, database, owner) {
  const filter = `datname='${database}' AND usename='${database}' AND state='active'
    AND wait_event='PgSleep' AND query LIKE 'COPY %restore_qualification_probe%FROM stdin%'`;
  let ended = false;
  const pending = restore().finally(() => {
    ended = true;
  });
  // Surface the original failure in finally even if the child cannot spawn.
  pending.catch(() => {});
  let response;
  try {
    let pid;
    const deadline = Date.now() + 60_000;
    while (!ended && Date.now() < deadline) {
      pid = await query(`SELECT pid FROM pg_stat_activity WHERE ${filter}`);
      if (pid) break;
      await delay(200, undefined, { signal: stack.signal });
    }
    assert.match(
      pid ?? "",
      /^[1-9][0-9]{0,9}$/,
      "waiting import must be visible in its restricted session",
    );
    await assertQuarantineConnectionsDenied(compose, stack, database);
    await assertRestrictedRoles(query, database, owner, false);
    assert.equal(
      await query(
        `SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid=${pid} AND ${filter}`,
      ),
      "t",
      "cancel only this fixture's in-flight COPY",
    );
  } finally {
    response = await pending;
  }
  assert.notEqual(response.code, 0, "operator must report incomplete import");
}

export async function qualifyRestore(
  stack,
  { operation, restore, checkReceipt },
  query,
) {
  const compact = operation.replaceAll("-", "");
  const database = `dh_recovery_${compact}`;
  requireQuarantine(database);
  const owner = `dh_restore_${compact}`;
  assert.match(stack.settings.name, /^verify-[0-9a-f]{12}$/);
  await assertNoRecoveryObjects(query);
  await interruptImport(stack, restore, query, database, owner);
  await checkReceipt();
  await assertRestrictedRoles(query, database, owner, true);
  await assertQuarantineConnectionsDenied(compose, stack, database);

  const identity = `SELECT oid FROM pg_database WHERE datname='${database}'`;
  const failedOid = await query(identity);
  assert.match(failedOid, /^[1-9][0-9]*$/);
  const userRelations = `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE NOT starts_with(n.nspname, 'pg_') AND n.nspname<>'information_schema'`;
  assert.equal(
    await query(userRelations, database),
    "0",
    "cancelled restore rolled back all user relations",
  );
  assert.notEqual(
    (await restore()).code,
    0,
    "operator must retain and refuse the incomplete target",
  );
  assert.equal(await query(identity), failedOid);
  assert.equal(await query(userRelations, database), "0");
  assert.equal(
    await query(
      `SELECT count(*) FROM pg_stat_activity WHERE datname='${database}'`,
    ),
    "0",
  );
  // Only the disposable Compose fixture resets its own verified failed target
  // to qualify the identical signed archive against a fresh database.
  await query(`DROP DATABASE ${database}`);
  await query(`DROP ROLE ${database}, ${owner}`);
  await assertNoRecoveryObjects(query);

  const complete = await restore();
  assert.equal(complete.code, 0, "fresh signed restore must succeed");
  assert.ok(
    complete.stdout.includes(database),
    "operator identifies the restored database",
  );
  await assertRestrictedRoles(query, database, owner, true);
  await assertQuarantineConnectionsDenied(compose, stack, database);
  assert.equal(
    await query(
      `SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='restore_qualification_probe'`,
      database,
    ),
    owner,
  );
  const restoredOid = await query(identity);
  assert.notEqual(restoredOid, failedOid);
  const marker = "SELECT marker FROM public.restore_qualification_probe";
  assert.equal(await query(marker, database), "1");
  assert.notEqual(
    (await restore()).code,
    0,
    "operator must refuse a previously restored target",
  );
  assert.equal(
    await query(identity),
    restoredOid,
    "duplicate restore cannot replace the target",
  );
  assert.equal(await query(marker, database), "1");
  await checkReceipt();
  return database;
}
