const recovery = /^dh_recovery_([0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})$/;

// Compiled from static, migration-specific declarations in the batch adapters.
// Never splice input from the restore or an approval into the catalog check.
export const grantChecks = `  ('public.oidc_identity_scopes(pg_catalog.text[])', '9914e1b3e1c8083c6302993d5a10a966a0a0b4dddcb5836d24b93e6372102c5b'),
  ('public.capability_ceiling_valid(pg_catalog.uuid[])', '636ea57076b88490da9c3bc062d9129e27d6604d67a91952f01672420488fae9'),
  ('public.resource_token_scopes(pg_catalog.text[])', '3b99a81e326087b3eeef019ede8f8d8940aae802567b36e3406cd24f24fb5639')`;

export function immutableAudit(table, trigger, definition) {
  return `('${table}', '${trigger}', 27, 'public.forbid_mutation()', '180e3bea741437195dbc29e2f60b2ff3fb35a32ad025a7a3d7a0a12beaa7bd9d'${definition ? `, '${definition}'` : ""})`;
}

// The first column is the single-column primary key. Pin the whole row for
// writes (transition triggers inspect OLD and NEW), only the projection for
// reads and the keys of tables involved in referential checks.
export function invalidationCatalog({
  relations,
  writes,
  nullable,
  identities,
  partialIndexes = [],
  triggers,
  pinTriggerDefinitions = false,
  helpers,
  keys,
}) {
  const columns = Object.entries(relations).flatMap(([table, fields]) =>
    Object.entries(fields).map(
      ([field, type], position) =>
        `('${table}', '${field}', 'pg_catalog.${type}'::pg_catalog.regtype, ${position === 0})`,
    ),
  );

  // Column conditions, WHEN predicates and deferred constraint triggers
  // require the complete declaration in addition to the function body.
  const declaration = pinTriggerDefinitions
    ? `pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.pg_get_triggerdef(t.oid), 'UTF8')), 'hex') = e.definition`
    : `t.tgqual IS NULL AND t.tgattr = ''::pg_catalog.int2vector AND t.tgconstraint = 0`;

  return `LOCK TABLE ONLY public.${Object.keys(relations).join(",\n           ONLY public.")} IN SHARE ROW EXCLUSIVE MODE;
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
  SELECT * FROM protected WHERE relname IN ('${writes.join("', '")}')
), triggers(relation, name, bits, routine, digest${pinTriggerDefinitions ? ", definition" : ""}) AS (VALUES
${triggers}
), helpers(routine, digest) AS (
${helpers ? "VALUES\n" + helpers : "SELECT NULL::text, NULL::text WHERE false"}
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
${keys}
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
    AND a.attnotnull = (e.attribute NOT IN ('${nullable.join("', '")}'))
    AND a.attidentity::pg_catalog.text = CASE WHEN e.relation IN ('${identities.join("', '")}') AND e.attribute = 'id' THEN 'a' ELSE '' END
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
        (i.indpred IS NOT NULL${partialIndexes.length ? ` AND k.relname NOT IN ('${partialIndexes.join("', '")}')` : ""})))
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
    AND t.tgnargs = 0 AND ${declaration}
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
}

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

export function invalidationSql(
  database,
  identity,
  window,
  { catalog, changes, result },
) {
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
${changes}
SET CONSTRAINTS ALL IMMEDIATE;
${result}
\\gset
${session}
${clock}
COMMIT;
\\echo :result
`;
}
