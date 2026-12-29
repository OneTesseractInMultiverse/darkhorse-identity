import { boundaryProcess } from "./boundary-process.mjs";
import { stopped } from "./deployment-operations.mjs";
import { requireRestoreIsolation } from "./deployment-recovery-access.mjs";
import {
  verifyRecoveryAdmission,
  verifyInvalidationApproval,
} from "./deployment-recovery.mjs";
import {
  readInvalidationIdentity,
  readSealedRestoreIdentity,
  requireWriterTarget,
} from "./deployment-restore-identity.mjs";
import { verifyRestoreRecord } from "./deployment-restore-record.mjs";
import { openInvalidationJournal } from "./deployment-invalidation-journal.mjs";
import { invalidationScope } from "./deployment-invalidation-scopes.mjs";

// Never connect to the restored database as postgres. The host observes both
// maintenance commands to completion even when its caller cancels the batch.
async function execute(stack, login, input, signal) {
  const writer = login !== "postgres";
  const result = await boundaryProcess(
    "docker",
    [
      ...stack.args,
      "exec",
      "-T",
      ...(writer ? ["--user", "65534:65534"] : []),
      "-e",
      "PGCONNECT_TIMEOUT=5",
      "-e",
      "PGOPTIONS=-c search_path=pg_catalog,pg_temp -c statement_timeout=15s -c lock_timeout=3s -c transaction_timeout=25s -c idle_in_transaction_session_timeout=5s",
      "postgres",
      "timeout",
      "--kill-after=3s",
      "35s",
      "psql",
      "-X",
      "-w",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      login,
      "-d",
      login,
    ],
    { env: stack.env, input, signal, maxBytes: 24576, timeoutMs: 45000 },
  );
  if (result.code !== 0 || result.interrupted || result.overflow)
    throw new Error("Database operation unconfirmed.");
  return result.stdout;
}

function writerSql({ database, owner, identity }, approval) {
  const opening = approval !== undefined;
  // A wait for locks can outlast the approval. Check the server clock
  // again immediately before committing access. Closure is unconditional.
  const clock = opening
    ? `WITH observed AS MATERIALIZED (
   SELECT EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) AS seconds
 )
 SELECT 1 AS current_approval FROM observed WHERE seconds >= ${approval.issued_at} AND seconds < ${approval.expires_at}
\\gset`
    : "";
  const command = opening
    ? `/* open recovery writer */
 GRANT ${owner} TO ${database} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
 GRANT CONNECT ON DATABASE ${database} TO ${database};
 ALTER ROLE ${database} LOGIN;`
    : `/* seal recovery writer */
 ALTER ROLE ${database} NOLOGIN PASSWORD NULL;
 REVOKE ${owner} FROM ${database};
 REVOKE CONNECT ON DATABASE ${database} FROM ${database};`;
  return `BEGIN;
${requireWriterTarget(database, identity, opening)}
${clock}
${command}
${clock}
COMMIT;
${
  opening
    ? ""
    : `DO $close$ DECLARE backend integer; BEGIN
 FOR backend IN SELECT pid FROM pg_catalog.pg_stat_activity WHERE usesysid='${database}'::pg_catalog.regrole LOOP
   IF NOT pg_catalog.pg_terminate_backend(backend,5000) THEN
      RAISE EXCEPTION 'Connection still active';
   END IF;
 END LOOP;
END $close$;`
}
`;
}

async function sealWriter(stack, target) {
  try {
    await execute(stack, "postgres", writerSql(target));
    const offline = { ...stack, signal: undefined };
    const sealed = await readSealedRestoreIdentity(offline, target.database);
    if (
      sealed.database_oid !== target.identity.database_oid ||
      sealed.system_identifier !== target.identity.system_identifier
    )
      throw new Error();
  } catch {
    throw new Error(
      "Cannot confirm recovery writer seal. Keep service offline and retry with fresh proof.",
    );
  }
}

