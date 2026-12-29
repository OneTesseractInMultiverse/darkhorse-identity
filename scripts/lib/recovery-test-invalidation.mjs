import assert from "node:assert/strict";
import { createHash, sign } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./command.mjs";
import { compose } from "./deployment-operations.mjs";
import { readLogoutSnapshot } from "./logout-restore-fixture.mjs";
import { assertLogoutRestore } from "./logout-restore-snapshot.mjs";
import { qualifyPersonalKeys } from "./recovery-test-personal-keys.mjs";
import { qualifySecrets } from "./recovery-test-secrets.mjs";
import { qualifySessionCodes } from "./recovery-test-sessions-codes.mjs";
import { qualifyTokens } from "./recovery-test-tokens.mjs";
import { checkQuarantinedStarts } from "./recovery-test-serving.mjs";
import {
  assertQuarantineConnectionsDenied,
  requireQuarantine,
} from "./restore-quarantine-fixture.mjs";

function loseReply(command, args, options) {
  // This caller passes no output back and dies after the real command exits
  // successfully. The next process must derive progress from committed rows.
  return run(
    "sh",
    ["-ec", '"$@" >/dev/null; kill -TERM $$', "caller", command, ...args],
    options,
  );
}

// On the disposable stack, forward every real Docker invocation. Discard
// only the restricted writer's final reply, before the host can finish its
// journal. The next process has to execute the empty-batch SQL branch.
async function loseDatabaseReply(directory, database, invalidate) {
  requireQuarantine(database);
  await using bin = await mkdtempDisposable(join(directory, "lost-reply-"));
  await writeFile(
    join(bin.path, "docker"),
    `#!/bin/sh
set -eu
export PATH="\${PATH#*:}"
case " $* " in
  *" -U ${database} -d ${database} "*) exec docker "$@" >/dev/null ;;
  *) exec docker "$@" ;;
esac
`,
    { mode: 0o700, flag: "wx" },
  );
  const lost = await invalidate((command, args, options) =>
    run(command, args, {
      ...options,
      env: { ...options.env, PATH: bin.path + ":" + options.env.PATH },
    }),
  );
  assert.ok(Number.isInteger(lost.code) && lost.code > 0);
  assert.equal(lost.stdout, "");
  assert.match(lost.stderr, /Invalidation batch outcome unconfirmed\./);
}

function invalidationCommand(fixture, inspectTarget, name, rehearse) {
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
    name,
    rehearse,
    approve,
    assertDenied,
    invalidate: (execute) => inspectTarget(target, paths, execute),
  };
}

async function checkApprovals(command, commands, approval, wrongSigner) {
  const { action, approve, assertDenied, paths } = command;
  async function rejectApproval(label) {
    const result = await assertDenied(label);
    assert.match(result.stderr, /Invalidation approval denied\./);
  }
  for (const other of commands) {
    if (other === command) continue;
    await approve({ ...approval, action: other.action });
    await rejectApproval(`${other.action} cannot approve ${action}`);
  }
  await approve(approval);
  await assertDenied("admission alone cannot authorize invalidation", {
    RECOVERY_INVALIDATION_APPROVAL: undefined,
  });
  await assertDenied("the original request must still verify", {
    RECOVERY_SIGNATURE: paths.RECOVERY_INVALIDATION_SIGNATURE,
  });
  await approve(approval, wrongSigner);
  await rejectApproval("the independent approval needs the enrolled signer");
  await approve({ ...approval, completion_sha256: approval.archive_sha256 });
  await rejectApproval("signed approval for a different completion record");
  return approve(approval);
}

async function interruptWriter(
  { stack, database, query, inventory },
  operation,
) {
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
}

