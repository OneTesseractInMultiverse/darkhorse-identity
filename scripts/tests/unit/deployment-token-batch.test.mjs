import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { tokenBatchSql } from "../../lib/deployment-token-batch.mjs";

const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const owner = "dh_restore_82ed9a1c2cab4570a14fc669542da2c8";
const identity = { database_oid: "16390" };
const window = { issued_at: 1800000000, expires_at: 1800000300 };
const sql = () => tokenBatchSql(database, identity, window);

test("only a canonical quarantine, OID and finite admission window can enter the SQL", () => {
  for (const name of [
    null,
    [database],
    "postgres",
    owner,
    database.toUpperCase(),
    database + "\n",
    database + "; COMMIT;",
    database.replace("4570", "3570"),
    database.replace("a14f", "714f"),
  ])
    assert.throws(() => tokenBatchSql(name, identity, window), /database/i);
  for (const database_oid of [
    undefined,
    123,
    ["1"],
    "0",
    "-1",
    "001",
    "4294967296",
    "1; COMMIT;",
    "1\n",
  ])
    assert.throws(
      () => tokenBatchSql(database, { database_oid }, window),
      /identity/i,
    );
  for (const range of [
    undefined,
    {},
    { issued_at: 5, expires_at: 5 },
    { issued_at: 5, expires_at: 4 },
    ...[NaN, Infinity, -1, -0, "1", 1.5, Number.MAX_SAFE_INTEGER + 1].flatMap(
      (value) => [
        { ...window, issued_at: value },
        { ...window, expires_at: value },
      ],
    ),
  ])
    assert.throws(() => tokenBatchSql(database, identity, range), /window/i);
});

test("the transaction checks the restricted session before locks and again before commit", () => {
  const input = sql();
  const lock = input.indexOf("LOCK TABLE ONLY public.security_state");
  const fence = input.indexOf(
    "FROM ONLY public.security_state WHERE singleton FOR UPDATE",
  );
  const first = input.indexOf("UPDATE ONLY public.");
  const last = input.lastIndexOf("INSERT INTO public.token_audit");
  const commit = input.indexOf("COMMIT;");
  assert.ok(
    0 < lock && lock < fence && fence < first && first < last && last < commit,
  );
  assert.match(input, /^BEGIN;/);
  assert.ok(
    input.startsWith("BEGIN;\nSET LOCAL search_path = pg_catalog, pg_temp;"),
  );
  assert.ok(input.slice(0, lock).includes("SET LOCAL ROLE " + owner + ";"));
  assert.doesNotMatch(
    input,
    /SKIP LOCKED|SET (?:LOCAL )?ROLE postgres|SET SESSION AUTHORIZATION/i,
  );
  for (const guard of [
    input.slice(0, lock),
    input.slice(fence, first),
    input.slice(last, commit),
  ]) {
    for (const field of [
      "pg_catalog.current_database()",
      "d.oid = 16390",
      "SESSION_USER = '" + database + "'",
      "CURRENT_USER = '" + owner + "'",
      "rolsuper",
      "rolbypassrls",
      "rolcanlogin",
      "rolinherit",
      "rolconnlimit",
      "rolvaliduntil",
      "pg_catalog.pg_auth_members",
      "admin_option",
      "inherit_option",
      "set_option",
      "pg_catalog.aclexplode",
      "pg_catalog.clock_timestamp()",
      ">= 1800000000",
      "< 1800000300",
      "\\gset",
    ])
      assert.ok(guard.includes(field), field);
  }
  assert.ok(input.includes("SET LOCAL constraint_exclusion = off;"));
  assert.ok(input.includes("SET LOCAL row_security = off;"));
});

