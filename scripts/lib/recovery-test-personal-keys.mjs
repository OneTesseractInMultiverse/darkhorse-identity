import assert from "node:assert/strict";
import {
  checkAuditRollback,
  checkUnexpectedTrigger,
  expectBatch,
  preservedRows,
} from "./recovery-test-invalidation-state.mjs";

// Stopped disposable source only. Use the real exchange's owner, session and
// application. Generate verifiers without retaining any usable key material.
export const recoveryPersonalKeyFixture = `BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='1s';
SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
DO $fixture$
DECLARE
  actor record;
  resource uuid := gen_random_uuid();
  capability uuid := gen_random_uuid();
  stamp bigint := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
BEGIN
  SELECT r.session_id, r.principal_id, s.credential_id, s.credential_epoch, c.application_id
    INTO STRICT actor FROM relying_party_sessions r
    JOIN browser_sessions s ON s.public_id=r.session_id
    JOIN oauth_clients c ON c.id=r.client_id
    JOIN token_audit a ON a.relying_party_session_id=r.sid AND a.event='code_redeemed'
    ORDER BY r.sid LIMIT 1;
  INSERT INTO protected_resources(id,application_id,name,audience)
    VALUES(resource,actor.application_id,'Recovery resource','urn:darkhorse:resource:'||resource::text);
  INSERT INTO capabilities(id,permission_key,meaning) VALUES(capability,'recovery.fixture','Recovery fixture');
  INSERT INTO capability_applications VALUES(actor.application_id,capability);
  INSERT INTO resource_capabilities VALUES(actor.application_id,resource,capability);
  INSERT INTO credentials(id,principal_id,kind,revoked)
    SELECT gen_random_uuid(),actor.principal_id,'personal_key',n=1 FROM generate_series(1,202) n;
  INSERT INTO personal_keys(credential_id,principal_id,application_id,name,principal_epoch,
                            policy_revision,created_ms,expires_ms)
    SELECT id,principal_id,actor.application_id,'Recovery fixture',actor.credential_epoch,
           policy_revision,stamp-86400001,
           CASE row_number() OVER (ORDER BY revoked,id)
             WHEN 1 THEN stamp-1 WHEN 2 THEN NULL ELSE stamp+86400000 END
    FROM credentials CROSS JOIN security_state WHERE kind='personal_key';
  INSERT INTO personal_key_verifiers(credential_id,verifier)
    SELECT credential_id,sha256(uuid_send(gen_random_uuid())) FROM personal_keys;
  INSERT INTO personal_key_grants
    SELECT credential_id,application_id,resource,ARRAY[capability] FROM personal_keys;
  INSERT INTO personal_key_audit(credential_id,principal_id,actor_session_id,event,occurred_ms)
    SELECT credential_id,principal_id,actor.session_id,'issued',created_ms FROM personal_keys;
  INSERT INTO personal_key_audit(credential_id,principal_id,actor_session_id,event,occurred_ms)
    SELECT id,principal_id,actor.session_id,'revoked',stamp FROM credentials WHERE kind='personal_key' AND revoked;

  -- A malformed issuer would cause the normal credential trigger to cancel
  -- an invitation. Recovery must refuse that side effect. Keep an ordinary
  -- password-issued invitation pending throughout the rehearsal as well.
  INSERT INTO invitations(id,email,issuer_id,issuer_credential_id,issuer_epoch,digest,seed,created_ms,expires_ms,next_ms)
    SELECT gen_random_uuid(),'restore-'||kind||'@example.invalid',principal_id,id,actor.credential_epoch,
      sha256(uuid_send(gen_random_uuid())),sha256(uuid_send(gen_random_uuid())),stamp,stamp+86400000,stamp
    FROM credentials WHERE id=actor.credential_id OR id=(
      SELECT id FROM credentials WHERE kind='personal_key' AND NOT revoked ORDER BY id LIMIT 1);
  INSERT INTO invitation_audit(invitation_id,actor_id,event,occurred_ms)
    SELECT id,issuer_id,'invited',created_ms FROM invitations
    WHERE email_key IN ('restore-password@example.invalid','restore-personal_key@example.invalid');
END $fixture$;
COMMIT;`;