function actionChecks(command, commands, context) {
  const { binding, wrongSigner, stack, database, query } = context;
  const { operation, completion_sha256 } = binding;
  const { action, approve, assertDenied, invalidate } = command;
  const approval = { action, ...binding };
  let expiry = approval.expires_at;
  function renew() {
    expiry += 60;
    return approve({ ...approval, expires_at: expiry });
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
        ...(command.name === "tokens" ? {} : { action }),
      }) + "\n",
    );
  }

  async function interruptAndLoseReply() {
    await interruptWriter(context, operation);
    for (const other of commands) {
      if (other === command) continue;
      await other.approve({ action: other.action, ...binding });
      await other.assertDenied(
        `${other.action} has no pending journal for the interrupted ${action} writer`,
      );
    }
    await approve(approval, wrongSigner);
    await assertDenied(
      "an interrupted grant cannot bypass independent approval",
    );
    assert.equal(
      await query(
        `SELECT rolcanlogin FROM pg_roles WHERE rolname='${database}'`,
      ),
      "t",
    );
    const renewed = await renew();
    const lost = await invalidate(loseReply);
    assert.equal(lost.code, null);
    assert.equal(lost.stdout, "");
    return renewed;
  }
  return {
    checkApprovals: () =>
      checkApprovals(command, commands, approval, wrongSigner),
    paths: command.paths,
    assertDenied,
    advance,
    interruptAndLoseReply,
    loseFinalReply: () =>
      loseDatabaseReply(context.directory, database, invalidate),
    renew,
  };
}

// Derive the only permitted differences independently from the stopped
// source. Canonical UUID text and PostgreSQL UUIDs have the same order.
function expectedLogout(source, revokedKeys) {
  if (!revokedKeys) return source;
  const ids = source.credentials
    .filter((row) => row.kind === "personal_key" && row.revoked === "false")
    .map((row) => row.id)
    .sort();
  const changed = new Set(ids.slice(0, revokedKeys));
  assert.equal(changed.size, revokedKeys);
  return {
    ...source,
    credentials: source.credentials.map((row) =>
      changed.has(row.id) ? { ...row, revoked: "true" } : row,
    ),
  };
}

export function prepareRecoveryInvalidation(
  stack,
  fixture,
  request,
  { inventory, checkReceipt, inspectTarget },
) {
  const initial = [
    invalidationCommand(fixture, inspectTarget, "tokens", qualifyTokens),
    invalidationCommand(
      fixture,
      inspectTarget,
      "sessions-codes",
      qualifySessionCodes,
    ),
    invalidationCommand(
      fixture,
      inspectTarget,
      "personal-keys",
      qualifyPersonalKeys,
    ),
  ];
  const clients = invalidationCommand(fixture, inspectTarget, "client-secrets");
  const resources = invalidationCommand(
    fixture,
    inspectTarget,
    "resource-introspection-secrets",
  );
  const commands = [...initial, clients, resources];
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

    async function checkSealed(revokedKeys = 0) {
      assertLogoutRestore(
        expectedLogout(logoutBefore, revokedKeys),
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

    const checks = (command) =>
      actionChecks(command, commands, {
        binding,
        wrongSigner: fixture.other,
        directory: fixture.directory,
        stack,
        database,
        query,
        inventory,
      });
    for (const command of initial) {
      await command.rehearse({
        database,
        query,
        checkSealed,
        ...checks(command),
      });
      await assertQuarantineConnectionsDenied(compose, stack, database);
      await checkQuarantinedStarts(stack);
    }
    const revoked = logoutBefore.credentials.filter(
      (row) => row.kind === "personal_key" && row.revoked === "false",
    ).length;
    await qualifySecrets({
      database,
      query,
      checkSealed: () => checkSealed(revoked),
      clients: checks(clients),
      resources: checks(resources),
    });
    await assertQuarantineConnectionsDenied(compose, stack, database);
    await checkQuarantinedStarts(stack);
    assertLogoutRestore(
      logoutBefore,
      await readLogoutSnapshot(compose, stack, "darkhorse"),
    );
  }
  async function assertDenied(label) {
    for (const command of commands) {
      const denied = await command.assertDenied(label);
      assert.match(
        denied.stderr,
        /Restore completion record does not match the verified identity\./,
      );
    }
  }
  return { qualify, assertDenied };
}
