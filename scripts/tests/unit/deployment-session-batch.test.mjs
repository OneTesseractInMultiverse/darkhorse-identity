import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { sessionBatchSql } from "../../lib/deployment-session-batch.mjs";
import { tokenBatchSql } from "../../lib/deployment-token-batch.mjs";

const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const identity = { database_oid: "16390" };
const approval = {
  operation: "82ed9a1c-2cab-4570-a14f-c669542da2c8",
  completion_sha256: "ab".repeat(32),
  approval_sha256: "cd".repeat(32),
  issued_at: 1800000000,
  expires_at: 1800000300,
};
const sql = () => sessionBatchSql(database, identity, approval);

test("audit bindings must be canonical and match the quarantine operation", () => {
  const { operation } = approval;
  for (const invalid of [
    undefined,
    [operation],
    operation + "\n",
    operation + "'; COMMIT;",
    operation.toUpperCase(),
    operation.replaceAll("-", ""),
    operation.replace("82ed", "92ed"),
  ])
    assert.throws(() =>
      sessionBatchSql(database, identity, { ...approval, operation: invalid }),
    );
  for (const field of ["approval_sha256", "completion_sha256"]) {
    const value = approval[field];
    for (const invalid of [
      undefined,
      [value],
      value.toUpperCase(),
      value.slice(1),
      value + "0",
      value + "\n",
      value + "'; COMMIT;",
      "x".repeat(64),
    ])
      assert.throws(() =>
        sessionBatchSql(database, identity, { ...approval, [field]: invalid }),
      );
  }
  assert.throws(() => sessionBatchSql(database, identity));
  assert.throws(() => sessionBatchSql(database + ";", identity, approval));
  assert.throws(() =>
    sessionBatchSql(database, { database_oid: "4294967296" }, approval),
  );
  assert.throws(() =>
    sessionBatchSql(database, identity, {
      ...approval,
      expires_at: approval.issued_at,
    }),
  );
});

test("session and token writers enforce the same quarantine, clock and security-state guards", () => {
  const input = sql();
  const token = tokenBatchSql(database, identity, approval);
  const fence =
    "SELECT singleton AS locked FROM ONLY public.security_state WHERE singleton FOR UPDATE";
  function section(text, start, end) {
    const left = text.lastIndexOf(start);
    const right = text.indexOf(end, left);
    assert.ok(left >= 0 && right > left);
    return text.slice(left, right);
  }
  for (const [start, end] of [
    ["BEGIN;", "LOCK TABLE ONLY public.security_state"],
    [fence, "WITH picked AS MATERIALIZED"],
    ["\\gset\nSELECT 1 AS authorized", "COMMIT;"],
  ])
    assert.equal(section(input, start, end), section(token, start, end));
  assert.ok(input.indexOf(fence) < input.indexOf("UPDATE ONLY public."));
  assert.ok(
    input.indexOf("INSERT INTO public.") <
      input.lastIndexOf("SELECT 1 AS authorized"),
  );
  assert.doesNotMatch(
    input,
    /SKIP LOCKED|SET SESSION AUTHORIZATION|ROLE postgres/i,
  );
});

