import { compose } from "./deployment-operations.mjs";

// Probe the running PostgreSQL policy. An old stack can still have the previous HBA loaded.
export async function requireRestoreIsolation(
  stack,
  database,
  options = {},
  connect = compose,
) {
  if (!/^dh_recovery_[0-9a-f]{32}$/.test(database))
    throw new Error("Invalid recovery database.");
  for (const [target, transport] of [
    ["postgres", "socket"],
    [database, "require"],
    [database, "disable"],
  ]) {
    const socket = transport === "socket";
    const result = await connect(
      stack,
      [
        "exec",
        "-T",
        "-e",
        "PGCONNECT_TIMEOUT=5",
        "-e",
        "PGGSSENCMODE=disable",
        "-e",
        "PGSSLMODE=" + (socket ? "disable" : transport),
        "postgres",
        "psql",
        "-X",
        "-w",
        ...(socket ? [] : ["-h", "127.0.0.1"]),
        "-U",
        database,
        "-d",
        target,
        "-Atc",
        "SELECT 1",
      ],
      { ...options, capture: true, acceptFailure: true },
    );
    const expected = `pg_hba.conf rejects connection for host "${socket ? "[local]" : "127.0.0.1"}", user "${database}", database "${target}", ${transport === "require" ? "SSL encryption" : "no encryption"}`;
    if (result.code !== 2 || !result.stderr.trimEnd().endsWith(expected)) {
      throw new Error(
        "Load the recovery connection rules in PostgreSQL before restoring an archive.",
      );
    }
  }
}
