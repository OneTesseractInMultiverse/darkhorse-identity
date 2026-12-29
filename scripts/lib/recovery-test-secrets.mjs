import assert from "node:assert/strict";
import {
  checkAuditRollback,
  checkUnexpectedTrigger,
  expectBatch,
  preservedRows,
} from "./recovery-test-invalidation-state.mjs";

// Keep the real exchange and operator rotation. Each fixture adds current
// secrets, two predecessors (one expired) and a terminal row. Only verifier
// bytes are generated, without exporting them or keeping usable material.
const client = {
  table: "oauth_client_secrets",
  owner: "client_id",
  registration: "oauth_clients",
  key: "id",
  total: 201,
};
const resource = {
  table: "resource_introspection_secrets",
  owner: "resource_id",
  registration: "resource_introspection",
  key: "resource_id",
  total: 202,
};

function seed({ table, owner, total }) {
  return `INSERT INTO ${table}(id,${owner},verifier,created_ms,expires_ms,retired)
  SELECT gen_random_uuid(),${owner},sha256(uuid_send(gen_random_uuid())),stamp-1000,
    CASE n WHEN 1 THEN stamp-1 WHEN 2 THEN stamp+300000 END,n=3
  FROM secret_owners WHERE n<=3;
INSERT INTO ${table}(id,${owner},verifier,created_ms)
  SELECT gen_random_uuid(),${owner},sha256(uuid_send(gen_random_uuid())),stamp
  FROM secret_owners WHERE n<=${total}-(SELECT count(*) FROM ${table} WHERE NOT retired);`;
}

function coverage({ table, owner, registration, key, total }) {
  return `(SELECT count(*) FILTER (WHERE NOT retired)=${total}
    AND bool_or(retired) AND bool_or(NOT retired AND NOT o.active)
    AND bool_or(NOT retired AND expires_ms IS NULL)
    AND bool_or(NOT retired AND expires_ms < extract(epoch FROM now())*1000)
    AND bool_or(NOT retired AND expires_ms > extract(epoch FROM now())*1000)
    FROM ${table} s JOIN ${registration} o ON o.${key}=s.${owner})`;
}

export async function seedRecoverySecrets(query) {
  await query(`BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='1s';
SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
CREATE TEMP TABLE secret_owners ON COMMIT DROP AS
  SELECT n, gen_random_uuid() AS client_id, gen_random_uuid() AS resource_id,
         a.id AS application_id, a.owner_id, floor(extract(epoch FROM now())*1000)::bigint AS stamp
  FROM generate_series(1,200) n CROSS JOIN
    (SELECT id,owner_id FROM applications WHERE active ORDER BY id LIMIT 1) a;
INSERT INTO oauth_clients(id,application_id,name,active)
  SELECT client_id,application_id,'Recovery client',n>1 FROM secret_owners;
INSERT INTO protected_resources(id,application_id,name,audience)
  SELECT resource_id,application_id,'Recovery resource','urn:darkhorse:resource:'||resource_id::text
  FROM secret_owners;
INSERT INTO resource_introspection(resource_id,application_id,active)
  SELECT resource_id,application_id,n>1 FROM secret_owners;
INSERT INTO resource_registration_audit(actor_id,resource_id,revision,event,occurred_ms)
  SELECT owner_id,resource_id,0,'registered',stamp FROM secret_owners;
INSERT INTO client_resources(application_id,client_id,resource_id)
  SELECT application_id,client_id,resource_id FROM secret_owners;
INSERT INTO resource_scopes(id,application_id,resource_id,name)
  SELECT gen_random_uuid(),application_id,resource_id,'recovery.read' FROM secret_owners WHERE n=2;
INSERT INTO client_scopes(application_id,client_id,resource_id,scope_id)
  SELECT o.application_id,o.client_id,o.resource_id,s.id
  FROM secret_owners o JOIN resource_scopes s USING (resource_id);
${seed(client)}
${seed(resource)}
COMMIT;`);
  // Check the overlap while seeding. The full restore rehearsal can outlast
  // the five-minute overlap, and expiry must never exempt a row from retirement.
  assert.equal(
    await query(`SELECT ${coverage(client)}, ${coverage(resource)}`),
    "t|t",
    "exercise current, overlapping, expired, disabled-owner and retired secrets",
  );
}

// Compare every remaining ID in order in fixed-size groups. Each committed
// batch must remove exactly the first group of the approved kind.
function pending({ table }) {
  return `ARRAY(SELECT json_build_object('count', count(*),
      'digest', sha256(string_agg(uuid_send(id),''::bytea ORDER BY id)))
    FROM (SELECT id,(row_number() OVER (ORDER BY id)-1)/100 AS batch
          FROM public.${table} WHERE NOT retired) rows
    GROUP BY batch ORDER BY batch)`;
}

