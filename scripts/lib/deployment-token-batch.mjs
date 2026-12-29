const recovery = /^dh_recovery_([0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})$/;

// The first column is the single-column primary key. Pin the whole row for
// writes (transition triggers inspect OLD and NEW), only the projection for
// reads and the keys of tables involved in referential checks.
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

const columns = Object.entries(relations).flatMap(([table, fields]) =>
  Object.entries(fields).map(
    ([field, type], position) =>
      `('${table}', '${field}', 'pg_catalog.${type}'::pg_catalog.regtype, ${position === 0})`,
  ),
);

// PostgreSQL's trigger type bits here mean BEFORE ROW for INSERT (7),
// DELETE (11), UPDATE (19) or UPDATE OR DELETE (27). Hash the exact prosrc
// bytes in the shipped migrations, including the final replacement in 0012.
// The four SQL helpers are evaluated by the access_profile CHECK on UPDATE.
const catalog = `LOCK TABLE ONLY public.${Object.keys(relations).join(",\n           ONLY public.")} IN SHARE ROW EXCLUSIVE MODE;
WITH required(relation, attribute, datatype, key_column) AS (VALUES
  ${columns.join(",\n  ")}
), protected AS (
  SELECT c.oid, c.relname FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  WHERE n.nspname = 'public' AND n.nspowner = CURRENT_USER::pg_catalog.regrole
    AND c.relname IN (SELECT relation FROM required)
    AND c.relkind = 'r' AND c.relpersistence = 'p' AND am.amname = 'heap'
    AND c.relowner = CURRENT_USER::pg_catalog.regrole
    AND NOT (c.relrowsecurity OR c.relforcerowsecurity OR c.relhasrules OR c.relhassubclass OR c.relispartition)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid)
), writes AS (
  SELECT * FROM protected WHERE relname IN ('refresh_families', 'access_tokens', 'token_audit')
), triggers(relation, name, bits, routine, digest) AS (VALUES
  ('refresh_families', 'refresh_family_transition', 19, 'public.refresh_family_transition()', '2297b8abeeecf0d60e744a2f0101416e91cfa8f4d31dab9659ee4a90773b5b6c'),
  ('refresh_families', 'refresh_family_binding', 7, 'public.refresh_family_binding()', '58bb8881c26f8d5520d5315400514ec34e748c8267fd396a7fe36525a52f9804'),
  ('refresh_families', 'refresh_family_retention', 11, 'public.refresh_family_retention()', '1c0292ad044acd7a8e2b0ea9d8c5fbda86826b455eae8173b9d3316e8a24ef56'),
  ('access_tokens', 'access_transition', 19, 'public.access_transition()', '12cf79d27c7e8c86980144067bd63fcf1b66233a43b0c799e3303f65633de91b'),
  ('access_tokens', 'access_grant_binding', 7, 'public.validate_access_grant()', '19f3806378b7c9afb8fd50bd5134de8022a7dc3851d833b52ca58d93bf85000e'),
  ('token_audit', 'token_audit_immutable', 27, 'public.forbid_mutation()', '180e3bea741437195dbc29e2f60b2ff3fb35a32ad025a7a3d7a0a12beaa7bd9d'),
  ('token_audit', 'token_redemption_session_required', 7, 'public.token_redemption_session_required()', 'c38f472614a5ca3a463d44208585636ec196089b3253436fa7ea54005d5d7dbf')
), helpers(routine, digest) AS (VALUES
  ('public.oidc_identity_scopes(pg_catalog.text[])', '9914e1b3e1c8083c6302993d5a10a966a0a0b4dddcb5836d24b93e6372102c5b'),
  ('public.oidc_identity_claims(pg_catalog.text[])', '3c05a48e6dd0909991a28d44dc465093ab380f8de42f30e9534d1054e6ef65a8'),
  ('public.capability_ceiling_valid(pg_catalog.uuid[])', '636ea57076b88490da9c3bc062d9129e27d6604d67a91952f01672420488fae9'),
  ('public.resource_token_scopes(pg_catalog.text[])', '3b99a81e326087b3eeef019ede8f8d8940aae802567b36e3406cd24f24fb5639')
), routines AS (
  SELECT routine, digest, 'plpgsql' AS language, 'v' AS volatility FROM triggers
  UNION ALL SELECT routine, digest, 'sql', 'i' FROM helpers
), valid_routines AS (
  SELECT p.oid FROM routines r
  JOIN pg_catalog.pg_proc p ON p.oid = r.routine::pg_catalog.regprocedure
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang AND l.lanname = r.language
  WHERE p.proowner = CURRENT_USER::pg_catalog.regrole AND p.prokind = 'f'
    AND NOT (p.prosecdef OR p.proisstrict OR p.proretset) AND p.proconfig IS NULL
    AND p.prosqlbody IS NULL AND p.prosupport = 0 AND p.provolatile::pg_catalog.text = r.volatility
    AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = r.digest
), installed AS (
  SELECT t.*, w.relname FROM writes w JOIN pg_catalog.pg_trigger t ON t.tgrelid = w.oid
), expected_keys(relation, definition) AS (VALUES
  ('public.refresh_families', 'FOREIGN KEY (code_digest) REFERENCES public.authorization_codes(digest)'),
  ('public.refresh_families', 'FOREIGN KEY (issuer) REFERENCES public.provider_state(issuer)'),
  ('public.refresh_tokens', 'FOREIGN KEY (code_digest) REFERENCES public.refresh_families(code_digest) ON DELETE CASCADE'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest) REFERENCES public.authorization_codes(digest)'),
  ('public.access_tokens', 'FOREIGN KEY (resource_id) REFERENCES public.protected_resources(id)'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest, resource_id) REFERENCES public.authorization_codes(digest, resource_id)'),
  ('public.access_tokens', 'FOREIGN KEY (code_digest, refresh_generation) REFERENCES public.refresh_tokens(code_digest, generation) ON DELETE CASCADE'),
  ('public.token_audit', 'FOREIGN KEY (principal_id) REFERENCES public.principals(id)'),
  ('public.token_audit', 'FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id)'),
  ('public.token_audit', 'FOREIGN KEY (relying_party_session_id, principal_id, client_id) REFERENCES public.relying_party_sessions(sid, principal_id, client_id)')
), installed_keys AS (
  SELECT c.conrelid::pg_catalog.regclass::pg_catalog.text, pg_catalog.pg_get_constraintdef(c.oid)
  FROM pg_catalog.pg_constraint c WHERE c.contype = 'f'
    AND (c.conrelid IN (SELECT oid FROM writes) OR c.confrelid IN (SELECT oid FROM writes))
)
SELECT 1 AS supported
WHERE (SELECT pg_catalog.count(*) FROM required) = (
  SELECT pg_catalog.count(*) FROM required e
  JOIN protected c ON c.relname = e.relation
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = e.attribute
  JOIN pg_catalog.pg_index i ON i.indrelid = c.oid AND i.indisprimary
  JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[0]
  WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.atttypid = e.datatype
    AND a.attnotnull = (e.attribute NOT IN ('resource_id', 'refresh_generation', 'refresh_family_id', 'relying_party_session_id'))
    AND a.attidentity::pg_catalog.text = CASE WHEN e.relation = 'token_audit' AND e.attribute = 'id' THEN 'a' ELSE '' END
    AND i.indisunique AND i.indnkeyatts = 1 AND i.indnatts = 1 AND i.indpred IS NULL AND i.indexprs IS NULL
    AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace AND op.opcdefault
    AND (NOT e.key_column OR (i.indkey[0] = a.attnum AND op.opcintype = e.datatype))
)
AND NOT EXISTS (
  SELECT FROM writes w JOIN pg_catalog.pg_attribute a ON a.attrelid = w.oid
  WHERE a.attnum > 0 AND NOT a.attisdropped
    AND NOT EXISTS (SELECT FROM required e WHERE e.relation = w.relname AND e.attribute = a.attname)
)
AND NOT EXISTS (
  SELECT FROM protected c JOIN pg_catalog.pg_index i ON i.indrelid = c.oid
  JOIN pg_catalog.pg_class k ON k.oid = i.indexrelid
  JOIN pg_catalog.pg_am am ON am.oid = k.relam
  WHERE NOT (i.indisvalid AND i.indisready AND i.indislive AND am.amname = 'btree')
    OR (c.oid IN (SELECT oid FROM writes) AND (i.indexprs IS NOT NULL OR
        (i.indpred IS NOT NULL AND k.relname <> 'access_tokens_legacy_expiry')))
    OR EXISTS (
      SELECT FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = i.indexrelid
        AND d.refobjid >= 16384
        AND NOT (d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = c.oid)
        AND d.refclassid <> 'pg_catalog.pg_constraint'::pg_catalog.regclass
    )
)
AND (SELECT pg_catalog.count(*) FROM valid_routines) = (SELECT pg_catalog.count(*) FROM routines)
AND NOT EXISTS (
  (TABLE expected_keys EXCEPT ALL TABLE installed_keys)
  UNION ALL (TABLE installed_keys EXCEPT ALL TABLE expected_keys)
)
AND NOT EXISTS (
  SELECT FROM installed t WHERE t.tgenabled <> 'O'
    OR (t.tgisinternal AND (t.tgconstraint = 0 OR t.tgfoid >= 16384))
)
AND (SELECT pg_catalog.count(*) FROM installed WHERE NOT tgisinternal) = (SELECT pg_catalog.count(*) FROM triggers)
AND (SELECT pg_catalog.count(*) FROM triggers) = (
  SELECT pg_catalog.count(*) FROM triggers e
  JOIN installed t ON t.relname = e.relation AND t.tgname = e.name
  WHERE NOT t.tgisinternal AND t.tgtype = e.bits AND t.tgfoid = e.routine::pg_catalog.regprocedure
    AND t.tgqual IS NULL AND t.tgattr = ''::pg_catalog.int2vector AND t.tgnargs = 0 AND t.tgconstraint = 0
)
AND NOT EXISTS (
  SELECT FROM pg_catalog.pg_constraint c JOIN writes w ON w.oid = c.conrelid
  WHERE NOT c.convalidated OR NOT c.conenforced
    OR (c.contype = 'c' AND EXISTS (
      SELECT FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass AND d.objid = c.oid
        AND d.refobjid >= 16384
        AND NOT (d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = c.conrelid)
        AND NOT (d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
                 AND d.refobjid IN (SELECT routine::pg_catalog.regprocedure FROM helpers))
    ))
)
\\gset`;

