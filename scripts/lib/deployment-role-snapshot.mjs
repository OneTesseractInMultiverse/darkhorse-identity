import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const target = /^dh_recovery_([0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxRoles = 128;
const maxRoleCapabilities = 256;
// Includes one overflow entry in each array, plus two int8s and three flags.
const maxBytes = 24 * 1024;

function identifier(value) {
  return (
    typeof value === "string" &&
    uuid.test(value) &&
    value !== "00000000-0000-0000-0000-000000000000"
  );
}

export function roleReviewScope(principal, application) {
  if ([principal, application].every((id) => id === undefined || id === ""))
    return undefined;
  if (!identifier(principal) || !identifier(application))
    throw new Error("Role review scope requires two canonical non-nil UUIDs.");
  return { principal_id: principal, application_id: application };
}

function revision(value) {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]{0,18})$/.test(value) &&
    BigInt(value) <= 9223372036854775807n
  );
}

const roleFields = [
  "principal_id",
  "application_id",
  "principal_revision",
  "policy_revision",
  "role_ids",
];
const authorityFields = [
  ...roleFields,
  "principal_active",
  "application_active",
  "platform_administrator",
  "role_capabilities",
];

function hasFields(value, fields) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

function canonicalAssignments(value) {
  const {
    principal_id,
    application_id,
    principal_revision,
    policy_revision,
    role_ids,
  } = value;
  if (
    !identifier(principal_id) ||
    !identifier(application_id) ||
    !revision(principal_revision) ||
    !revision(policy_revision) ||
    !Array.isArray(role_ids) ||
    role_ids.length > maxRoles
  )
    throw new Error("Invalid role snapshot.");
  let previous = "";
  for (const id of role_ids) {
    if (!identifier(id) || id <= previous)
      throw new Error("Invalid role snapshot.");
    previous = id;
  }
  return {
    principal_id,
    application_id,
    principal_revision,
    policy_revision,
    role_ids: [...role_ids],
  };
}

// Previously sealed role-only records remain inspectable without inferring
// anything about active status, administrator membership or capabilities.
export function canonicalRoleSnapshot(value) {
  return hasFields(value, roleFields)
    ? canonicalAssignments(value)
    : canonicalAuthoritySnapshot(value);
}

export function canonicalAuthoritySnapshot(value) {
  if (!hasFields(value, authorityFields))
    throw new Error("Invalid authority snapshot.");
  const assignments = canonicalAssignments(value);
  const {
    principal_active,
    application_active,
    platform_administrator,
    role_capabilities,
  } = value;
  if (
    typeof principal_active !== "boolean" ||
    typeof application_active !== "boolean" ||
    typeof platform_administrator !== "boolean" ||
    !Array.isArray(role_capabilities) ||
    role_capabilities.length > maxRoleCapabilities
  )
    throw new Error("Invalid authority snapshot.");
  const assigned = new Set(assignments.role_ids);
  const pairs = [];
  let previous = "";
  for (const pair of role_capabilities) {
    if (!hasFields(pair, ["role_id", "capability_id"]))
      throw new Error("Invalid authority snapshot.");
    const { role_id, capability_id } = pair;
    if (!assigned.has(role_id) || !identifier(capability_id))
      throw new Error("Invalid authority snapshot.");
    const key = role_id + ":" + capability_id;
    if (key <= previous) throw new Error("Invalid authority snapshot.");
    previous = key;
    pairs.push({ role_id, capability_id });
  }
  return {
    ...assignments,
    principal_active,
    application_active,
    platform_administrator,
    role_capabilities: pairs,
  };
}

