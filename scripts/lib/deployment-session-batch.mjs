import {
  grantChecks,
  immutableAudit,
  invalidationCatalog,
  invalidationSql,
} from "./deployment-invalidation-sql.mjs";

const relations = {
  security_state: { singleton: "bool" },
  browser_sessions: {
    digest: "bytea",
    principal_id: "uuid",
    credential_id: "uuid",
    credential_epoch: "int8",
    created_ms: "int8",
    seen_ms: "int8",
    expires_ms: "int8",
    revoked: "bool",
    public_id: "uuid",
  },
  authorization_codes: {
    digest: "bytea",
    request_digest: "bytea",
    client_id: "uuid",
    client_revision: "int8",
    application_revision: "int8",
    session_digest: "bytea",
    principal_id: "uuid",
    authenticated_ms: "int8",
    redirect_uri: "text",
    challenge: "bytea",
    nonce: "text",
    created_ms: "int8",
    expires_ms: "int8",
    consumed: "bool",
    scopes: "text[]",
    resource_id: "uuid",
    principal_epoch: "int8",
    capability_ceiling: "uuid[]",
  },
  recovery_invalidation_audit: {
    id: "int8",
    operation: "uuid",
    completion_sha256: "bytea",
    approval_sha256: "bytea",
    sessions: "int2",
    codes: "int2",
    occurred_ms: "int8",
  },
  principals: { id: "uuid" },
  credentials: { id: "uuid" },
  oauth_clients: { id: "uuid" },
  protected_resources: { id: "uuid" },
  authorization_requests: { digest: "bytea" },
  access_tokens: { digest: "bytea" },
  refresh_families: { code_digest: "bytea" },
  email_verifications: { principal_id: "uuid" },
  relying_party_sessions: { sid: "uuid" },
  logout_intents: { id: "int8" },
  session_audit: { id: "int8" },
  email_verification_audit: { id: "int8" },
  directory_admin_audit: { id: "int8" },
  catalog_admin_audit: { id: "int8" },
  personal_key_audit: { id: "int8" },
  profile_audit: { id: "int8" },
  media_audit: { id: "int8" },
};

const catalog = invalidationCatalog({
  relations,
  writes: [
    "browser_sessions",
    "authorization_codes",
    "recovery_invalidation_audit",
  ],
  nullable: ["nonce", "resource_id", "principal_epoch"],
  identities: [
    "recovery_invalidation_audit",
    "session_audit",
    "email_verification_audit",
    "directory_admin_audit",
    "catalog_admin_audit",
    "personal_key_audit",
    "profile_audit",
    "media_audit",
  ],
  triggers: `  ('browser_sessions', 'browser_session_transition', 19, 'public.browser_session_transition()', 'cac22baa9b15884c6333864a1bc6146ae56a92ac40efd077c10d323f921c28fa'),
  ('authorization_codes', 'code_transition', 19, 'public.code_transition()', '634b12c61f96a7e18e6b1f9ed54c5fe9ac97841de5fb73c5b257f3fcd17465b1'),
  ${immutableAudit("recovery_invalidation_audit", "recovery_invalidation_immutable")}`,
  helpers: grantChecks,
  keys: `  ('public.browser_sessions', 'FOREIGN KEY (principal_id) REFERENCES public.principals(id)'),
  ('public.browser_sessions', 'FOREIGN KEY (credential_id) REFERENCES public.credentials(id)'),
  ('public.authorization_requests', 'FOREIGN KEY (bound_session) REFERENCES public.browser_sessions(digest)'),
  ('public.authorization_requests', 'FOREIGN KEY (bound_session, principal_id, authenticated_ms) REFERENCES public.browser_sessions(digest, principal_id, created_ms)'),
  ('public.authorization_codes', 'FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id)'),
  ('public.authorization_codes', 'FOREIGN KEY (session_digest) REFERENCES public.browser_sessions(digest)'),
  ('public.authorization_codes', 'FOREIGN KEY (principal_id) REFERENCES public.principals(id)'),
  ('public.authorization_codes', 'FOREIGN KEY (session_digest, principal_id, authenticated_ms) REFERENCES public.browser_sessions(digest, principal_id, created_ms)'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest) REFERENCES public.authorization_codes(digest)'),
  ('public.authorization_codes', 'FOREIGN KEY (resource_id) REFERENCES public.protected_resources(id)'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest, resource_id) REFERENCES public.authorization_codes(digest, resource_id)'),
  ('public.refresh_families', 'FOREIGN KEY (code_digest) REFERENCES public.authorization_codes(digest)'),
  ('public.session_audit', 'FOREIGN KEY (session_id, principal_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.session_audit', 'FOREIGN KEY (actor_session_id, principal_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.email_verifications', 'FOREIGN KEY (actor_session_id, principal_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.email_verification_audit', 'FOREIGN KEY (actor_session_id, principal_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.directory_admin_audit', 'FOREIGN KEY (actor_session_id, actor_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.relying_party_sessions', 'FOREIGN KEY (session_id, principal_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.catalog_admin_audit', 'FOREIGN KEY (actor_session_id, actor_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.personal_key_audit', 'FOREIGN KEY (actor_session_id, principal_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.profile_audit', 'FOREIGN KEY (actor_session_id, actor_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.media_audit', 'FOREIGN KEY (actor_session_id, actor_id) REFERENCES public.browser_sessions(public_id, principal_id)'),
  ('public.logout_intents', 'FOREIGN KEY (session_id) REFERENCES public.browser_sessions(public_id)')`,
});

