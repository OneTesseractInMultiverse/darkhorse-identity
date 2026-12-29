import { invalidationScopes } from "./deployment-invalidation-scopes.mjs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { compose, stopped } from "./deployment-operations.mjs";
import {
  verifyRecoveryAdmission,
  reviewRoleEvidence,
} from "./deployment-recovery.mjs";
import {
  roleReviewScope,
  readQuarantinedRoleSnapshot,
} from "./deployment-role-snapshot.mjs";
import { createInvalidationJournal } from "./deployment-invalidation-journal.mjs";
import { readQuarantinedInventory } from "./deployment-recovery-inventory.mjs";
import { requireRestoreIsolation } from "./deployment-recovery-access.mjs";

import {
  readReservedRestoreIdentity,
  readSealedRestoreIdentity,
} from "./deployment-restore-identity.mjs";
import {
  publishRestoreRecord,
  restoreCompletionDigest,
  requireNoRestoreRecord,
  verifyRestoreRecord,
} from "./deployment-restore-record.mjs";

const readFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maximumArchiveSize = 8n * 1024n ** 3n;

// Retain only an anonymous, read-only snapshot for the import. Its writer is
// closed before verification; even a killed process leaves no named dump bytes.
async function withArchiveSnapshot(directory, archive, signal, consume) {
  if (typeof archive !== "string" || !archive.length)
    throw new Error("Supply a recovery archive file path.");
  await using source = await open(archive, readFlags);
  const before = await source.stat({ bigint: true });
  if (!before.isFile() || !before.size || before.size > maximumArchiveSize)
    throw new Error(
      "Supply an ordinary, nonempty recovery archive of at most 8 GiB.",
    );
  const { bavail, bsize } = await statfs(directory, { bigint: true });
  if (before.size * 2n > bavail * bsize)
    throw new Error(
      "Archive staging requires twice its size in available space.",
    );

  const path = join(directory, ".restore-" + randomUUID());
  await using writer = await open(path, "wx", 0o600);
  let named = true;
  try {
    await using reader = await open(path, readFlags);
    await unlink(path);
    named = false;

    const hash = createHash("sha256");
    const chunks = source.createReadStream({
      autoClose: false,
      start: 0,
      end: Number(before.size) - 1,
      signal,
    });
    let length = 0n;
    for await (const chunk of chunks) {
      await writer.writeFile(chunk);
      hash.update(chunk);
      length += BigInt(chunk.length);
    }
    const after = await source.stat({ bigint: true });
    if (
      length !== before.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size
    )
      throw new Error("Recovery archive changed during staging.");
    await writer.chmod(0o400);
    await writer.close();
    return await consume(reader.fd, hash.digest("hex"));
  } finally {
    // If opening the reader failed, the exclusive staging file is still empty.
    if (named) await unlink(path);
  }
}

function administrativeSql(stack, database, input, options) {
  return compose(
    stack,
    [
      "exec",
      "-T",
      "-e",
      "PGCONNECT_TIMEOUT=5",
      "-e",
      "PGOPTIONS=-c statement_timeout=30s -c lock_timeout=5s -c idle_in_transaction_session_timeout=30s",
      "postgres",
      "timeout",
      "--kill-after=5s",
      "60s",
      "psql",
      "-X",
      "-w",
      "-U",
      "postgres",
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
    ],
    {
      ...options,
      input: "SET search_path = pg_catalog;\n" + input,
      capture: true,
      acceptFailure: false,
    },
  );
}

function checkApplicationAccess(database) {
  // Effective privileges include grants through PUBLIC and role membership.
  return `DO $check$ BEGIN
    IF has_database_privilege('darkhorse_runtime', '${database}', 'CONNECT')
       OR has_database_privilege('darkhorse_operator', '${database}', 'CONNECT')
       OR has_database_privilege('darkhorse_owner', '${database}', 'CONNECT') THEN
      RAISE EXCEPTION 'Quarantine database admits an application role';
    END IF;
  END $check$;`;
}