// These bindings and their original audits must survive the archive and
// all earlier invalidations. Role assignments differ on the stopped source.
const registrations = [
  "applications",
  "client_redirects",
  "client_resources",
  "client_scopes",
  "protected_resources",
  "resource_introspection",
  "resource_scopes",
  "resource_capabilities",
  "scope_capabilities",
  "registration_audit",
  "resource_registration_audit",
  "operator_application_audit",
  "operator_client_audit",
  "operator_client_creation_audit",
  "operator_client_secret_audit",
  "operator_client_secret_rotation_audit",
];

const state = `SELECT json_build_object(
  'client_secrets', ${pending(client)},
  'resource_secrets', ${pending(resource)},
  'revision', (SELECT policy_revision::text FROM public.security_state WHERE singleton),
  'audit', ARRAY(SELECT json_build_object(
    'id',id, 'operation',operation, 'completion_sha256',encode(completion_sha256,'hex'),
    'approval_sha256',encode(approval_sha256,'hex'), 'client_secrets',client_secrets,
    'resource_secrets',resource_secrets, 'occurred_ms',occurred_ms)
    FROM public.recovery_secret_audit ORDER BY id),
  'preserved', ${preservedRows(
    {
      oauth_client_secrets: "retired",
      resource_introspection_secrets: "retired",
      security_state: "policy_revision",
    },
    [
      ...registrations,
      "security_state",
      "security_audit",
      "principals",
      "platform_administrators",
      "capabilities",
      "capability_applications",
      "roles",
      "role_applications",
      "role_capabilities",
      "principal_roles",
      "authorization_policy_audit",
      "token_audit",
      "recovery_invalidation_audit",
      "recovery_personal_key_audit",
    ],
  )})`;

export async function qualifySecrets({
  database,
  query,
  checkSealed,
  clients,
  resources,
}) {
  const read = async (name) => JSON.parse(await query(state, name));
  const source = await read("darkhorse");
  const expected = await read(database);
  assert.deepEqual(source.audit, []);
  assert.deepEqual(expected.audit, []);
  for (const table of ["oauth_clients", ...registrations])
    assert.equal(expected.preserved[table], source.preserved[table], table);
  for (const [field, { table, total }] of [
    ["client_secrets", client],
    ["resource_secrets", resource],
  ]) {
    assert.deepEqual(expected[field], source[field]);
    assert.deepEqual(expected.preserved[table], source.preserved[table]);
    assert.deepEqual(
      expected[field].map((batch) => batch.count),
      [100, 100, total - 200],
    );
  }

  async function checkProgress(field, proof) {
    const current = await read(database);
    if (proof) {
      const { count } = expected[field].shift();
      expectBatch(expected.audit, current.audit, proof, {
        client_secrets: 0,
        resource_secrets: 0,
        [field]: count,
      });
      const advances = field === "client_secrets" ? count : 1;
      expected.revision = String(BigInt(expected.revision) + BigInt(advances));
    }
    assert.deepEqual(current, expected);
    await checkSealed();
  }

  async function begin(command, field, table) {
    async function denyBatch(label) {
      const denied = await command.assertDenied(label);
      assert.match(denied.stderr, /Invalidation batch outcome unconfirmed\./);
    }
    const proof = await command.checkApprovals();
    assert.deepEqual(await read(database), expected);
    await checkUnexpectedTrigger(query, database, table, denyBatch);
    await checkProgress();
    await command.advance("pending");
    await checkProgress(field, proof);
    await checkAuditRollback(
      query,
      database,
      "recovery_secret_audit",
      denyBatch,
    );
    await checkProgress();
  }

  async function finish(command, field, proof) {
    await command.loseFinalReply();
    await checkProgress(field, proof);
    await command.renew();
    // First prove the empty SQL branch, then the finished journal retry.
    await command.advance("complete");
    await checkProgress();
    await command.advance("complete");
    await checkProgress();
  }

  await begin(clients, "client_secrets", client.table);
  const clientRetry = await clients.interruptAndLoseReply();
  await checkProgress("client_secrets", clientRetry);
  await begin(resources, "resource_secrets", resource.table);
  // Both journals now have pending work. Neither can borrow the other proof.
  for (const [action, other] of [
    [clients, resources],
    [resources, clients],
  ]) {
    const denied = await action.assertDenied(
      "wrong pending approval",
      other.paths,
    );
    assert.match(denied.stderr, /Invalidation approval denied\./);
  }
  await checkProgress();
  await finish(clients, "client_secrets", clientRetry);
  const resourceRetry = await resources.interruptAndLoseReply();
  await checkProgress("resource_secrets", resourceRetry);
  await finish(resources, "resource_secrets", resourceRetry);
  assert.deepEqual(await read("darkhorse"), source);
}