// Failure of the catalog check skips the data statement entirely. The table
// locks precede the catalog snapshot and hold the validated shapes until COMMIT.
function snapshotSql(owner, { principal_id, application_id }) {
  return `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL ROLE ${owner};
SET LOCAL search_path = pg_catalog, pg_temp;
LOCK TABLE ONLY public.principals, ONLY public.applications, ONLY public.security_state,
           ONLY public.principal_roles, ONLY public.platform_administrators,
           ONLY public.roles, ONLY public.role_applications, ONLY public.role_capabilities,
           ONLY public.capabilities, ONLY public.capability_applications IN ACCESS SHARE MODE;
WITH required(relation, attribute, datatype, key_position) AS (VALUES
  ('principals', 'id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('principals', 'revision', 'pg_catalog.int8'::pg_catalog.regtype, NULL),
  ('principals', 'active', 'pg_catalog.bool'::pg_catalog.regtype, NULL),
  ('applications', 'id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('applications', 'active', 'pg_catalog.bool'::pg_catalog.regtype, NULL),
  ('security_state', 'singleton', 'pg_catalog.bool'::pg_catalog.regtype, 0),
  ('security_state', 'policy_revision', 'pg_catalog.int8'::pg_catalog.regtype, NULL),
  ('principal_roles', 'principal_id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('principal_roles', 'application_id', 'pg_catalog.uuid'::pg_catalog.regtype, 1),
  ('principal_roles', 'role_id', 'pg_catalog.uuid'::pg_catalog.regtype, 2),
  ('platform_administrators', 'principal_id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('roles', 'id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('role_applications', 'application_id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('role_applications', 'role_id', 'pg_catalog.uuid'::pg_catalog.regtype, 1),
  ('role_capabilities', 'role_id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('role_capabilities', 'capability_id', 'pg_catalog.uuid'::pg_catalog.regtype, 1),
  ('capabilities', 'id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('capability_applications', 'application_id', 'pg_catalog.uuid'::pg_catalog.regtype, 0),
  ('capability_applications', 'capability_id', 'pg_catalog.uuid'::pg_catalog.regtype, 1))
SELECT pg_catalog.count(*) = (SELECT pg_catalog.count(*) FROM required) AS supported
FROM required e
JOIN pg_catalog.pg_namespace n ON n.nspname = 'public'
JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = e.relation
JOIN pg_catalog.pg_am am ON am.oid = c.relam AND am.amname = 'heap'
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = e.attribute
JOIN pg_catalog.pg_index i ON i.indrelid = c.oid AND i.indisprimary
JOIN pg_catalog.pg_class k ON k.oid = i.indexrelid AND k.relkind = 'i'
JOIN pg_catalog.pg_am b ON b.oid = k.relam AND b.amname = 'btree'
LEFT JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[e.key_position]
WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = '${owner}'::pg_catalog.regrole
  AND NOT (c.relrowsecurity OR c.relforcerowsecurity OR c.relhasrules OR c.relhassubclass OR c.relispartition)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid)
  AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND a.attgenerated = '' AND a.atttypid = e.datatype
  AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique
  AND i.indpred IS NULL AND i.indexprs IS NULL
  AND i.indnkeyatts = (SELECT pg_catalog.count(key_position) FROM required
                      WHERE relation = e.relation)
  AND (e.key_position IS NULL OR (i.indkey[e.key_position] = a.attnum
       AND op.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
       AND op.opcmethod = b.oid AND op.opcdefault AND op.opcintype = e.datatype))
\\gset
\\if :supported
-- Bound the raw assignments and edges before sorting or checking bindings.
-- One extra row makes overflow fatal even if some bindings are missing.
WITH assigned AS MATERIALIZED (
  SELECT role_id FROM ONLY public.principal_roles
  WHERE principal_id = '${principal_id}'::pg_catalog.uuid AND application_id = '${application_id}'::pg_catalog.uuid
  LIMIT ${maxRoles + 1}
), pairs AS MATERIALIZED (
  SELECT r.role_id, c.capability_id
  FROM assigned r CROSS JOIN LATERAL (
    SELECT capability_id FROM ONLY public.role_capabilities
    WHERE role_id = r.role_id LIMIT ${maxRoleCapabilities + 1}
  ) c
  LIMIT ${maxRoleCapabilities + 1}
)
SELECT p.revision, s.policy_revision, ARRAY(SELECT role_id FROM assigned ORDER BY role_id),
       p.active, a.active,
       EXISTS (SELECT FROM ONLY public.platform_administrators WHERE principal_id = p.id),
       ARRAY(SELECT role_id::pg_catalog.text || ':' || capability_id::pg_catalog.text
             FROM pairs ORDER BY role_id, capability_id)
FROM ONLY public.principals p
CROSS JOIN ONLY public.applications a
CROSS JOIN ONLY public.security_state s
WHERE p.id = '${principal_id}'::pg_catalog.uuid AND a.id = '${application_id}'::pg_catalog.uuid AND s.singleton
  AND NOT EXISTS (
    SELECT FROM assigned r
    WHERE (SELECT 1 FROM ONLY public.roles WHERE id = r.role_id) IS NULL
       OR (SELECT 1 FROM ONLY public.role_applications
           WHERE application_id = a.id AND role_id = r.role_id) IS NULL
  )
  AND NOT EXISTS (
    SELECT FROM pairs c
    WHERE (SELECT 1 FROM ONLY public.capabilities WHERE id = c.capability_id) IS NULL
       OR (SELECT 1 FROM ONLY public.capability_applications
           WHERE application_id = a.id AND capability_id = c.capability_id) IS NULL
  )
LIMIT 2;
\\endif
COMMIT;
`;
}

