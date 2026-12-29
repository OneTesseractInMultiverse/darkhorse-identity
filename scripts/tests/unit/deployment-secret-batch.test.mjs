import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { invalidationScope } from "../../lib/deployment-invalidation-scopes.mjs";

const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const identity = { database_oid: "16390" };
const approval = {
  operation: "82ed9a1c-2cab-4570-a14f-c669542da2c8",
  completion_sha256: "ab".repeat(32),
  approval_sha256: "cd".repeat(32),
  issued_at: 1800000000,
  expires_at: 1800001200,
};
const cases = [
  {
    scope: "client-secrets",
    verifier: "verify-client-secret-invalidation",
    table: "oauth_client_secrets",
    count: "client_secrets",
    owner: "oauth_clients",
    transition: "client_secret_transition",
    indexes: ["one_current_client_secret", "one_overlapping_client_secret"],
  },
  {
    scope: "resource-introspection-secrets",
    verifier: "verify-resource-secret-invalidation",
    table: "resource_introspection_secrets",
    count: "resource_secrets",
    owner: "resource_introspection",
    transition: "resource_secret_transition",
    indexes: ["resource_current_secret", "resource_overlapping_secret"],
  },
];
const action = (scope) => "darkhorse.recovery.invalidate-" + scope + ".v1";

for (const item of cases) {
  const { scope, verifier, table, count, owner, transition, indexes } = item;
  const other = cases.find((c) => c !== item);
  const proof = { ...approval, action: action(scope) };
  const build = (changes = {}) =>
    invalidationScope(scope).batchSql(database, identity, {
      ...proof,
      ...changes,
    });

  test(scope + " requires its own verifier and exact recovery binding", () => {
    const spec = invalidationScope(scope);
    assert.equal(spec.verifier, verifier);
    assert.equal(spec.counts, 1);
    for (const changes of [
      { action: action(other.scope) },
      { action: undefined },
      { operation: approval.operation.replace("82ed", "92ed") },
      { completion_sha256: approval.completion_sha256.toUpperCase() },
      { approval_sha256: [approval.approval_sha256] },
      { issued_at: approval.expires_at },
    ])
      assert.throws(() => build(changes));
    assert.throws(() => spec.batchSql("darkhorse", identity, proof));
    assert.throws(() => spec.batchSql(database, { database_oid: "0" }, proof));
  });

  test(
    scope +
      " pins the policy revision, secret transitions, both indexes and administrator dependencies",
    async () => {
      const sql = build();
      const guard = sql.slice(0, sql.indexOf("\\if :has_secrets"));
      for (const part of [
        "pg_get_triggerdef",
        "pg_get_indexdef",
        "pg_get_viewdef",
        "public.eligible_administrators",
        "public." + owner,
        "public." + table,
        ...indexes,
        "public.security_state WHERE singleton FOR UPDATE",
        "clock_timestamp()",
      ])
        assert.ok(guard.includes(part), part);
      assert.ok(!guard.includes("public." + other.table));
      assert.ok(!guard.includes("SET LOCAL search_path = pg_catalog, public"));
      const dir = new URL(
        "../../../crates/adapters/migrations/",
        import.meta.url,
      );
      const sources = new Map();
      for (const file of (await readdir(dir)).sort()) {
        const source = await readFile(new URL(file, dir), "utf8");
        for (const [, name, body] of source.matchAll(
          /CREATE (?:OR REPLACE )?FUNCTION (\w+)\([^)]*\) RETURNS .*? AS \$\$([\s\S]*?)\$\$;/g,
        ))
          sources.set(name, body);
      }
      for (const name of [
        transition,
        "require_active_administrator",
        "guard_security_state",
        "bump_policy_revision",
        "forbid_mutation",
      ]) {
        const hash = createHash("sha256")
          .update(sources.get(name))
          .digest("hex");
        assert.ok(
          guard
            .split("\n")
            .some(
              (line) =>
                line.includes("public." + name + "(") && line.includes(hash),
            ),
          name,
        );
      }
    },
  );

  test(
    scope +
      " retires one ordered batch and records only that class before returning committed counts",
    () => {
      const sql = build();
      const changes = sql.slice(
        sql.indexOf("\\if :has_secrets"),
        sql.indexOf("SET CONSTRAINTS ALL IMMEDIATE;"),
      );
      assert.deepEqual(
        [...sql.matchAll(/(?:UPDATE ONLY|INSERT INTO) public\.(\w+)/g)].map(
          (m) => m[1],
        ),
        [table, "recovery_secret_audit"],
      );
      assert.ok(
        changes.includes(
          "FROM ONLY public." +
            table +
            " WHERE NOT retired ORDER BY id LIMIT 100",
        ),
      );
      assert.ok(
        changes.includes(
          "UPDATE ONLY public." + table + " s SET retired = true",
        ),
      );
      assert.match(changes, /changed = selected/);
      assert.ok(changes.includes("changed AS " + count));
      assert.ok(changes.includes("\\set " + other.count + " 0"));
      assert.ok(changes.includes("\\else\n\\set " + count + " 0\n\\endif"));
      for (const item of [
        proof.operation,
        proof.approval_sha256,
        proof.completion_sha256,
        "TABLE expected EXCEPT ALL TABLE logged",
        "TABLE logged EXCEPT ALL TABLE expected",
      ])
        assert.ok(changes.includes(item), item);
      assert.doesNotMatch(
        changes,
        /expires_ms|created_ms|verifier|DELETE|TRUNCATE|ON CONFLICT|logout|registration_audit|RETURNING \*/i,
      );
      assert.ok(
        sql.includes(
          "policy_revision = :original_revision::pg_catalog.int8 + " +
            (count === "client_secrets"
              ? ":client_secrets"
              : "CASE WHEN :resource_secrets > 0 THEN 1 ELSE 0 END"),
        ),
      );
      assert.ok(sql.includes("pg_catalog.format('%s|%s', :" + count + ","));
      assert.ok(
        sql.lastIndexOf("clock_timestamp()") >
          sql.lastIndexOf("SET CONSTRAINTS ALL IMMEDIATE;"),
      );
      assert.match(sql, /COMMIT;\s*\\echo :result\s*$/);
    },
  );
}
