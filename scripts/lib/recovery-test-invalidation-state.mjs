import assert from "node:assert/strict";

// Fingerprint complete multisets so assertions never print credential data.
// Compare each intentionally omitted column separately, including failures.
export function preservedRows(mutable, extra) {
  const tables = [
    "authorization_codes",
    "authorization_requests",
    "refresh_tokens",
    "access_tokens",
    "refresh_families",
    "browser_sessions",
    "credentials",
    "password_credentials",
    "personal_keys",
    "personal_key_verifiers",
    "personal_key_grants",
    "personal_key_policy",
    "personal_key_audit",
    "invitations",
    "invitation_audit",
    "oauth_clients",
    "oauth_client_secrets",
    "resource_introspection_secrets",
    "signing_keys",
    "session_audit",
    "consent_audit",
    "oauth_consents",
    "authorization_resource_grants",
    ...extra,
  ];
  const fingerprints = tables.map((table) => {
    const omit = mutable[table] ? ` - '${mutable[table]}'` : "";
    return `('${table}', (SELECT sha256(convert_to(jsonb_agg(v ORDER BY v)::text,'UTF8'))
    FROM (SELECT to_jsonb(t)${omit} AS v FROM public.${table} t) rows))`;
  });
  // A complete registration and grant snapshot exceeds the 50 key/value
  // pairs accepted by a single json_build_object call.
  return `(SELECT json_object_agg(name, digest) FROM (VALUES
    ${fingerprints.join(",\n    ")}) fingerprints(name, digest))`;
}

export async function checkUnexpectedTrigger(query, database, table, deny) {
  await query(
    `BEGIN;
    CREATE TRIGGER unexpected BEFORE UPDATE ON public.${table}
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
    ALTER TABLE public.${table} DISABLE TRIGGER unexpected;
    COMMIT;`,
    database,
  );
  try {
    await deny("even a disabled extra trigger must block invalidation");
  } finally {
    await query(`DROP TRIGGER unexpected ON public.${table}`, database);
  }
}

export async function checkAuditRollback(query, database, table, assertDenied) {
  // Only in this disposable restore, force the next aggregate insert to
  // collide with batch one's audit ID. Sequence advancement survives rollback
  // and distinguishes the real insert failure from an earlier guard denial.
  const sequence = `public.${table}_id_seq`;
  const latest = `(SELECT max(id) FROM public.${table})`;
  await query(`SELECT setval('${sequence}',${latest},false)`, database);
  try {
    await assertDenied(
      "aggregate audit insertion failure must roll back the entire batch",
    );
    assert.equal(
      await query(
        `SELECT is_called AND last_value=${latest} FROM ${sequence}`,
        database,
      ),
      "t",
      "the aggregate audit insert was reached",
    );
  } finally {
    await query(`SELECT setval('${sequence}',${latest},true)`, database);
  }
}

export function expectBatch(audit, observed, proof, counts) {
  assert.equal(observed.length, audit.length + 1);
  const { id, occurred_ms } = observed.at(-1);
  assert.ok(Number.isSafeInteger(id) && id > (audit.at(-1)?.id ?? 0));
  assert.ok(
    Number.isSafeInteger(occurred_ms) &&
      occurred_ms >= proof.issued_at * 1000 &&
      occurred_ms < proof.expires_at * 1000,
  );
  audit.push({
    id,
    operation: proof.operation,
    completion_sha256: proof.completion_sha256,
    approval_sha256: proof.approval_sha256,
    ...counts,
    occurred_ms,
  });
}
