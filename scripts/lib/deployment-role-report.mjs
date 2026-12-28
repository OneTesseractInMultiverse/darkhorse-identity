import { createHash } from "node:crypto";

const bindingFields = ["deployment", "issuer", "operation", "archive_sha256"];
const scopeFields = ["principal_id", "application_id"];
const revisions = ["principal_revision", "policy_revision"];
const flags = [
  "principal_active",
  "application_active",
  "platform_administrator",
];
const partitions = ["matching_", "restored_only_", "approved_only_"];
const roleFields = [
  ...bindingFields,
  ...scopeFields,
  ...revisions,
  "issued_at",
  "expires_at",
  "evidence_sha256",
  ...partitions.map((prefix) => prefix + "role_ids"),
];
const authorityFields = [
  ...roleFields,
  ...flags.flatMap((flag) => ["restored_" + flag, "approved_" + flag]),
  ...partitions.map((prefix) => prefix + "role_capabilities"),
  "authority_matches",
];

function requireValid(condition) {
  if (!condition)
    throw new Error(
      "Role approval could not be verified for this restore and scope.",
    );
}

function capabilityKey(pair) {
  requireValid(
    pair &&
      Object.keys(pair).length === 2 &&
      typeof pair.role_id === "string" &&
      typeof pair.capability_id === "string",
  );
  return pair.role_id + ":" + pair.capability_id;
}

// Check that the verifier returned exactly the signed and observed values.
// The verifier alone authenticates the decision and computes the comparison.
function checkPartition(report, suffix, observed, approved, key) {
  requireValid(Array.isArray(approved));
  const groups = partitions.map((prefix) => {
    const values = report[prefix + suffix];
    requireValid(
      Array.isArray(values) &&
        values.length <= Math.max(observed.length, approved.length),
    );
    const keys = values.map(key);
    requireValid(
      keys.every(
        (value, i) => typeof value === "string" && (!i || keys[i - 1] < value),
      ),
    );
    return keys;
  });
  const [matching, restoredOnly, approvedOnly] = groups;
  requireValid(
    new Set(groups.flat()).size ===
      matching.length + restoredOnly.length + approvedOnly.length,
  );
  for (const [source, differences] of [
    [observed, restoredOnly],
    [approved, approvedOnly],
  ]) {
    const expected = new Set(source.map(key));
    requireValid(
      expected.size === matching.length + differences.length &&
        [...matching, ...differences].every((value) => expected.has(value)),
    );
  }
  return restoredOnly.length === 0 && approvedOnly.length === 0;
}

export function verifiedRoleReport(report, admission, snapshot, bytes) {
  requireValid(
    report &&
      report.evidence_sha256 ===
        createHash("sha256").update(bytes).digest("hex"),
  );
  let approval;
  try {
    approval = JSON.parse(bytes);
  } catch {
    requireValid(false);
  }
  const extended = Object.hasOwn(snapshot, "role_capabilities");
  requireValid(
    approval?.action ===
      (extended
        ? "darkhorse.recovery.review-roles.v2"
        : "darkhorse.recovery.review-roles.v1"),
  );
  // Only explicitly named fields may cross the managed output boundary.
  const fields = extended ? authorityFields : roleFields;
  requireValid(
    Object.keys(report).length === fields.length &&
      fields.every((field) => Object.hasOwn(report, field)),
  );
  for (const field of bindingFields)
    requireValid(
      report[field] === admission[field] &&
        approval[field] === admission[field],
    );
  for (const field of scopeFields)
    requireValid(
      report[field] === snapshot[field] && approval[field] === snapshot[field],
    );
  for (const field of revisions)
    requireValid(report[field] === snapshot[field]);
  requireValid(
    report.issued_at === approval.issued_at &&
      report.expires_at === approval.expires_at,
  );
  const rolesMatch = checkPartition(
    report,
    "role_ids",
    snapshot.role_ids,
    approval.approved_role_ids,
    (id) => id,
  );
  if (extended) {
    requireValid(typeof report.authority_matches === "boolean");
    for (const field of flags) {
      requireValid(
        report["restored_" + field] === snapshot[field] &&
          report["approved_" + field] === approval[field],
      );
    }
    const grantsMatch = checkPartition(
      report,
      "role_capabilities",
      snapshot.role_capabilities,
      approval.approved_role_capabilities,
      capabilityKey,
    );
    const statusMatches = flags.every(
      (field) => snapshot[field] === approval[field],
    );
    requireValid(
      report.authority_matches === (rolesMatch && grantsMatch && statusMatches),
    );
  }
  return report;
}
