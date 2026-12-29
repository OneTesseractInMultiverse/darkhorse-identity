import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { recoveryInventoryRelations } from "./deployment-recovery-inventory.mjs";
import { compose } from "./deployment-operations.mjs";
import { checkQuarantinedStarts } from "./recovery-test-serving.mjs";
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

async function checkOwnerPrivilegeDrift(query, database, owner, inspect) {
  // The fixture has already verified that this object-owner role has no login.
  for (const privilege of ["CONNECT", "CREATE"]) {
    try {
      await query(`GRANT ${privilege} ON DATABASE ${database} TO ${owner}`);
      const drift = await inspect();
      assert.notEqual(
        drift.code,
        0,
        `unexpected owner ${privilege} must deny inspection`,
      );
      assert.equal(drift.stdout, "");
      assert.match(drift.stderr, /Cannot confirm sealed restore identity for /);
    } finally {
      await query(`REVOKE ${privilege} ON DATABASE ${database} FROM ${owner}`);
    }
  }
}

async function interruptImport(stack, restore, query, database, owner, record) {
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
    await assert.rejects(lstat(record), { code: "ENOENT" });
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
  assert.match(response.stderr, /Quarantine import failed\./);
}

async function requireInventoryDenial(inventory, reason) {
  const result = await inventory();
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

// Only the trusted disposable fixture reads its restored rows directly.
// Use ordinary independent counts to check the bounded operator report.
async function checkInventory(
  query,
  database,
  record,
  { operation, archiveDigest, inventory },
) {
  const columns = recoveryInventoryRelations.map(
    (table) => `(SELECT count(*) FROM public.${table}) AS ${table}`,
  );
  const counts = JSON.parse(
    await query(
      `SELECT row_to_json(t) FROM (SELECT ${columns.join(",")}) t`,
      database,
    ),
  );
  assert.ok(counts.principals > 0 && counts.principal_roles > 0);
  assert.ok(counts.capabilities > 10000, "exercise the inventory lower bound");
  for (const table of recoveryInventoryRelations)
    if (counts[table] >= 10000) counts[table] = "10000+";
  const expected = {
    schema_version: 1,
    operation,
    archive_sha256: archiveDigest,
    completion_sha256: createHash("sha256")
      .update(await readFile(record))
      .digest("hex"),
    inventory: counts,
  };
  for (let attempt = 0; attempt < 2; ++attempt) {
    const report = await inventory();
    assert.equal(
      report.code,
      0,
      "fresh inventory process must verify the sealed target",
    );
    assert.equal(report.stdout, JSON.stringify(expected) + "\n");
  }
}

export async function qualifyRestore(
  stack,
  {
    operation,
    archiveDigest,
    inventory,
    restore,
    inspect,
    checkInspectionSignature,
    checkReceipt,
    roleReview,
  },
  query,
) {
  const compact = operation.replaceAll("-", "");
  const database = `dh_recovery_${compact}`;
  requireQuarantine(database);
  const owner = `dh_restore_${compact}`;
  const record = join(stack.directory, `restore-complete-${operation}.json`);
  const source = `SELECT d.oid, marker FROM pg_database d, public.restore_qualification_probe
    WHERE d.datname='darkhorse'`;
  assert.match(stack.settings.name, /^verify-[0-9a-f]{12}$/);
  await assertNoRecoveryObjects(query);
  const original = await query(source);
  assert.match(original, /^[1-9][0-9]*\|1$/);
  const scopedRestore = () => restore(roleReview.selectors);
  const identity = `SELECT oid FROM pg_database WHERE datname='${database}' AND datdba='postgres'::regrole`;
  const roleIds = `SELECT '${database}'::regrole::oid, '${owner}'::regrole::oid`;
  const marker = "SELECT marker FROM public.restore_qualification_probe";
  const failedOids = new Set();
  async function checkImportedMarker() {
    assert.equal(
      await query(
        `SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='restore_qualification_probe'`,
        database,
      ),
      owner,
    );
    assert.equal(await query(marker, database), "1");
  }
  // Only this isolated Compose fixture may reset a retained target. Establish
  // the sealed posture and exact contents before and after a refused retry.
  async function resetFailedTarget(assertRows) {
    const failedOid = await query(identity);
    assert.match(failedOid, /^[1-9][0-9]*$/);
    assert.ok(!failedOids.has(failedOid));
    failedOids.add(failedOid);
    const failedRoles = await query(roleIds);
    assert.match(failedRoles, /^[1-9][0-9]*\|[1-9][0-9]*$/);
    await assert.rejects(lstat(record), { code: "ENOENT" });
    await assert.rejects(lstat(record + ".pending"), { code: "ENOENT" });
    const incomplete = await inspect();
    assert.notEqual(incomplete.code, 0);
    assert.equal(incomplete.stdout, "");
    assert.match(
      incomplete.stderr,
      /Missing protected restore completion record\./,
    );
    await requireInventoryDenial(
      inventory,
      /Missing protected restore completion record\./,
    );
    await roleReview.assertDenied(
      "an incomplete restore has no reviewable snapshot",
    );
    await checkReceipt();
    await assertRestrictedRoles(query, database, owner, true);
    await assertQuarantineConnectionsDenied(compose, stack, database);
    await assertRows();
    assert.notEqual(
      (await restore()).code,
      0,
      "operator must retain and refuse the incomplete target",
    );
    assert.equal(await query(identity), failedOid);
    await assertRestrictedRoles(query, database, owner, true);
    await assertRows();
    assert.equal(await query(source), original);
    assert.equal(
      await query(
        `SELECT count(*) FROM pg_stat_activity WHERE datname='${database}'`,
      ),
      "0",
    );
    assert.equal(await query(roleIds), failedRoles);
    assert.equal(await query(identity), failedOid);
    await query(`DROP DATABASE ${database}`);
    assert.equal(await query(roleIds), failedRoles);
    await query(`DROP ROLE ${database}, ${owner}`);
    await assertNoRecoveryObjects(query);
  }

  await interruptImport(stack, scopedRestore, query, database, owner, record);
  const userRelations = `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE NOT starts_with(n.nspname, 'pg_') AND n.nspname<>'information_schema'`;
  await resetFailedTarget(async () => {
    assert.equal(
      await query(userRelations, database),
      "0",
      "cancelled restore rolled back all user relations",
    );
  });

  const overflow = await restore(roleReview.overflow.selectors);
  assert.ok(Number.isInteger(overflow.code) && overflow.code > 0);
  assert.equal(overflow.stdout, "");
  assert.ok(
    overflow.stderr.includes(`Cannot confirm role snapshot for ${database}.`),
    "the imported 257-pair scope must fail at snapshot capture",
  );
  await checkQuarantinedStarts(stack);
  await resetFailedTarget(async () => {
    await checkImportedMarker();
    await roleReview.overflow.assertRows(database);
  });

  const complete = await scopedRestore();
  assert.equal(complete.code, 0, "fresh signed restore must succeed");
  assert.ok(
    complete.stdout.includes(database),
    "operator identifies the restored database",
  );
  await assertRestrictedRoles(query, database, owner, true);
  await assertQuarantineConnectionsDenied(compose, stack, database);
  await checkImportedMarker();
  const restoredOid = await query(identity);
  assert.match(restoredOid, /^[1-9][0-9]*$/);
  assert.ok(!failedOids.has(restoredOid));
  const info = await lstat(record);
  assert.ok(info.isFile());
  assert.equal(info.nlink, 1);
  assert.equal(info.uid, process.geteuid());
  assert.equal(info.mode & 0o7777, 0o400);
  await checkInspectionSignature();
  await checkInventory(query, database, record, {
    operation,
    archiveDigest,
    inventory,
  });
  const inspected = await inspect();
  assert.equal(inspected.code, 0, "fresh process must verify sealed restore");
  assert.equal(
    inspected.stdout,
    `Verified sealed quarantine database ${database}.\n`,
  );
  await checkOwnerPrivilegeDrift(query, database, owner, inspect);
  const resealed = await inspect();
  assert.equal(
    resealed.code,
    0,
    "inspection must recover after revoking the fixture grants",
  );
  assert.equal(resealed.stdout, inspected.stdout);
  await roleReview.qualify(database);
  await assertRestrictedRoles(query, database, owner, true);
  await assertQuarantineConnectionsDenied(compose, stack, database);
  await checkQuarantinedStarts(stack);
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
  assert.equal(
    await query(source),
    original,
    "source database and row survived recovery",
  );
  await checkReceipt();
  return database;
}

export async function checkReplacedRestore(
  stack,
  { operation, inspect, inventory, checkReceipt, roleReview, invalidation },
  database,
  query,
) {
  assert.match(stack.settings.name, /^verify-[0-9a-f]{12}$/);
  requireQuarantine(database);
  assert.equal(database, `dh_recovery_${operation.replaceAll("-", "")}`);
  const record = join(stack.directory, `restore-complete-${operation}.json`);
  const completion = await readFile(record);
  const identity = (name) =>
    query(`SELECT oid FROM pg_database WHERE datname='${name}'`);
  const originalOid = await identity(database);
  assert.match(originalOid, /^[1-9][0-9]*$/);
  const saved = `${database}_original`;
  // Keep the restored rows. The fixture's named PostgreSQL volume owns both
  // databases and is removed by the normal Compose qualification teardown.
  await query(`ALTER DATABASE ${database} RENAME TO ${saved}`);
  await query(`CREATE DATABASE ${database} OWNER postgres TEMPLATE template0 ALLOW_CONNECTIONS false;
    REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
    ALTER DATABASE ${database} ALLOW_CONNECTIONS true;`);
  const replacementOid = await identity(database);
  assert.match(replacementOid, /^[1-9][0-9]*$/);
  assert.notEqual(replacementOid, originalOid);
  await assertQuarantineConnectionsDenied(compose, stack, database);
  const replaced = await inspect();
  assert.notEqual(replaced.code, 0);
  assert.equal(replaced.stdout, "");
  assert.match(
    replaced.stderr,
    /Restore completion record does not match the verified identity\./,
  );
  await requireInventoryDenial(
    inventory,
    /Restore completion record does not match the verified identity\./,
  );
  await roleReview.assertDenied(
    "the comparison must refuse a same-name replacement",
  );
  await invalidation.assertDenied(
    "invalidation must refuse a same-name replacement",
  );
  assert.equal(await identity(database), replacementOid);
  assert.equal(await identity(saved), originalOid);
  assert.ok(
    (await readFile(record)).equals(completion),
    "inspection preserved the completion record",
  );
  await checkReceipt();
  await checkQuarantinedStarts(stack);
}
