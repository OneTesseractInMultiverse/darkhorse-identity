import { compose } from "./deployment-operations.mjs";

const targetName = /^dh_recovery_([0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})$/;

function sealedPosture(database, owner) {
  const restoreRoles = `('${database}'::pg_catalog.regrole, '${owner}'::pg_catalog.regrole)`;
  // A core autovacuum worker can maintain the target after the import closes.
  // A session under either restore role always prevents confirmation.
  return `d.datallowconn
    AND (SELECT pg_catalog.count(*) = 2
         FROM pg_catalog.pg_authid r
         WHERE r.oid IN ${restoreRoles}
           AND NOT (r.rolsuper OR r.rolcanlogin OR r.rolinherit OR r.rolcreaterole
                    OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
           AND r.rolpassword IS NULL
           AND (r.rolname = '${owner}' OR
                (r.rolconnlimit = 1 AND r.rolvaliduntil = '-infinity'::pg_catalog.timestamptz)))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m
                    WHERE m.member IN ${restoreRoles} OR m.roleid IN ${restoreRoles})
    AND d.datacl IS NOT NULL
    AND NOT EXISTS (SELECT FROM pg_catalog.aclexplode(d.datacl) a WHERE a.grantee <> d.datdba)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles r
                    WHERE (NOT r.rolsuper OR r.oid IN ('darkhorse_runtime'::pg_catalog.regrole,
                              'darkhorse_operator'::pg_catalog.regrole, 'darkhorse_owner'::pg_catalog.regrole))
                      AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CREATE, CONNECT'))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_stat_activity s
                    WHERE (s.datid = d.oid AND s.backend_type IS DISTINCT FROM 'autovacuum worker')
                       OR s.usesysid IN ${restoreRoles})`;
}

async function readIdentity(stack, database, phase, options, connect) {
  const name = typeof database === "string" && targetName.exec(database);
  if (!name) throw new Error("Invalid recovery database name.");
  // CREATE DATABASE starts with NULL datacl (PUBLIC CONNECT and TEMPORARY).
  // Sealing follows REVOKE ALL FROM PUBLIC and removal of both import grants.
  const posture =
    phase === "reserved"
      ? "NOT d.datallowconn AND d.datacl IS NULL"
      : sealedPosture(database, "dh_restore_" + name[1]);
  const input = `SELECT c.system_identifier, d.oid
    FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
    WHERE d.datname = '${database}' AND d.datdba = 'postgres'::pg_catalog.regrole
      AND NOT d.datistemplate AND d.datconnlimit = -1 AND ${posture};\n`;
  const failed = new Error(
    `Cannot confirm ${phase} restore identity for ${database}.`,
  );
  const deadline = AbortSignal.timeout(70_000);
  const signal = options.signal ?? stack.signal;
  let result;
  try {
    result = await connect(
      stack,
      [
        "exec",
        "-T",
        "-e",
        "PGCONNECT_TIMEOUT=5",
        "-e",
        "PGOPTIONS=-c search_path=pg_catalog -c default_transaction_read_only=on -c statement_timeout=30s -c lock_timeout=5s",
        "postgres",
        "timeout",
        "--kill-after=5s",
        "60s",
        "psql",
        "-X",
        "-w",
        "-qAt",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      {
        ...options,
        input,
        capture: true,
        acceptFailure: false,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
    );
  } catch {
    throw failed;
  }
  const row = /^(-?[1-9][0-9]{0,18})\|([1-9][0-9]{0,9})\n$/.exec(result.stdout);
  if (result.code !== 0 || !row) throw failed;
  // pg_control_system exposes the control file's uint64 as PostgreSQL int8.
  const system = BigInt(row[1]);
  if (BigInt.asIntN(64, system) !== system || BigInt(row[2]) > 0xffff_ffffn)
    throw failed;
  return {
    system_identifier: BigInt.asUintN(64, system).toString(),
    database_oid: row[2],
  };
}

export async function readReservedRestoreIdentity(
  stack,
  database,
  options = {},
  connect = compose,
) {
  return readIdentity(stack, database, "reserved", options, connect);
}

export async function readSealedRestoreIdentity(
  stack,
  database,
  options = {},
  connect = compose,
) {
  return readIdentity(stack, database, "sealed", options, connect);
}
