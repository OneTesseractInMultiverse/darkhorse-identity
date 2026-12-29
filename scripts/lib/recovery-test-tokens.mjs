import assert from "node:assert/strict";
import { sign } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./command.mjs";
import { compose } from "./deployment-operations.mjs";
import { readLogoutSnapshot } from "./logout-restore-fixture.mjs";
import { assertLogoutRestore } from "./logout-restore-snapshot.mjs";
import { checkQuarantinedStarts } from "./recovery-test-serving.mjs";
import {
  assertQuarantineConnectionsDenied,
  requireQuarantine,
} from "./restore-quarantine-fixture.mjs";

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

// Compare the full multiset, including event context and multiplicity.
// Fingerprints keep credential material out of the fixture's output.
const unchanged = [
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
  "oauth_clients",
  "oauth_client_secrets",
  "resource_introspection_secrets",
  "signing_keys",
].map((table) => {
  const omit = ["access_tokens", "refresh_families"].includes(table)
    ? " - 'revoked'"
    : "";
  return `(SELECT sha256(convert_to(jsonb_agg(v ORDER BY v)::text,'UTF8'))
    FROM (SELECT to_jsonb(t)${omit} AS v FROM public.${table} t) rows)`;
});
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
  'preserved', json_build_array(${unchanged.join(",\n    ")}))`;

function loseReply(command, args, options) {
  // This caller passes no output back and dies after the real command exits
  // successfully. The next process must derive progress from committed rows.
  return run(
    "sh",
    ["-ec", '"$@" >/dev/null; kill -TERM $$', "caller", command, ...args],
    options,
  );
}

async function checkWriteFailures(query, database, deny) {
  const target = (sql) => query(sql, database);
  await target(`BEGIN;
    CREATE TRIGGER unexpected BEFORE UPDATE ON public.access_tokens
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
    ALTER TABLE public.access_tokens DISABLE TRIGGER unexpected;
    COMMIT;`);
  try {
    await deny("even a disabled extra trigger must block invalidation");
  } finally {
    await target("DROP TRIGGER unexpected ON public.access_tokens");
  }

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

export function prepareRecoveryInvalidation(
  stack,
  fixture,
  request,
  { inventory, checkReceipt, invalidate },
) {
  const paths = {
    RECOVERY_INVALIDATION_APPROVAL: join(
      fixture.directory,
      "invalidation.json",
    ),
    RECOVERY_INVALIDATION_SIGNATURE: join(
      fixture.directory,
      "invalidation.sig",
    ),
  };
  async function approve(value, key = fixture.privateKey) {
    const bytes = Buffer.from(JSON.stringify(value) + "\n");
    await writeFile(paths.RECOVERY_INVALIDATION_APPROVAL, bytes, {
      mode: 0o600,
    });
    await writeFile(
      paths.RECOVERY_INVALIDATION_SIGNATURE,
      sign(null, bytes, key),
      { mode: 0o600 },
    );
  }
  async function assertDenied(label, overrides) {
    const result = await invalidate({ ...paths, ...overrides });
    assert.ok(Number.isInteger(result.code) && result.code > 0, label);
    assert.equal(result.stdout, "", label);
  }
  async function qualify(database, query, logoutBefore) {
    const { deployment, issuer, operation, archive_sha256 } = request;
    assert.match(stack.settings.name, /^verify-[0-9a-f]{12}$/);
    requireQuarantine(database);
    assert.equal(database, `dh_recovery_${operation.replaceAll("-", "")}`);
    const report = await inventory();
    assert.equal(report.code, 0);
    const { completion_sha256 } = JSON.parse(report.stdout);
    const issued_at = Math.floor(Date.now() / 1000);
    const approval = {
      action: "darkhorse.recovery.invalidate-tokens.v1",
      deployment,
      issuer,
      operation,
      archive_sha256,
      completion_sha256,
      issued_at,
      expires_at: issued_at + 3600,
    };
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
          source.audit +
          (source.access - access) +
          (source.families - families),
      });
      assertLogoutRestore(
        logoutBefore,
        await readLogoutSnapshot(compose, stack, database),
      );
      await checkReceipt();
      const resealed = await inventory();
      assert.equal(
        resealed.code,
        0,
        "the restricted login must be closed again",
      );
      assert.equal(
        resealed.stdout,
        report.stdout,
        "completion record and inventory are unchanged",
      );
    }

    await approve(approval);
    await assertDenied("admission alone cannot authorize invalidation", {
      RECOVERY_INVALIDATION_APPROVAL: undefined,
    });
    await assertDenied("the original request must still verify", {
      RECOVERY_SIGNATURE: paths.RECOVERY_INVALIDATION_SIGNATURE,
    });
    await approve(approval, fixture.other);
    await assertDenied("the independent approval needs the enrolled signer");
    await approve({ ...approval, completion_sha256: archive_sha256 });
    await assertDenied("signed approval for a different completion record");
    await approve(approval);
    await checkProgress(202, 201);
    await checkWriteFailures(query, database, async (label) => {
      await assertDenied(label);
      await checkProgress(202, 201);
    });
    await assertQuarantineConnectionsDenied(compose, stack, database);

    async function advance(status) {
      const result = await invalidate(paths);
      assert.equal(result.code, 0, "authorized invalidation must succeed");
      assert.equal(
        result.stdout,
        JSON.stringify({
          schema_version: 1,
          operation,
          completion_sha256,
          status,
        }) + "\n",
      );
    }
    await advance("pending");
    await checkProgress(102, 101);
    // Recreate the exact grants left by a host crash after opening the
    // dedicated writer. Only the disposable fixture has this authority.
    const owner = "dh_restore_" + operation.replaceAll("-", "");
    await query(`BEGIN;
      GRANT ${owner} TO ${database} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
      GRANT CONNECT ON DATABASE ${database} TO ${database};
      ALTER ROLE ${database} LOGIN;
      COMMIT;`);
    const interrupted = await inventory();
    assert.notEqual(interrupted.code, 0);
    assert.equal(interrupted.stdout, "");
    await checkQuarantinedStarts(stack);
    await approve(approval, fixture.other);
    await assertDenied(
      "an interrupted grant cannot bypass independent approval",
    );
    assert.equal(
      await query(
        `SELECT rolcanlogin FROM pg_roles WHERE rolname='${database}'`,
      ),
      "t",
    );
    await approve({ ...approval, expires_at: approval.expires_at + 60 });
    const lost = await invalidate(paths, loseReply);
    assert.equal(lost.code, null);
    assert.equal(lost.stdout, "");
    await checkProgress(2, 1);
    for (let attempt = 0; attempt < 2; ++attempt) {
      await advance("complete");
      await checkProgress(0, 0);
    }
    assert.deepEqual(await read("darkhorse"), source);
    await assertQuarantineConnectionsDenied(compose, stack, database);
    await checkQuarantinedStarts(stack);
  }
  return { qualify, assertDenied };
}