function prepareRoles(database, owner) {
  const attributes =
    "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS";
  return `BEGIN;
CREATE ROLE ${owner} NOLOGIN ${attributes};
CREATE ROLE ${database} NOLOGIN ${attributes} PASSWORD NULL VALID UNTIL '-infinity' CONNECTION LIMIT 1;
GRANT ${owner} TO ${database} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
REVOKE ALL ON DATABASE ${database} FROM PUBLIC, darkhorse_runtime, darkhorse_operator, darkhorse_owner;
GRANT CONNECT ON DATABASE ${database} TO ${database};
GRANT CREATE ON DATABASE ${database} TO ${owner};
ALTER ROLE ${database} SET log_min_messages TO panic;
ALTER ROLE ${database} SET log_min_error_statement TO panic;
${checkApplicationAccess(database)}
ALTER DATABASE ${database} ALLOW_CONNECTIONS true;
COMMIT;`;
}

function importSnapshot(stack, database, owner, fd, signal) {
  return new Promise((resolve, reject) => {
    // The in-container deadline survives termination of the host Docker client.
    // Archive statements and failed COPY values may appear on pg_restore's stderr.
    const child = spawn(
      "docker",
      [
        ...stack.args,
        "exec",
        "-T",
        "--user",
        "65534:65534",
        "postgres",
        "timeout",
        "--kill-after=30s",
        "2h",
        "pg_restore",
        "-w",
        "-U",
        database,
        "-d",
        database,
        "--role",
        owner,
        "--format=custom",
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-privileges",
      ],
      { env: stack.env, signal, stdio: [fd, "ignore", "ignore"] },
    );
    let failed = false;
    child.once("error", () => {
      failed = true;
    });
    child.once("close", (code) => {
      if (code === 0 && !failed) resolve();
      else reject(new Error("PostgreSQL archive import failed."));
    });
  });
}

function closeImport(database, owner) {
  // Stay on the maintenance database: never execute restored objects as postgres.
  return `BEGIN;
ALTER ROLE ${database} NOLOGIN PASSWORD NULL;
REVOKE ${owner} FROM ${database};
REVOKE CONNECT ON DATABASE ${database} FROM ${database};
REVOKE CREATE ON DATABASE ${database} FROM ${owner};
COMMIT;
DO $close$ DECLARE backend integer; BEGIN
  FOR backend IN SELECT pid FROM pg_stat_activity WHERE usesysid = '${database}'::regrole LOOP
    IF NOT pg_terminate_backend(backend, 5000) THEN
      RAISE EXCEPTION 'Could not confirm the restore connection stopped';
    END IF;
  END LOOP;
END $close$;
${checkApplicationAccess(database)}`;
}

function targetNames(operation) {
  const compact = operation.replaceAll("-", "");
  return { database: "dh_recovery_" + compact, owner: "dh_restore_" + compact };
}

async function reserveTarget(stack, database, options) {
  try {
    await administrativeSql(
      stack,
      "postgres",
      `CREATE DATABASE ${database} OWNER postgres TEMPLATE template0 ALLOW_CONNECTIONS false;`,
      options,
    );
  } catch {
    throw new Error(
      `Cannot create fresh quarantine database ${database}. Inspect the existing target or creation failure before retrying.`,
    );
  }
  return readReservedRestoreIdentity(stack, database, options);
}

async function prepareTarget(stack, database, owner, options) {
  try {
    await administrativeSql(
      stack,
      "postgres",
      prepareRoles(database, owner),
      options,
    );
    await administrativeSql(
      stack,
      database,
      `BEGIN;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO ${owner};
COMMIT;`,
      options,
    );
  } catch {
    throw new Error(
      `Quarantine setup incomplete. Inspect retained database ${database} and its restore roles before retrying.`,
    );
  }
}

async function activateAndImport(
  stack,
  database,
  owner,
  fd,
  signal,
  finishEvenIfCancelled,
) {
  try {
    signal?.throwIfAborted();
    await administrativeSql(
      stack,
      "postgres",
      `ALTER ROLE ${database} LOGIN;`,
      finishEvenIfCancelled,
    );
    signal?.throwIfAborted();
    await importSnapshot(stack, database, owner, fd, signal);
  } catch {
    throw new Error(
      `Quarantine import failed. Database ${database} is retained for inspection.`,
    );
  }
}

