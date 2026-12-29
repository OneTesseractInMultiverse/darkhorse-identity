import assert from "node:assert/strict";
import { createHash, sign } from "node:crypto";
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

// Fingerprint complete multisets so assertions never print credential data.
// Only the two terminal flags approved for this command may change.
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
    return `'${table}', (SELECT sha256(convert_to(jsonb_agg(v ORDER BY v)::text,'UTF8'))
    FROM (SELECT to_jsonb(t)${omit} AS v FROM public.${table} t) rows)`;
  });
  return `json_build_object(${fingerprints.join(",\n    ")})`;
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

function loseReply(command, args, options) {
  // This caller passes no output back and dies after the real command exits
  // successfully. The next process must derive progress from committed rows.
  return run(
    "sh",
    ["-ec", '"$@" >/dev/null; kill -TERM $$', "caller", command, ...args],
    options,
  );
}

function invalidationCommand(fixture, inspectTarget, name) {
  const target = `stack-recovery-invalidate-${name}`;
  const action = `darkhorse.recovery.invalidate-${name}.v1`;
  const paths = {
    RECOVERY_INVALIDATION_APPROVAL: join(fixture.directory, `${name}.json`),
    RECOVERY_INVALIDATION_SIGNATURE: join(fixture.directory, `${name}.sig`),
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
    return {
      ...value,
      approval_sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  async function assertDenied(label, overrides) {
    const result = await inspectTarget(target, { ...paths, ...overrides });
    assert.ok(Number.isInteger(result.code) && result.code > 0, label);
    assert.equal(result.stdout, "", label);
    return result;
  }
  return {
    action,
    paths,
    approve,
    assertDenied,
    invalidate: (execute) => inspectTarget(target, paths, execute),
  };
}

export function prepareRecoveryInvalidation(
  stack,
  fixture,
  request,
  {
    inventory,
    checkReceipt,
    inspectTarget,
    qualifyTokens,
    qualifySessionCodes,
  },
) {
  const tokens = invalidationCommand(fixture, inspectTarget, "tokens");
  const sessions = invalidationCommand(
    fixture,
    inspectTarget,
    "sessions-codes",
  );
  async function qualify(database, query, logoutBefore) {
    const { deployment, issuer, operation, archive_sha256 } = request;
    assert.match(stack.settings.name, /^verify-[0-9a-f]{12}$/);
    requireQuarantine(database);
    assert.equal(database, `dh_recovery_${operation.replaceAll("-", "")}`);
    const report = await inventory();
    assert.equal(report.code, 0);
    const { completion_sha256 } = JSON.parse(report.stdout);
    const issued_at = Math.floor(Date.now() / 1000);
    const binding = {
      deployment,
      issuer,
      operation,
      archive_sha256,
      completion_sha256,
      issued_at,
      expires_at: issued_at + 3600,
    };

    async function checkSealed() {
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

    for (const [command, other, rehearse] of [
      [tokens, sessions, qualifyTokens],
      [sessions, tokens, qualifySessionCodes],
    ]) {
      const { action, paths, approve, assertDenied, invalidate } = command;
      const approval = { action, ...binding };
      async function checkApprovals() {
        await approve({ ...approval, action: other.action });
        await assertDenied(`${other.action} cannot approve ${action}`);
        await approve(approval);
        await assertDenied("admission alone cannot authorize invalidation", {
          RECOVERY_INVALIDATION_APPROVAL: undefined,
        });
        await assertDenied("the original request must still verify", {
          RECOVERY_SIGNATURE: paths.RECOVERY_INVALIDATION_SIGNATURE,
        });
        await approve(approval, fixture.other);
        await assertDenied(
          "the independent approval needs the enrolled signer",
        );
        await approve({ ...approval, completion_sha256: archive_sha256 });
        await assertDenied("signed approval for a different completion record");
        return approve(approval);
      }

      async function advance(status) {
        if (status === "pending")
          await assertQuarantineConnectionsDenied(compose, stack, database);
        const result = await invalidate();
        assert.equal(result.code, 0, `authorized ${action} must succeed`);
        assert.equal(
          result.stdout,
          JSON.stringify({
            schema_version: 1,
            operation,
            completion_sha256,
            status,
            ...(command === sessions ? { action } : {}),
          }) + "\n",
        );
      }

      async function interruptAndLoseReply() {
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
        if (command === sessions)
          await tokens.assertDenied(
            "the completed token action cannot adopt an interrupted session writer",
          );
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
        const renewed = await approve({
          ...approval,
          expires_at: approval.expires_at + 60,
        });
        const lost = await invalidate(loseReply);
        assert.equal(lost.code, null);
        assert.equal(lost.stdout, "");
        return renewed;
      }

      await rehearse({
        database,
        query,
        checkApprovals,
        checkSealed,
        assertDenied,
        advance,
        interruptAndLoseReply,
      });
      await assertQuarantineConnectionsDenied(compose, stack, database);
      await checkQuarantinedStarts(stack);
    }
    assertLogoutRestore(
      logoutBefore,
      await readLogoutSnapshot(compose, stack, "darkhorse"),
    );
  }
  async function assertDenied(label) {
    for (const command of [tokens, sessions]) {
      const denied = await command.assertDenied(label);
      assert.match(
        denied.stderr,
        /Restore completion record does not match the verified identity\./,
      );
    }
  }
  return { qualify, assertDenied };
}