function hasRemaining(output, counts) {
  const fields = output.split("|");
  const flag = fields.pop();
  if (
    fields.length !== counts ||
    !fields.every((count) => /^(0|[1-9][0-9]?|100)$/.test(count)) ||
    (flag !== "f\n" && flag !== "t\n") ||
    (flag === "t\n" && !fields.includes("100"))
  )
    throw new Error();
  return flag === "t\n";
}

async function runBatch(stack, target, approval, { batchSql, counts }, signal) {
  const input = batchSql(target.database, target.identity, approval);
  const now = Math.floor(Date.now() / 1000);
  if (now < approval.issued_at || now >= approval.expires_at)
    throw new Error("Invalidation approval expired.");
  signal?.throwIfAborted();
  try {
    await execute(stack, "postgres", writerSql(target, approval));
    signal?.throwIfAborted();
    const output = await execute(stack, target.database, input, signal);
    return hasRemaining(output, counts);
  } catch {
    // No psql diagnostics or raw output. A lost COMMIT response is ambiguous.
    throw new Error(
      "Invalidation batch outcome unconfirmed. Retry with the signed approval.",
    );
  } finally {
    await sealWriter(stack, target);
  }
}

async function authorize(scope, stack, files, options) {
  await stopped(stack);
  const admission = await verifyRecoveryAdmission(
    stack,
    { request: files.request, signature: files.signature },
    options,
  );
  const compact = admission.operation.replaceAll("-", "");
  const database = "dh_recovery_" + compact;
  await requireRestoreIsolation(stack, database, options);
  const { writerOpen, ...identity } = await readInvalidationIdentity(
    stack,
    database,
    options,
  );
  const { inventory, completion_sha256 } = await verifyRestoreRecord(stack, {
    ...admission,
    ...identity,
  });
  if (!inventory)
    throw new Error("Invalidation requires a captured inventory.");
  const approval = await verifyInvalidationApproval(
    scope,
    stack,
    files,
    admission,
    completion_sha256,
    options,
  );
  const journal = await openInvalidationJournal(
    stack,
    admission.operation,
    completion_sha256,
    scope,
  );
  if (writerOpen && journal.status !== "pending")
    throw new Error("Unexpected recovery writer without pending journal.");
  const target = { database, owner: "dh_restore_" + compact, identity };
  return {
    target,
    writerOpen,
    journal,
    approval,
    operation: admission.operation,
    completion_sha256,
  };
}

// The per-stack operation lock serializes all admission, inspection and write
// steps. Terminal rows themselves are the restart cursor, even after a lost reply.
async function invalidate(scope, stack, files, options) {
  const signal = options.signal ?? stack.signal;
  const {
    target,
    writerOpen,
    journal,
    approval,
    operation,
    completion_sha256,
  } = await authorize(scope, stack, files, options);
  const report = {
    schema_version: 1,
    operation,
    completion_sha256,
    status: "complete",
    ...(scope === "tokens" ? {} : { action: approval.action }),
  };
  if (writerOpen) await sealWriter(stack, target);
  signal?.throwIfAborted();
  if (journal.status === "complete") return report;
  if (journal.status === "ready") await journal.start(approval.approval_sha256);
  const remaining = await runBatch(
    stack,
    target,
    approval,
    invalidationScope(scope),
    signal,
  );
  signal?.throwIfAborted();
  if (remaining) return { ...report, status: "pending" };
  const current = await openInvalidationJournal(
    stack,
    operation,
    completion_sha256,
    scope,
  );
  if (current.status !== "pending")
    throw new Error("Missing invalidation intent.");
  await current.finish(approval.approval_sha256);
  return report;
}

export function invalidateTokens(stack, files, options = {}) {
  return invalidate("tokens", stack, files, options);
}

export function invalidateSessionsAndCodes(stack, files, options = {}) {
  return invalidate("sessions-codes", stack, files, options);
}

export function invalidatePersonalKeys(stack, files, options = {}) {
  return invalidate("personal-keys", stack, files, options);
}

export function invalidateClientSecrets(stack, files, options = {}) {
  return invalidate("client-secrets", stack, files, options);
}

export function invalidateResourceIntrospectionSecrets(
  stack,
  files,
  options = {},
) {
  return invalidate("resource-introspection-secrets", stack, files, options);
}
