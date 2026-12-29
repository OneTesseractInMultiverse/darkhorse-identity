import { readQuarantinedSnapshot } from "./deployment-snapshot-query.mjs";

// The order is part of the sealed record format. Primary keys are checked
// against the catalog only. No column values are part of the observation.
const primaryKeys = {
  access_tokens: { digest: "bytea" },
  applications: { id: "uuid" },
  authorization_codes: { digest: "bytea" },
  authorization_requests: { digest: "bytea" },
  authorization_resource_grants: { request_digest: "bytea" },
  browser_sessions: { digest: "bytea" },
  capabilities: { id: "uuid" },
  capability_applications: { application_id: "uuid", capability_id: "uuid" },
  client_redirects: { client_id: "uuid", uri: "text" },
  client_resources: { client_id: "uuid", resource_id: "uuid" },
  client_scopes: { client_id: "uuid", scope_id: "uuid" },
  credential_logout_events: { ordering: "int8" },
  credentials: { id: "uuid" },
  email_verifications: { principal_id: "uuid" },
  invitations: { id: "uuid" },
  logout_account_intents: { id: "int8" },
  logout_credential_intents: { id: "int8" },
  logout_deliveries: { id: "uuid" },
  logout_destinations: { client_id: "uuid", revision: "int8" },
  logout_intents: { id: "int8" },
  media_assets: { id: "uuid" },
  oauth_client_secrets: { id: "uuid" },
  oauth_clients: { id: "uuid" },
  oauth_consents: { principal_id: "uuid", client_id: "uuid", resource: "text" },
  password_credentials: { credential_id: "uuid" },
  personal_key_grants: { credential_id: "uuid", resource_id: "uuid" },
  personal_key_verifiers: { credential_id: "uuid" },
  personal_keys: { credential_id: "uuid" },
  platform_administrators: { principal_id: "uuid" },
  principal_roles: {
    principal_id: "uuid",
    application_id: "uuid",
    role_id: "uuid",
  },
  principals: { id: "uuid" },
  protected_resources: { id: "uuid" },
  refresh_families: { code_digest: "bytea" },
  refresh_tokens: { digest: "bytea" },
  relying_party_sessions: { sid: "uuid" },
  resource_capabilities: {
    application_id: "uuid",
    resource_id: "uuid",
    capability_id: "uuid",
  },
  resource_introspection: { resource_id: "uuid" },
  resource_introspection_secrets: { id: "uuid" },
  resource_scopes: { id: "uuid" },
  role_applications: { application_id: "uuid", role_id: "uuid" },
  role_capabilities: { role_id: "uuid", capability_id: "uuid" },
  roles: { id: "uuid" },
  scope_capabilities: { scope_id: "uuid", capability_id: "uuid" },
  signing_keys: { kid: "text" },
};
export const recoveryInventoryRelations = Object.freeze(
  Object.keys(primaryKeys),
);
const limit = 10_000;
const saturated = limit + "+";

export function canonicalRecoveryInventory(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Reflect.ownKeys(value).length !== recoveryInventoryRelations.length
  )
    throw new Error("Invalid recovery inventory.");
  const result = {};
  for (const name of recoveryInventoryRelations) {
    const count = value[name];
    if (
      !Object.hasOwn(value, name) ||
      (count !== saturated &&
        (!Number.isInteger(count) ||
          Object.is(count, -0) ||
          count < 0 ||
          count >= limit))
    )
      throw new Error("Invalid recovery inventory.");
    result[name] = count;
  }
  return result;
}

// Lock all relations before the first snapshot. A failed guard prevents psql
// from even sending the statement referencing the restored tables. Secondary
// indexes include expression and partial indexes in the supported schema.
// The planner can examine those even with index scans disabled. Reject index
// dependencies on non-system objects other than the owning table/constraint.
function inventorySql(owner) {
  const keys = recoveryInventoryRelations.flatMap((table) =>
    Object.entries(primaryKeys[table]).map(
      ([name, type], index, columns) =>
        `('${table}', '${name}', 'pg_catalog.${type}'::pg_catalog.regtype, ${index}, ${columns.length})`,
    ),
  );
  const counts = recoveryInventoryRelations.map(
    (table) =>
      `(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ONLY public.${table} LIMIT ${limit}) bounded)`,
  );
  return `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL ROLE ${owner};
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL enable_indexscan = off;
SET LOCAL enable_indexonlyscan = off;
SET LOCAL enable_bitmapscan = off;
SET LOCAL max_parallel_workers_per_gather = 0;
LOCK TABLE ONLY public.${recoveryInventoryRelations.join(",\n           ONLY public.")} IN ACCESS SHARE MODE;
WITH required(relation, attribute, datatype, key_position, key_size) AS (VALUES
  ${keys.join(",\n  ")})
SELECT pg_catalog.count(*) = (SELECT pg_catalog.count(*) FROM required) AS supported
FROM required e
JOIN pg_catalog.pg_namespace n ON n.nspname = 'public'
JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = e.relation
JOIN pg_catalog.pg_am am ON am.oid = c.relam AND am.amname = 'heap'
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = e.attribute
JOIN pg_catalog.pg_index i ON i.indrelid = c.oid AND i.indisprimary
JOIN pg_catalog.pg_class k ON k.oid = i.indexrelid AND k.relkind = 'i'
JOIN pg_catalog.pg_am b ON b.oid = k.relam AND b.amname = 'btree'
JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[e.key_position]
WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = '${owner}'::pg_catalog.regrole
  AND NOT (c.relrowsecurity OR c.relforcerowsecurity OR c.relhasrules OR c.relhassubclass OR c.relispartition)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid)
  AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND a.attgenerated = '' AND a.atttypid = e.datatype
  AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique
  AND i.indpred IS NULL AND i.indexprs IS NULL
  AND i.indnkeyatts = e.key_size AND i.indnatts = e.key_size AND i.indkey[e.key_position] = a.attnum
  AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
  AND op.opcmethod = b.oid AND op.opcdefault AND op.opcintype = e.datatype
  AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_index x
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
                             AND d.objid = x.indexrelid
    WHERE x.indrelid = c.oid
      AND d.refobjid >= 16384 -- FirstNormalObjectId
      AND NOT (d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = c.oid)
      AND d.refclassid <> 'pg_catalog.pg_constraint'::pg_catalog.regclass
  )
\\gset
\\if :supported
SELECT ${counts.join(",\n       ")};
\\endif
COMMIT;
`;
}

function decodeInventory(stdout) {
  const fields = stdout
    .slice(0, -1)
    .split("|", recoveryInventoryRelations.length + 1);
  if (
    !stdout.endsWith("\n") ||
    fields.length !== recoveryInventoryRelations.length
  )
    throw new Error("Invalid recovery inventory.");
  const result = {};
  for (const [index, name] of recoveryInventoryRelations.entries()) {
    const field = fields[index];
    if (!/^(0|[1-9][0-9]{0,4})$/.test(field) || Number(field) > limit)
      throw new Error("Invalid recovery inventory.");
    result[name] = Number(field) === limit ? saturated : Number(field);
  }
  return result;
}

export async function readQuarantinedInventory(
  stack,
  database,
  options = {},
  connect,
) {
  return readQuarantinedSnapshot(
    stack,
    database,
    options,
    connect,
    inventorySql,
    decodeInventory,
    "recovery inventory",
  );
}
