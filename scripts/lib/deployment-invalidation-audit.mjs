const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function recoveryAuditSql(database, approval, scope) {
  if (scope !== "sessions-codes" && scope !== "personal-keys")
    throw new Error("Unknown recovery audit.");
  const keys = scope === "personal-keys";
  const table = keys
    ? "recovery_personal_key_audit"
    : "recovery_invalidation_audit";
  const counts = keys ? ["personal_keys"] : ["sessions", "codes"];
  const columns = [
    "operation",
    "completion_sha256",
    "approval_sha256",
    ...counts,
    "occurred_ms",
  ].join(", ");
  const values = counts.map((name) => `:${name}::pg_catalog.int2`).join(", ");
  const total = counts.map((name) => ":" + name).join(" + ");
  const { operation, completion_sha256, approval_sha256 } = approval ?? {};
  if (
    typeof operation !== "string" ||
    !uuidV4.test(operation) ||
    database !== "dh_recovery_" + operation.replaceAll("-", "") ||
    ![completion_sha256, approval_sha256].every(
      (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
    )
  )
    throw new Error("Invalid recovery audit binding.");

  // An empty retry must leave no audit row. Compare the returned rows in
  // both directions so a skipped, duplicated or altered entry aborts the batch.
  return `WITH expected(${columns}) AS (
  SELECT '${operation}'::pg_catalog.uuid,
         pg_catalog.decode('${completion_sha256}', 'hex'),
         pg_catalog.decode('${approval_sha256}', 'hex'),
         ${values}, :occurred_ms::pg_catalog.int8
  WHERE ${total} > 0
), logged AS (
  INSERT INTO public.${table} (${columns})
  SELECT * FROM expected
  RETURNING ${columns}
)
SELECT 1 AS audited
WHERE NOT EXISTS (
  (TABLE expected EXCEPT ALL TABLE logged)
  UNION ALL (TABLE logged EXCEPT ALL TABLE expected)
)
\\gset`;
}