// With ON_ERROR_STOP, a zero-row (or multiple-row) \gset is fatal. No data
// statement is sent if a guard fails. Disconnect discards the transaction.
function checkSession(database, owner, oid) {
  const roles = `('${database}'::pg_catalog.regrole, '${owner}'::pg_catalog.regrole)`;
  return `SELECT 1 AS authorized
FROM pg_catalog.pg_database d
WHERE d.oid = ${oid} AND d.datname = pg_catalog.current_database() AND d.datname = '${database}'
  AND d.datdba = 'postgres'::pg_catalog.regrole AND d.datallowconn AND NOT d.datistemplate AND d.datconnlimit = -1
  AND SESSION_USER = '${database}' AND CURRENT_USER = '${owner}'
  AND pg_catalog.current_setting('session_replication_role') = 'origin'
  AND (SELECT pg_catalog.count(*) = 2 FROM pg_catalog.pg_roles r
       WHERE r.oid IN ${roles}
         AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
         AND ((r.rolname = '${owner}' AND NOT r.rolcanlogin)
           OR (r.rolname = '${database}' AND r.rolcanlogin AND r.rolconnlimit = 1
               AND r.rolvaliduntil = '-infinity'::pg_catalog.timestamptz)))
  AND (SELECT pg_catalog.count(*) = 1 AND pg_catalog.bool_and(
         m.member = '${database}'::pg_catalog.regrole AND m.roleid = '${owner}'::pg_catalog.regrole
         AND NOT m.admin_option AND NOT m.inherit_option AND m.set_option)
       FROM pg_catalog.pg_auth_members m WHERE m.member IN ${roles} OR m.roleid IN ${roles})
  AND (SELECT pg_catalog.count(*) = 1 AND pg_catalog.bool_and(
         a.grantee = '${database}'::pg_catalog.regrole AND a.privilege_type = 'CONNECT' AND NOT a.is_grantable)
       FROM pg_catalog.aclexplode(d.datacl) a WHERE a.grantee <> d.datdba)
\\gset`;
}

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
  const name = typeof database === "string" && recovery.exec(database);
  if (!name) throw new Error("Invalid recovery database name.");
  const oid = identity?.database_oid;
  if (
    typeof oid !== "string" ||
    !/^[1-9][0-9]{0,9}$/.test(oid) ||
    Number(oid) > 0xffff_ffff
  )
    throw new Error("Invalid recovery database identity.");
  const { issued_at, expires_at } = window ?? {};
  if (
    !Number.isSafeInteger(issued_at) ||
    !Number.isSafeInteger(expires_at) ||
    issued_at < 0 ||
    Object.is(issued_at, -0) ||
    expires_at <= issued_at
  )
    throw new Error("Invalid admission window.");

  const owner = "dh_restore_" + name[1];
  const session = checkSession(database, owner, oid);
  const clock = `WITH observed AS MATERIALIZED (
  SELECT EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) AS seconds
)
SELECT pg_catalog.floor(seconds * 1000)::pg_catalog.int8 AS occurred_ms
FROM observed WHERE seconds >= ${issued_at} AND seconds < ${expires_at}
\\gset`;

  return `BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL ROLE ${owner};
SET LOCAL row_security = off;
SET LOCAL constraint_exclusion = off;
${session}
${clock}
${catalog}
SELECT singleton AS locked FROM ONLY public.security_state WHERE singleton FOR UPDATE
\\gset
${session}
${clock}
${batch("refresh_families", "code_digest", "families", "refresh_revoked", "r.id, 0")}
${batch("access_tokens", "digest", "access", "access_revoked", "NULL, NULL")}
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_catalog.format('%s|%s|%s', :families, :access,
  EXISTS (SELECT FROM ONLY public.refresh_families WHERE NOT revoked) OR
  EXISTS (SELECT FROM ONLY public.access_tokens WHERE NOT revoked)) AS result
\\gset
${session}
${clock}
COMMIT;
\\echo :result
`;
}
