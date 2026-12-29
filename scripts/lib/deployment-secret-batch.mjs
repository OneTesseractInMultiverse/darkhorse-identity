import { recoveryAuditSql } from "./deployment-invalidation-audit.mjs";
import { invalidationSql } from "./deployment-invalidation-sql.mjs";
import {
  clientSecretCatalog,
  resourceSecretCatalog,
} from "./deployment-secret-catalog.mjs";

// Only these compiled declarations select relations or SQL expressions.
// Migrations 0005 and 0011 advance policy revision per row and per
// statement respectively. Never send an empty UPDATE on a retry.
const clients = {
  scope: "client-secrets",
  catalog: clientSecretCatalog,
  table: "oauth_client_secrets",
  count: "client_secrets",
  other: "resource_secrets",
  increment: ":client_secrets",
};
const resources = {
  scope: "resource-introspection-secrets",
  catalog: resourceSecretCatalog,
  table: "resource_introspection_secrets",
  count: "resource_secrets",
  other: "client_secrets",
  increment: "CASE WHEN :resource_secrets > 0 THEN 1 ELSE 0 END",
};

function retire({ table, count }) {
  return `WITH picked AS MATERIALIZED (
  SELECT id FROM ONLY public.${table} WHERE NOT retired ORDER BY id LIMIT 100
), transitioned AS (
  UPDATE ONLY public.${table} s SET retired = true
  FROM picked p WHERE s.id = p.id AND NOT s.retired
  RETURNING 1
), counts AS (
  SELECT (SELECT pg_catalog.count(*) FROM picked) AS selected,
         (SELECT pg_catalog.count(*) FROM transitioned) AS changed
)
SELECT changed AS ${count} FROM counts WHERE changed = selected AND selected BETWEEN 1 AND 100
\\gset`;
}

function secretBatch(spec, database, identity, approval) {
  const { scope, catalog, table, count, other, increment } = spec;
  if (approval?.action !== `darkhorse.recovery.invalidate-${scope}.v1`)
    throw new Error("Invalid secret retirement scope.");
  const remaining = `EXISTS (SELECT FROM ONLY public.${table} WHERE NOT retired)`;
  return invalidationSql(database, identity, approval, {
    catalog,
    changes: `SELECT policy_revision AS original_revision, ${remaining} AS has_secrets
FROM ONLY public.security_state WHERE singleton
\\gset
\\if :has_secrets
SET LOCAL search_path = pg_catalog, public, pg_temp;
${retire(spec)}
\\set ${other} 0
${recoveryAuditSql(database, approval, scope)}
\\else
\\set ${count} 0
\\endif`,
    result: `SET LOCAL search_path = pg_catalog, pg_temp;
SELECT pg_catalog.format('%s|%s', :${count}, ${remaining}) AS result
FROM ONLY public.security_state WHERE singleton
  AND policy_revision = :original_revision::pg_catalog.int8 + ${increment}`,
  });
}

export function clientSecretBatchSql(database, identity, approval) {
  return secretBatch(clients, database, identity, approval);
}
export function resourceSecretBatchSql(database, identity, approval) {
  return secretBatch(resources, database, identity, approval);
}
