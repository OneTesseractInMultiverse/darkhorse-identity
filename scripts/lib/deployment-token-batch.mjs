import {
  grantChecks,
  immutableAudit,
  invalidationCatalog,
  invalidationSql,
} from "./deployment-invalidation-sql.mjs";

const relations = {
  security_state: { singleton: "bool" },
  authorization_codes: {
    digest: "bytea",
    principal_id: "uuid",
    client_id: "uuid",
  },
  refresh_families: {
    code_digest: "bytea",
    id: "uuid",
    issuer: "text",
    created_ms: "int8",
    expires_ms: "int8",
    revoked: "bool",
  },
  access_tokens: {
    digest: "bytea",
    code_digest: "bytea",
    audience: "text",
    scope: "text",
    claim_ceiling: "text[]",
    capability_ceiling: "uuid[]",
    created_ms: "int8",
    expires_ms: "int8",
    revoked: "bool",
    resource_id: "uuid",
    credential_id: "uuid",
    refresh_generation: "int2",
  },
  token_audit: {
    id: "int8",
    principal_id: "uuid",
    client_id: "uuid",
    event: "text",
    occurred_ms: "int8",
    refresh_family_id: "uuid",
    refresh_generation: "int2",
    relying_party_session_id: "uuid",
  },
  principals: { id: "uuid" },
  oauth_clients: { id: "uuid" },
  relying_party_sessions: { sid: "uuid" },
  refresh_tokens: { digest: "bytea" },
  protected_resources: { id: "uuid" },
  provider_state: { singleton: "bool" },
};

// PostgreSQL's trigger type bits here mean BEFORE ROW for INSERT (7),
// DELETE (11), UPDATE (19) or UPDATE OR DELETE (27). Hash the exact prosrc
// bytes in the shipped migrations, including the final replacement in 0012.
// The four SQL helpers are evaluated by the access_profile CHECK on UPDATE.
const catalog = invalidationCatalog({
  relations,
  writes: ["refresh_families", "access_tokens", "token_audit"],
  nullable: [
    "resource_id",
    "refresh_generation",
    "refresh_family_id",
    "relying_party_session_id",
  ],
  identities: ["token_audit"],
  partialIndexes: ["access_tokens_legacy_expiry"],
  triggers: `  ('refresh_families', 'refresh_family_transition', 19, 'public.refresh_family_transition()', '2297b8abeeecf0d60e744a2f0101416e91cfa8f4d31dab9659ee4a90773b5b6c'),
  ('refresh_families', 'refresh_family_binding', 7, 'public.refresh_family_binding()', '58bb8881c26f8d5520d5315400514ec34e748c8267fd396a7fe36525a52f9804'),
  ('refresh_families', 'refresh_family_retention', 11, 'public.refresh_family_retention()', '1c0292ad044acd7a8e2b0ea9d8c5fbda86826b455eae8173b9d3316e8a24ef56'),
  ('access_tokens', 'access_transition', 19, 'public.access_transition()', '12cf79d27c7e8c86980144067bd63fcf1b66233a43b0c799e3303f65633de91b'),
  ('access_tokens', 'access_grant_binding', 7, 'public.validate_access_grant()', '19f3806378b7c9afb8fd50bd5134de8022a7dc3851d833b52ca58d93bf85000e'),
  ${immutableAudit("token_audit", "token_audit_immutable")},
  ('token_audit', 'token_redemption_session_required', 7, 'public.token_redemption_session_required()', 'c38f472614a5ca3a463d44208585636ec196089b3253436fa7ea54005d5d7dbf')`,
  helpers: `${grantChecks},
  ('public.oidc_identity_claims(pg_catalog.text[])', '3c05a48e6dd0909991a28d44dc465093ab380f8de42f30e9534d1054e6ef65a8')`,
  keys: `  ('public.refresh_families', 'FOREIGN KEY (code_digest) REFERENCES public.authorization_codes(digest)'),
  ('public.refresh_families', 'FOREIGN KEY (issuer) REFERENCES public.provider_state(issuer)'),
  ('public.refresh_tokens', 'FOREIGN KEY (code_digest) REFERENCES public.refresh_families(code_digest) ON DELETE CASCADE'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest) REFERENCES public.authorization_codes(digest)'),
  ('public.access_tokens', 'FOREIGN KEY (resource_id) REFERENCES public.protected_resources(id)'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest, resource_id) REFERENCES public.authorization_codes(digest, resource_id)'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest, refresh_generation) REFERENCES public.refresh_tokens(code_digest, generation) ON DELETE CASCADE'),
  ('public.token_audit', 'FOREIGN KEY (principal_id) REFERENCES public.principals(id)'),
  ('public.token_audit', 'FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id)'),
  ('public.token_audit', 'FOREIGN KEY (relying_party_session_id, principal_id, client_id) REFERENCES public.relying_party_sessions(sid, principal_id, client_id)')`,
});

function batch(table, key, count, event, context) {
  return `WITH picked AS MATERIALIZED (
  SELECT ${key} FROM ONLY public.${table} WHERE NOT revoked ORDER BY ${key} LIMIT 100
), revoked AS (
  UPDATE ONLY public.${table} t SET revoked = true
  FROM picked p WHERE t.${key} = p.${key} AND NOT t.revoked
  RETURNING t.code_digest${table === "refresh_families" ? ", t.id" : ""}
), logged AS (
  INSERT INTO public.token_audit (principal_id, client_id, event, occurred_ms,
                                  refresh_family_id, refresh_generation, relying_party_session_id)
  SELECT c.principal_id, c.client_id, '${event}', :occurred_ms, ${context}, NULL
  FROM revoked r JOIN ONLY public.authorization_codes c ON c.digest = r.code_digest
  JOIN ONLY public.principals p ON p.id = c.principal_id
  JOIN ONLY public.oauth_clients o ON o.id = c.client_id
  RETURNING 1
), counts AS (
  SELECT (SELECT pg_catalog.count(*) FROM picked) AS selected,
         (SELECT pg_catalog.count(*) FROM revoked) AS changed,
         (SELECT pg_catalog.count(*) FROM logged) AS audited
)
SELECT changed AS ${count} FROM counts WHERE changed = selected AND audited = changed
\\gset`;
}

export function tokenBatchSql(database, identity, window) {
  return invalidationSql(database, identity, window, {
    catalog,
    changes: `${batch("refresh_families", "code_digest", "families", "refresh_revoked", "r.id, 0")}
${batch("access_tokens", "digest", "access", "access_revoked", "NULL, NULL")}`,
    result: `SELECT pg_catalog.format('%s|%s|%s', :families, :access,
  EXISTS (SELECT FROM ONLY public.refresh_families WHERE NOT revoked) OR
  EXISTS (SELECT FROM ONLY public.access_tokens WHERE NOT revoked)) AS result`,
  });
}