test("the locked catalog admits only migrated session, code and immutable audit behavior", async () => {
  const input = sql();
  const guard = input.slice(
    input.indexOf("LOCK TABLE"),
    input.indexOf("FROM ONLY public.security_state"),
  );
  assert.ok(guard.includes("IN SHARE ROW EXCLUSIVE MODE;"));
  assert.match(
    guard,
    /FROM protected WHERE relname IN \('browser_sessions', 'authorization_codes', 'recovery_invalidation_audit'\)/,
  );
  for (const condition of [
    "pg_attribute",
    "attidentity",
    "attgenerated",
    "attnotnull",
    "pg_inherits",
    "relhasrules",
    "relrowsecurity",
    "relispartition",
    "pg_index",
    "indpred",
    "indexprs",
    "pg_depend",
    "tgisinternal",
    "tgenabled",
    "tgqual",
    "tgtype",
    "tgfoid",
    "proconfig",
    "prosecdef",
    "prosrc",
    "pg_catalog.sha256",
    "conrelid IN (SELECT oid FROM writes) OR c.confrelid IN (SELECT oid FROM writes)",
    "TABLE expected_keys EXCEPT ALL TABLE installed_keys",
    "TABLE installed_keys EXCEPT ALL TABLE expected_keys",
    "\\gset",
  ])
    assert.ok(guard.includes(condition), condition);
  const keys = [
    ...guard.matchAll(
      /\('public\.(\w+)', 'FOREIGN KEY .*? REFERENCES public\.(\w+)\(/g,
    ),
  ];
  assert.equal(keys.length, 23);
  const locked = new Set(
    [...guard.matchAll(/ONLY public\.(\w+)/g)].map(([, table]) => table),
  );
  assert.ok(locked.has("recovery_invalidation_audit"));
  for (const [, from, to] of keys) {
    assert.ok(locked.has(from), from);
    assert.ok(locked.has(to), to);
  }
  assert.ok(
    guard.includes(
      "'recovery_invalidation_immutable', 27, 'public.forbid_mutation()'",
    ),
  );
  assert.doesNotMatch(
    guard,
    /access_tokens_legacy_expiry|oidc_identity_claims/,
  );
  const directory = new URL(
    "../../../crates/adapters/migrations/",
    import.meta.url,
  );
  const sources = new Map();
  for (const name of (await readdir(directory)).sort()) {
    const migration = await readFile(new URL(name, directory), "utf8");
    for (const [, routine, body] of migration.matchAll(
      /CREATE (?:OR REPLACE )?FUNCTION (\w+)\([^)]*\) RETURNS .*? AS \$\$([\s\S]*?)\$\$;/g,
    ))
      sources.set(routine, body);
  }
  for (const routine of [
    "browser_session_transition",
    "code_transition",
    "forbid_mutation",
    "oidc_identity_scopes",
    "resource_token_scopes",
    "capability_ceiling_valid",
  ]) {
    const digest = createHash("sha256")
      .update(sources.get(routine))
      .digest("hex");
    const pin = guard
      .split("\n")
      .find((line) => line.includes("public." + routine + "("));
    assert.ok(pin?.includes(digest), routine + " " + digest);
  }
});

test("each class independently transitions at most 100 outstanding rows in digest order", () => {
  const input = sql();
  const writes = input
    .slice(input.indexOf("WITH picked AS MATERIALIZED"))
    .replace(/\s+/g, " ");
  assert.equal([...writes.matchAll(/UPDATE ONLY public\./g)].length, 2);
  assert.doesNotMatch(
    writes,
    /DELETE|TRUNCATE|ON CONFLICT|expires_ms|logout|token_audit|authorization_requests|relying_party_sessions/i,
  );
  for (const [table, state, count] of [
    ["browser_sessions", "revoked", "sessions"],
    ["authorization_codes", "consumed", "codes"],
  ]) {
    assert.ok(
      writes.includes(
        `FROM ONLY public.${table} WHERE NOT ${state} ORDER BY digest LIMIT 100`,
      ),
    );
    assert.ok(
      writes.includes(`UPDATE ONLY public.${table} t SET ${state} = true`),
    );
    assert.ok(writes.includes(`t.digest = p.digest AND NOT t.${state}`));
    assert.ok(
      writes.includes(
        `SELECT changed AS ${count} FROM counts WHERE changed = selected \\gset`,
      ),
    );
    assert.ok(
      writes.includes(
        `EXISTS (SELECT FROM ONLY public.${table} WHERE NOT ${state})`,
      ),
    );
  }
});

test("exactly one aggregate audit is required for nonempty work before any counts can escape", () => {
  const input = sql().replace(/\s+/g, " ");
  assert.equal([...input.matchAll(/INSERT INTO public\./g)].length, 1);
  const audit = input.slice(
    input.lastIndexOf("UPDATE ONLY public."),
    input.indexOf("SET CONSTRAINTS ALL IMMEDIATE;"),
  );
  assert.match(audit, /INSERT INTO public\.recovery_invalidation_audit/);
  assert.ok(audit.includes(`'${approval.operation}'::pg_catalog.uuid`));
  assert.ok(
    audit.includes(
      `pg_catalog.decode('${approval.completion_sha256}', 'hex'), pg_catalog.decode('${approval.approval_sha256}', 'hex'), :sessions::pg_catalog.int2, :codes::pg_catalog.int2, :occurred_ms::pg_catalog.int8`,
    ),
  );
  assert.ok(audit.includes("WHERE :sessions + :codes > 0"));
  assert.ok(
    audit.includes(
      "RETURNING operation, completion_sha256, approval_sha256, sessions, codes, occurred_ms",
    ),
  );
  assert.ok(audit.includes("TABLE expected EXCEPT ALL TABLE logged"));
  assert.ok(audit.includes("TABLE logged EXCEPT ALL TABLE expected"));
  assert.ok(audit.endsWith("\\gset "));
  assert.ok(input.includes("pg_catalog.format('%s|%s|%s', :sessions, :codes,"));
  assert.equal(input.match(/\\echo/g).length, 1);
  assert.ok(input.endsWith("COMMIT; \\echo :result "));
});
