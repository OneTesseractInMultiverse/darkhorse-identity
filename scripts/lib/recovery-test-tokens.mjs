import assert from "node:assert/strict";
import {
  checkUnexpectedTrigger,
  preservedRows,
} from "./recovery-test-invalidation-state.mjs";

// Retain the real exchange and extend this stopped disposable source with
// expired digest-only grants. Exercise two full batches, an uneven tail,
// a legacy access token and a pair with existing revocation events.
export const recoveryTokenFixture = `BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='1s';
SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
DO $fixture$
DECLARE
  c authorization_codes%ROWTYPE;
  f refresh_families%ROWTYPE;
  r refresh_tokens%ROWTYPE;
  t access_tokens%ROWTYPE;
BEGIN
  SELECT * INTO STRICT f FROM refresh_families WHERE NOT revoked;
  SELECT * INTO STRICT c FROM authorization_codes WHERE digest=f.code_digest AND consumed;
  SELECT * INTO STRICT r FROM refresh_tokens WHERE code_digest=c.digest AND generation=0 AND NOT consumed;
  SELECT * INTO STRICT t FROM access_tokens WHERE code_digest=c.digest AND refresh_generation=0 AND NOT revoked;
  f.expires_ms := f.created_ms + 1;
  r.expires_ms := f.expires_ms;
  t.expires_ms := f.expires_ms;
  FOR n IN 1..202 LOOP
    c.digest := sha256(uuid_send(gen_random_uuid()));
    c.request_digest := sha256(uuid_send(gen_random_uuid()));
    INSERT INTO authorization_codes SELECT c.*;
    IF n < 202 THEN
      f.code_digest := c.digest;
      f.id := gen_random_uuid();
      INSERT INTO refresh_families SELECT f.*;
      r.code_digest := c.digest;
      r.digest := sha256(uuid_send(gen_random_uuid()));
      INSERT INTO refresh_tokens SELECT r.*;
    ELSE
      t.refresh_generation := NULL;
    END IF;
    t.code_digest := c.digest;
    t.digest := sha256(uuid_send(gen_random_uuid()));
    t.credential_id := gen_random_uuid();
    INSERT INTO access_tokens SELECT t.*;
    IF n=1 THEN
      UPDATE access_tokens SET revoked=true WHERE digest=t.digest;
      UPDATE refresh_families SET revoked=true WHERE code_digest=c.digest;
      -- Reserve 100 unused IDs immediately before the two existing events.
      -- The rollback probe below can then fail on insert 101.
      PERFORM setval('public.token_audit_id_seq',(SELECT max(id)+100 FROM public.token_audit));
      INSERT INTO token_audit(principal_id,client_id,event,occurred_ms,refresh_family_id,refresh_generation)
      VALUES(c.principal_id,c.client_id,'access_revoked',t.created_ms,NULL,NULL),
            (c.principal_id,c.client_id,'refresh_revoked',t.created_ms,f.id,0);
    END IF;
  END LOOP;
END $fixture$;
COMMIT;`;

const tokenState = `WITH expected AS (
  SELECT c.principal_id,c.client_id,'access_revoked' AS event,NULL::uuid AS family,NULL::smallint AS generation
  FROM public.access_tokens t JOIN public.authorization_codes c ON t.code_digest=c.digest WHERE t.revoked
  UNION ALL
  SELECT c.principal_id,c.client_id,'refresh_revoked',f.id,0
  FROM public.refresh_families f JOIN public.authorization_codes c ON f.code_digest=c.digest WHERE f.revoked
), actual AS (
  SELECT principal_id,client_id,event,refresh_family_id,refresh_generation FROM public.token_audit
  WHERE event IN ('access_revoked','refresh_revoked')
)
SELECT json_build_object(
  'access', (SELECT count(*) FROM public.access_tokens WHERE NOT revoked),
  'families', (SELECT count(*) FROM public.refresh_families WHERE NOT revoked),
  'audit', (SELECT count(*) FROM public.token_audit),
  'matches', NOT EXISTS ((TABLE expected EXCEPT ALL TABLE actual) UNION ALL (TABLE actual EXCEPT ALL TABLE expected)),
  'history', (SELECT sha256(convert_to(jsonb_agg(a ORDER BY id)::text,'UTF8'))
    FROM public.token_audit a WHERE event NOT IN ('access_revoked','refresh_revoked')),
  'preserved', ${preservedRows(
    { access_tokens: "revoked", refresh_families: "revoked" },
    ["recovery_invalidation_audit", "recovery_personal_key_audit"],
  )})`;

async function checkWriteFailures(query, database, deny) {
  const target = (sql) => query(sql, database);
  await checkUnexpectedTrigger(query, database, "access_tokens", deny);

  // Rewind into the gap before the two pre-existing revocations. nextval
  // survives rollback, so we can prove 100 successful inserts preceded
  // the duplicate key failure, with no progress in either table.
  await target(
    `SELECT setval('public.token_audit_id_seq',(SELECT max(id)-101 FROM public.token_audit),false)`,
  );
  try {
    await deny("audit insertion failure must roll back the batch");
    assert.equal(
      await target(`SELECT is_called AND last_value=(SELECT max(id)-1 FROM public.token_audit)
        FROM public.token_audit_id_seq`),
      "t",
      "the conflicting audit row was reached on insert 101",
    );
  } finally {
    await target(
      `SELECT setval('public.token_audit_id_seq',(SELECT max(id) FROM public.token_audit),true)`,
    );
  }
}

export async function qualifyTokens({
  query,
  database,
  checkApprovals,
  assertDenied,
  checkSealed,
  advance,
  interruptAndLoseReply,
}) {
  const read = async (name) => JSON.parse(await query(tokenState, name));
  const source = await read("darkhorse");
  assert.equal(source.access, 202);
  assert.equal(source.families, 201);
  assert.equal(source.matches, true);
  assert.deepEqual(await read(database), source);

  async function checkProgress(access, families) {
    assert.deepEqual(await read(database), {
      ...source,
      access,
      families,
      audit:
        source.audit + (source.access - access) + (source.families - families),
    });
    await checkSealed();
  }

  await checkApprovals();
  await checkProgress(202, 201);
  await checkWriteFailures(query, database, async (label) => {
    await assertDenied(label);
    await checkProgress(202, 201);
  });
  await advance("pending");
  await checkProgress(102, 101);
  await interruptAndLoseReply();
  await checkProgress(2, 1);
  for (let attempt = 0; attempt < 2; ++attempt) {
    await advance("complete");
    await checkProgress(0, 0);
  }
  assert.deepEqual(await read("darkhorse"), source);
}
