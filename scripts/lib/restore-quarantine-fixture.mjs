export function requireQuarantine(database) {
  if (!/^dh_recovery_[0-9a-f]{32}$/.test(database))
    throw new Error("Quarantine database rejected.");
}

export async function assertQuarantineConnectionsDenied(
  compose,
  stack,
  database,
) {
  requireQuarantine(database);
  for (const role of [
    "darkhorse_runtime",
    "darkhorse_operator",
    "darkhorse_owner",
  ]) {
    const result = await compose(
      stack,
      [
        "exec",
        "-T",
        "postgres",
        "psql",
        "-X",
        "-w",
        "-U",
        role,
        "-d",
        database,
        "-Atc",
        "SELECT 1",
      ],
      { capture: true, acceptFailure: true },
    );
    requireConnectionDenial(result, role, database);
  }
}

function requireConnectionDenial(result, role, database) {
  if (
    result.code !== 2 ||
    !new RegExp(
      `FATAL:\\s+permission denied for database "${database}"$`,
      "m",
    ).test(result.stderr)
  ) {
    throw new Error(`Expected quarantine CONNECT denial for ${role}.`);
  }
}