const auditTable = "recovery_personal_key_audit";
const state = `SELECT json_build_object(
  'live', (SELECT count(*) FROM public.credentials WHERE kind='personal_key' AND NOT revoked),
  'revision', (SELECT policy_revision::text FROM public.security_state WHERE singleton),
  'audit', ARRAY(SELECT json_build_object(
    'id',id, 'operation',operation, 'completion_sha256',encode(completion_sha256,'hex'),
    'approval_sha256',encode(approval_sha256,'hex'), 'personal_keys',personal_keys, 'occurred_ms',occurred_ms)
    FROM public.recovery_personal_key_audit ORDER BY id),
  'preserved', ${preservedRows(
    { credentials: "revoked", security_state: "policy_revision" },
    [
      "token_audit",
      "recovery_invalidation_audit",
      "principals",
      "platform_administrators",
      "security_state",
      "security_audit",
      "authorization_policy_audit",
    ],
  )})`;

async function checkInvitationGuard(
  query,
  database,
  assertDenied,
  checkProgress,
) {
  const denied = await assertDenied(
    "refuse an open invitation issued by a personal key",
  );
  assert.match(denied.stderr, /Invalidation batch outcome unconfirmed\./);
  await checkProgress();
  // Close only the deliberate bad binding in this disposable quarantine,
  // retaining its history and every trigger. The source remains untouched.
  assert.equal(
    await query(
      `UPDATE public.invitations SET closed=true,seed=NULL,delivery_state='cancelled'
       WHERE email_key='restore-personal_key@example.invalid' AND NOT closed`,
      database,
    ),
    "UPDATE 1",
  );
}

export async function qualifyPersonalKeys({
  query,
  database,
  checkApprovals,
  assertDenied,
  checkSealed,
  advance,
  interruptAndLoseReply,
  loseFinalReply,
  renew,
}) {
  const read = async (name) => JSON.parse(await query(state, name));
  const source = await read("darkhorse");
  const restored = await read(database);
  assert.equal(
    await query(
      `SELECT count(*) FILTER (WHERE revoked),
      count(*) FILTER (WHERE NOT revoked AND expires_ms IS NULL),
      count(*) FILTER (WHERE NOT revoked AND expires_ms < extract(epoch FROM now())*1000)
      FROM public.personal_keys k JOIN public.credentials c ON c.id=k.credential_id`,
      database,
    ),
    "1|1|1",
    "exercise an already revoked key, a nonexpiring key and an expired unrevoked key",
  );
  for (const snapshot of [source, restored]) {
    assert.equal(snapshot.live, 201);
    assert.deepEqual(snapshot.audit, []);
  }
  const expected = { ...restored, audit: [] };
  async function checkProgress(live = expected.live, proof) {
    const current = await read(database);
    if (proof) {
      expectBatch(expected.audit, current.audit, proof, {
        personal_keys: expected.live - live,
      });
      expected.live = live;
      expected.revision = String(BigInt(expected.revision) + 1n);
    }
    assert.deepEqual(current, expected);
    await checkSealed(restored.live - live);
  }

  const approval = await checkApprovals();
  await checkProgress();
  await checkInvitationGuard(query, database, assertDenied, checkProgress);
  expected.preserved.invitations = (await read(database)).preserved.invitations;
  await checkUnexpectedTrigger(query, database, "credentials", assertDenied);
  await checkProgress();
  await advance("pending");
  await checkProgress(101, approval);
  await checkAuditRollback(query, database, auditTable, assertDenied);
  await checkProgress();
  const renewed = await interruptAndLoseReply();
  await checkProgress(1, renewed);
  await loseFinalReply();
  await checkProgress(0, renewed);
  await renew();
  await advance("complete");
  await checkProgress();
  await advance("complete");
  await checkProgress();
  assert.deepEqual(await read("darkhorse"), source);
}
