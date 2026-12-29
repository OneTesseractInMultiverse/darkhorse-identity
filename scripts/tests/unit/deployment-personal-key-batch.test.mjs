import { personalKeyBatchSql as build } from "../../lib/deployment-personal-key-batch.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const identity = { database_oid: "16390" };
const approval = {
  operation: "82ed9a1c-2cab-4570-a14f-c669542da2c8",
  completion_sha256: "ab".repeat(32),
  approval_sha256: "cd".repeat(32),
  issued_at: 1800000000,
  expires_at: 1800000300,
};

test("a personal key batch must bind to the authorized operation, approval and completion", () => {
  for (const changes of [
    { operation: approval.operation.replace("82ed", "92ed") },
    { operation: approval.operation.toUpperCase() },
    { approval_sha256: [approval.approval_sha256] },
    { completion_sha256: approval.completion_sha256 + "\n" },
    { issued_at: approval.expires_at },
  ])
    assert.throws(() => build(database, identity, { ...approval, ...changes }));
  assert.throws(() => build(database, { database_oid: "0" }, approval));
  assert.throws(() => build("darkhorse", identity, approval));
});

test("the credential batch checks the full trigger graph before selecting keys, including statement and deferred guards", async () => {
  const sql = build(database, identity, approval);
  const guard = sql.slice(0, sql.indexOf("UPDATE ONLY public.credentials"));
  assert.match(guard, /pg_get_triggerdef/);
  assert.match(guard, /pg_get_viewdef/);
  assert.match(guard, /pg_get_indexdef/);
  assert.match(guard, /public.eligible_administrators/);
  assert.match(guard, /public\.invitations/);
  assert.match(guard, /issuer_credential_id/);
  assert.match(guard, /NOT i\.closed/);
  assert.match(guard, /public\.personal_keys/);
  assert.match(guard, /public\.security_state WHERE singleton FOR UPDATE/);
  assert.match(guard, /pg_catalog\.clock_timestamp\(\)/);
  assert.ok(
    guard.indexOf("SET LOCAL search_path = pg_catalog, public, pg_temp;") >
      guard.indexOf("pg_get_viewdef"),
  );
  const dir = new URL("../../../crates/adapters/migrations/", import.meta.url);
  const all = await Promise.all(
    (await readdir(dir))
      .filter((n) => n.endsWith(".sql"))
      .sort()
      .map((n) => readFile(new URL(n, dir), "utf8")),
  );
  const source = all.join("\n");
  for (const routine of [
    "require_active_administrator",
    "guard_security_state",
    "forbid_mutation",
    "guard_credential",
    "bump_policy_revision",
    "lock_credential_logout",
    "cancel_revoked_issuer_invitations",
    "record_password_logout",
  ]) {
    const start = source.lastIndexOf(
      "FUNCTION " + routine + "() RETURNS trigger",
    );
    assert.ok(start >= 0, routine);
    const body = source.slice(start).split("$$")[1];
    assert.ok(
      guard.includes(createHash("sha256").update(body).digest("hex")),
      routine,
    );
  }
});

test("only a nonempty selection can trigger a credential revision or a recovery audit", () => {
  const sql = build(database, identity, approval);
  const writes = sql.slice(
    sql.indexOf("\\if :has_keys"),
    sql.indexOf("SET CONSTRAINTS ALL IMMEDIATE;"),
  );
  assert.match(writes, /ORDER BY c\.id LIMIT 100/);
  assert.match(writes, /UPDATE ONLY public\.credentials c SET revoked = true/);
  assert.match(writes, /c\.kind = 'personal_key' AND NOT c\.revoked/);
  assert.match(writes, /changed = selected/);
  assert.match(writes, /INSERT INTO public\.recovery_personal_key_audit/);
  for (const value of [
    approval.operation,
    approval.approval_sha256,
    approval.completion_sha256,
  ])
    assert.ok(writes.includes(value));
  assert.match(writes, /TABLE expected EXCEPT ALL TABLE logged/);
  assert.match(writes, /TABLE logged EXCEPT ALL TABLE expected/);
  assert.match(writes, /\\endif/);
  assert.doesNotMatch(
    writes,
    /DELETE|TRUNCATE|expires_ms|verifier|personal_key_grants|actor_session_id|ON CONFLICT|logout|password/i,
  );
  assert.deepEqual(
    [...sql.matchAll(/(?:UPDATE ONLY|INSERT INTO) public\.(\w+)/g)].map(
      (m) => m[1],
    ),
    ["credentials", "recovery_personal_key_audit"],
  );
  assert.ok(
    sql.lastIndexOf("clock_timestamp()") >
      sql.lastIndexOf("SET CONSTRAINTS ALL IMMEDIATE;"),
  );
  assert.match(sql, /COMMIT;\s*\\echo :result\s*$/);
});