test("catalog validation precedes data access and pins executable functions to the latest migrations", async () => {
  const input = sql();
  const guard = input.slice(
    input.indexOf("LOCK TABLE"),
    input.indexOf("FROM ONLY public.security_state"),
  );
  for (const relation of [
    "security_state",
    "authorization_codes",
    "refresh_families",
    "access_tokens",
    "token_audit",
    "principals",
    "oauth_clients",
  ])
    assert.ok(guard.includes("ONLY public." + relation), relation);
  for (const condition of [
    "SHARE ROW EXCLUSIVE MODE",
    "relkind = 'r'",
    "relpersistence = 'p'",
    "relowner",
    "relrowsecurity",
    "relforcerowsecurity",
    "relhasrules",
    "relhassubclass",
    "relispartition",
    "pg_inherits",
    "pg_attribute",
    "attidentity",
    "attgenerated",
    "attnotnull",
    "pg_index",
    "pg_opclass",
    "indisprimary",
    "indisvalid",
    "indisready",
    "indislive",
    "pg_depend",
    "pg_constraint",
    "convalidated",
    "pg_trigger",
    "tgisinternal",
    "tgtype",
    "tgqual",
    "tgattr",
    "tgname",
    "tgenabled",
    "tgfoid",
    "proconfig",
    "prosecdef",
    "proowner",
    "prolang",
    "prosrc",
    "pg_catalog.sha256",
    "\\gset",
  ])
    assert.ok(guard.includes(condition), condition);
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
    "refresh_family_binding",
    "refresh_family_transition",
    "refresh_family_retention",
    "access_transition",
    "validate_access_grant",
    "token_redemption_session_required",
    "forbid_mutation",
    "oidc_identity_claims",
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
    assert.ok(pin?.includes(digest), routine);
  }
});

test("only migrated foreign keys may install internal triggers on the write targets", () => {
  const input = sql();
  const guard = input.slice(
    input.indexOf("LOCK TABLE"),
    input.indexOf("FROM ONLY public.security_state"),
  );
  assert.match(
    guard,
    /conrelid IN \(SELECT oid FROM writes\) OR c\.confrelid IN \(SELECT oid FROM writes\)/,
  );
  assert.match(guard, /pg_catalog\.pg_get_constraintdef\(c\.oid\)/);
  assert.equal(guard.match(/FOREIGN KEY \(/g).length, 10);
  assert.match(
    guard,
    /FOREIGN KEY \(code_digest\) REFERENCES public\.refresh_families\(code_digest\) ON DELETE CASCADE/,
  );
  assert.match(guard, /TABLE expected_keys EXCEPT ALL TABLE installed_keys/);
  assert.match(guard, /TABLE installed_keys EXCEPT ALL TABLE expected_keys/);
});

test("two independent bounded transitions audit only changed rows before reporting durable counts", () => {
  const input = sql().replace(/\s+/g, " ");
  const first = input.indexOf("WITH picked AS MATERIALIZED");
  const second = input.lastIndexOf("WITH picked AS MATERIALIZED");
  assert.ok(first > 0 && second > first);
  const writes = input.slice(first);
  assert.equal(writes.match(/UPDATE ONLY public\./g).length, 2);
  assert.equal(writes.match(/INSERT INTO public\.token_audit/g).length, 2);
  assert.doesNotMatch(
    writes,
    /DELETE|TRUNCATE|expires_ms|refresh_tokens SET|ON CONFLICT/i,
  );
  for (const [part, relation, key, event] of [
    [
      input.slice(first, second),
      "refresh_families",
      "code_digest",
      "'refresh_revoked', :occurred_ms, r.id, 0, NULL",
    ],
    [
      input.slice(second),
      "access_tokens",
      "digest",
      "'access_revoked', :occurred_ms, NULL, NULL, NULL",
    ],
  ]) {
    assert.ok(
      part.includes(
        `FROM ONLY public.${relation} WHERE NOT revoked ORDER BY ${key} LIMIT 100`,
      ),
    );
    assert.ok(
      part.includes(`UPDATE ONLY public.${relation} t SET revoked = true`),
    );
    assert.ok(part.includes(`t.${key} = p.${key} AND NOT t.revoked`));
    assert.ok(
      part.includes(
        "FROM revoked r JOIN ONLY public.authorization_codes c ON c.digest = r.code_digest",
      ),
    );
    assert.ok(part.includes(event));
    assert.ok(part.includes("changed = selected AND audited = changed"));
    assert.match(part, /\\gset/);
  }
  const result = input.slice(
    input.lastIndexOf("INSERT INTO public.token_audit"),
  );
  for (const table of ["refresh_families", "access_tokens"])
    assert.ok(
      result.includes(
        `EXISTS (SELECT FROM ONLY public.${table} WHERE NOT revoked)`,
      ),
    );
  assert.equal(input.match(/\\echo/g).length, 1);
  assert.ok(input.endsWith("COMMIT; \\echo :result "));
});