function batch(table, state, count) {
  return `WITH picked AS MATERIALIZED (
  SELECT digest FROM ONLY public.${table} WHERE NOT ${state} ORDER BY digest LIMIT 100
), transitioned AS (
  UPDATE ONLY public.${table} t SET ${state} = true
  FROM picked p WHERE t.digest = p.digest AND NOT t.${state}
  RETURNING 1
), counts AS (
  SELECT (SELECT pg_catalog.count(*) FROM picked) AS selected,
         (SELECT pg_catalog.count(*) FROM transitioned) AS changed
)
SELECT changed AS ${count} FROM counts WHERE changed = selected
\\gset`;
}

const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function audit(database, approval) {
  const { operation, completion_sha256, approval_sha256 } = approval ?? {};
  if (
    typeof operation !== "string" ||
    !uuidV4.test(operation) ||
    database !== "dh_recovery_" + operation.replaceAll("-", "") ||
    ![completion_sha256, approval_sha256].every(
      (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
    )
  )
    throw new Error("Invalid session invalidation audit binding.");

  // An empty retry must leave no audit row. Compare the returned rows in
  // both directions so a skipped, duplicated or altered entry aborts the batch.
  return `WITH expected(operation, completion_sha256, approval_sha256, sessions, codes, occurred_ms) AS (
  SELECT '${operation}'::pg_catalog.uuid,
         pg_catalog.decode('${completion_sha256}', 'hex'),
         pg_catalog.decode('${approval_sha256}', 'hex'),
         :sessions::pg_catalog.int2, :codes::pg_catalog.int2, :occurred_ms::pg_catalog.int8
  WHERE :sessions + :codes > 0
), logged AS (
  INSERT INTO public.recovery_invalidation_audit (operation, completion_sha256, approval_sha256, sessions, codes, occurred_ms)
  SELECT * FROM expected
  RETURNING operation, completion_sha256, approval_sha256, sessions, codes, occurred_ms
)
SELECT 1 AS audited
WHERE NOT EXISTS (
  (TABLE expected EXCEPT ALL TABLE logged)
  UNION ALL (TABLE logged EXCEPT ALL TABLE expected)
)
\\gset`;
}

export function sessionBatchSql(database, identity, approval) {
  return invalidationSql(database, identity, approval, {
    catalog,
    changes: `${batch("browser_sessions", "revoked", "sessions")}
${batch("authorization_codes", "consumed", "codes")}
${audit(database, approval)}`,
    result: `SELECT pg_catalog.format('%s|%s|%s', :sessions, :codes,
  EXISTS (SELECT FROM ONLY public.browser_sessions WHERE NOT revoked) OR
  EXISTS (SELECT FROM ONLY public.authorization_codes WHERE NOT consumed)) AS result`,
  });
}
