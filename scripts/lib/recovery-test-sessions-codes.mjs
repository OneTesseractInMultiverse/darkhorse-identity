import assert from "node:assert/strict";
import {
  checkAuditRollback,
  checkUnexpectedTrigger,
  expectBatch,
  preservedRows,
} from "./recovery-test-invalidation-state.mjs";

// Top up the stopped source with expired, digest-only rows. Retain the real
// exchange, already revoked logout fixtures and consumed codes. A codes-only
// tail must keep the second batch pending even after every session is revoked.
export const recoverySessionCodeFixture = `BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='1s';
SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
DO $fixture$
DECLARE
  c authorization_codes%ROWTYPE;
  s browser_sessions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT c FROM authorization_codes WHERE consumed ORDER BY digest LIMIT 1;
  SELECT * INTO STRICT s FROM browser_sessions WHERE digest=c.session_digest;
  s.created_ms := 0;
  s.seen_ms := 1;
  s.expires_ms := 120000;
  s.revoked := false;
  FOR n IN 1..(SELECT 200-count(*) FROM browser_sessions WHERE NOT revoked) LOOP
    s.digest := sha256(uuid_send(gen_random_uuid()));
    s.public_id := gen_random_uuid();
    INSERT INTO browser_sessions SELECT s.*;
  END LOOP;
  c.session_digest := s.digest;
  c.authenticated_ms := s.created_ms;
  c.created_ms := 2;
  c.expires_ms := 60002;
  c.consumed := false;
  FOR n IN 1..(SELECT 202-count(*) FROM authorization_codes WHERE NOT consumed) LOOP
    c.digest := sha256(uuid_send(gen_random_uuid()));
    c.request_digest := sha256(uuid_send(gen_random_uuid()));
    INSERT INTO authorization_codes SELECT c.*;
  END LOOP;
END $fixture$;
COMMIT;`;

// Compare the exact remaining rows in digest order, including on failures.
// Only hashes of whole sets cross the fixture boundary.
function pending(offset) {
  const fingerprint = (
    table,
    flag,
  ) => `(SELECT sha256(string_agg(digest,''::bytea ORDER BY digest))
    FROM (SELECT digest FROM public.${table} WHERE NOT ${flag} ORDER BY digest OFFSET ${offset}) r)`;
  return `json_build_array(${fingerprint("browser_sessions", "revoked")}, ${fingerprint("authorization_codes", "consumed")})`;
}

const state = `SELECT json_build_object(
  'sessions', (SELECT count(*) FROM public.browser_sessions WHERE NOT revoked),
  'codes', (SELECT count(*) FROM public.authorization_codes WHERE NOT consumed),
  'pending', ${pending(0)},
  'audit', ARRAY(SELECT json_build_object(
    'id',id, 'operation',operation, 'completion_sha256',encode(completion_sha256,'hex'),
    'approval_sha256',encode(approval_sha256,'hex'), 'sessions',sessions,
    'codes',codes, 'occurred_ms',occurred_ms)
    FROM public.recovery_invalidation_audit ORDER BY id),
  'preserved', ${preservedRows(
    { browser_sessions: "revoked", authorization_codes: "consumed" },
    [
      "token_audit",
      "principals",
      "security_state",
      "recovery_personal_key_audit",
    ],
  )})`;

export async function qualifySessionCodes({
  query,
  database,
  checkApprovals,
  assertDenied,
  checkSealed,
  advance,
  interruptAndLoseReply,
}) {
  const read = async (name) => JSON.parse(await query(state, name));
  const source = await read("darkhorse");
  const restored = await read(database);
  for (const snapshot of [source, restored]) {
    assert.equal(snapshot.sessions, 200);
    assert.equal(snapshot.codes, 202);
    assert.deepEqual(snapshot.audit, []);
  }
  assert.deepEqual(restored.pending, source.pending);

  const remaining = JSON.parse(
    await query(
      `SELECT json_build_array(${pending(100)}, ${pending(200)}, ${pending(300)})`,
      database,
    ),
  );
  const expected = { ...restored, audit: [] };
  async function checkProgress(sessions, codes, proof) {
    const current = await read(database);
    if (proof) {
      const { audit } = expected;
      expectBatch(audit, current.audit, proof, {
        sessions: expected.sessions - sessions,
        codes: expected.codes - codes,
      });
      expected.pending = remaining[audit.length - 1];
    }
    expected.sessions = sessions;
    expected.codes = codes;
    assert.deepEqual(current, expected);
    await checkSealed();
  }

  const approval = await checkApprovals();
  assert.deepEqual(await read(database), restored);
  await checkUnexpectedTrigger(
    query,
    database,
    "browser_sessions",
    assertDenied,
  );
  await checkProgress(200, 202);
  await advance("pending");
  await checkProgress(100, 102, approval);
  await checkAuditRollback(
    query,
    database,
    "recovery_invalidation_audit",
    assertDenied,
  );
  await checkProgress(100, 102);
  const renewed = await interruptAndLoseReply();
  await checkProgress(0, 2, renewed);
  await advance("complete");
  await checkProgress(0, 0, renewed);
  await advance("complete");
  await checkProgress(0, 0);
  assert.deepEqual(await read("darkhorse"), source);
}