function decodeObservation(scope, stdout) {
  const row =
    /^([0-9]+)\|([0-9]+)\|\{([0-9a-f,-]*)\}\|([tf])\|([tf])\|([tf])\|\{([0-9a-f,:-]*)\}\n$/.exec(
      stdout,
    );
  if (!row) throw new Error("Invalid authority snapshot.");
  const pairs = row[7] ? row[7].split(",", maxRoleCapabilities + 1) : [];
  const { principal_id, application_id, ...observation } =
    canonicalAuthoritySnapshot({
      ...scope,
      principal_revision: row[1],
      policy_revision: row[2],
      role_ids: row[3] ? row[3].split(",", maxRoles + 1) : [],
      principal_active: row[4] === "t",
      application_active: row[5] === "t",
      platform_administrator: row[6] === "t",
      role_capabilities: pairs.map((pair) => {
        const [role_id, capability_id, extra] = pair.split(":", 3);
        if (extra !== undefined) throw new Error("Invalid authority snapshot.");
        return { role_id, capability_id };
      }),
    });
  return observation;
}

// Bound both output streams while reading. Diagnostics can contain archive
// data and must never reach the operator. The container timeout survives a
// disconnected host Docker client.
async function query(stack, args, { input, signal }) {
  const process = execute("docker", [...stack.args, ...args], {
    env: stack.env,
    signal,
    maxBuffer: maxBytes,
    killSignal: "SIGKILL",
  });
  process.child.stdin.on("error", () => {});
  process.child.stdin.end(input);
  const { stdout } = await process;
  return { code: 0, stdout };
}

// Called only after pg_restore succeeds and before the existing login closes.
export async function readQuarantinedRoleSnapshot(
  stack,
  database,
  scope,
  options = {},
  connect = query,
) {
  const name = typeof database === "string" && target.exec(database);
  if (!name) throw new Error("Invalid recovery database name.");
  const selected = roleReviewScope(scope?.principal_id, scope?.application_id);
  if (!selected) throw new Error("Role review scope is required.");
  const owner = "dh_restore_" + name[1];
  const deadline = AbortSignal.timeout(40_000);
  const signal = options.signal ?? stack.signal;
  try {
    const { code, stdout } = await connect(
      stack,
      [
        "exec",
        "-T",
        "--user",
        "65534:65534",
        "-e",
        "PGCONNECT_TIMEOUT=5",
        "-e",
        "PGOPTIONS=-c search_path=pg_catalog,pg_temp -c default_transaction_read_only=on -c row_security=off -c constraint_exclusion=off -c lock_timeout=3s -c statement_timeout=15s -c transaction_timeout=25s",
        "postgres",
        "timeout",
        "--kill-after=3s",
        "30s",
        "psql",
        "-X",
        "-w",
        "-qAt",
        "-U",
        database,
        "-d",
        database,
        "-v",
        "ON_ERROR_STOP=1",
      ],
      {
        input: snapshotSql(owner, selected),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
    );
    if (
      code === 0 &&
      typeof stdout === "string" &&
      Buffer.byteLength(stdout) <= maxBytes
    )
      return decodeObservation(selected, stdout);
  } catch {
    // Includes cancellation, timeout, oversized output and invalid fields.
  }
  throw new Error(`Cannot confirm role snapshot for ${database}.`);
}