async function importAndSeal(
  stack,
  database,
  owner,
  fd,
  signal,
  options,
  scope,
) {
  // Observe the bounded activation and closure even if Docker's client is interrupted.
  const finishEvenIfCancelled = { ...options, signal: undefined };
  try {
    await activateAndImport(
      stack,
      database,
      owner,
      fd,
      signal,
      finishEvenIfCancelled,
    );
    const inventory = await readQuarantinedInventory(stack, database, options);
    if (scope) {
      const observation = await readQuarantinedRoleSnapshot(
        stack,
        database,
        scope,
        options,
      );
      return { inventory, snapshot: { ...scope, ...observation } };
    }
    return { inventory };
  } finally {
    try {
      await administrativeSql(
        stack,
        "postgres",
        closeImport(database, owner),
        finishEvenIfCancelled,
      );
    } catch {
      throw new Error(
        `Could not confirm restore login closure for ${database}. Inspect its roles, active sessions and database privileges before retrying.`,
      );
    }
  }
}

// Caller holds the per-stack operation lock. Errors retain the target and
// prevent retries from adopting an earlier, potentially incomplete import.
export async function restoreQuarantinedArchive(
  stack,
  { archive, request, signature, principal, application },
  options = {},
) {
  await stopped(stack);
  const scope = roleReviewScope(principal, application);
  const signal = options.signal ?? stack.signal;
  return withArchiveSnapshot(
    stack.directory,
    archive,
    signal,
    async (fd, archiveSha256) => {
      const admission = await verifyRecoveryAdmission(
        stack,
        { request, signature, archiveSha256 },
        options,
      );
      const { database, owner } = targetNames(admission.operation);
      await requireNoRestoreRecord(stack, admission.operation);
      await requireRestoreIsolation(stack, database, options);
      const reserved = await reserveTarget(stack, database, options);
      await prepareTarget(stack, database, owner, options);
      const observation = await importAndSeal(
        stack,
        database,
        owner,
        fd,
        signal,
        options,
        scope,
      );
      const sealed = await readSealedRestoreIdentity(stack, database, options);
      if (
        sealed.system_identifier !== reserved.system_identifier ||
        sealed.database_oid !== reserved.database_oid
      )
        throw new Error("Quarantine database identity changed during restore.");
      signal?.throwIfAborted();
      const identity = { ...admission, ...sealed };
      // Create the empty external journals before the completion becomes
      // visible. A missing journal cannot be reconstructed from the archive.
      const completion = restoreCompletionDigest(identity, observation);
      for (const action of invalidationScopes)
        await createInvalidationJournal(
          stack,
          admission.operation,
          completion,
          action,
        );
      signal?.throwIfAborted();
      await publishRestoreRecord(stack, identity, observation);
      return database;
    },
  );
}

// Inspection verifies the original admission and the current database seal.
// It never opens a session on the restored database.
async function verifiedRestore(stack, { request, signature }, options = {}) {
  await stopped(stack);
  const admission = await verifyRecoveryAdmission(
    stack,
    { request, signature },
    options,
  );
  const { database } = targetNames(admission.operation);
  await requireRestoreIsolation(stack, database, options);
  const sealed = await readSealedRestoreIdentity(stack, database, options);
  const observation = await verifyRestoreRecord(stack, {
    ...admission,
    ...sealed,
  });
  return { database, admission, ...observation };
}

export async function inspectQuarantinedRestore(stack, files, options = {}) {
  return (await verifiedRestore(stack, files, options)).database;
}

export async function inspectRecoveryInventory(stack, files, options = {}) {
  const { admission, inventory, completion_sha256 } = await verifiedRestore(
    stack,
    files,
    options,
  );
  if (!inventory)
    throw new Error("This restore has no captured recovery inventory.");
  return {
    schema_version: 1,
    operation: admission.operation,
    archive_sha256: admission.archive_sha256,
    completion_sha256,
    inventory,
  };
}

export async function reviewRestoredRoles(stack, files, options = {}) {
  const { admission, snapshot } = await verifiedRestore(stack, files, options);
  if (!snapshot)
    throw new Error(
      "This restore has no captured role assignments for review.",
    );
  return reviewRoleEvidence(stack, files, admission, snapshot, options);
}
