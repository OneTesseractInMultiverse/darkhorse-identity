import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { syncDirectory } from "./deployment-recovery.mjs";
import { canonicalRecoveryInventory } from "./deployment-recovery-inventory.mjs";
import {
  canonicalAuthoritySnapshot,
  canonicalRoleSnapshot,
} from "./deployment-role-snapshot.mjs";

const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const fields = [
  "deployment",
  "issuer",
  "operation",
  "archive_sha256",
  "proof_sha256",
  "system_identifier",
  "database_oid",
];

function positiveDecimal(value, maximum) {
  return /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= maximum;
}

function recordIdentity(identity) {
  if (
    !identity ||
    typeof identity !== "object" ||
    Reflect.ownKeys(identity).length !== fields.length ||
    !fields.every(
      (key) =>
        Object.hasOwn(identity, key) && typeof identity[key] === "string",
    )
  )
    throw new Error("Invalid restore completion identity.");
  const issuer = identity.issuer.length <= 2048 && URL.parse(identity.issuer);
  if (
    !uuidV4.test(identity.deployment) ||
    !uuidV4.test(identity.operation) ||
    !issuer ||
    issuer.protocol !== "https:" ||
    issuer.port === "0" ||
    issuer.origin !== identity.issuer ||
    !sha256.test(identity.archive_sha256) ||
    !sha256.test(identity.proof_sha256) ||
    !positiveDecimal(identity.system_identifier, 18446744073709551615n) ||
    !positiveDecimal(identity.database_oid, 4294967295n)
  )
    throw new Error("Invalid restore completion identity.");
  // Fixed field order also lets verification reject duplicate keys and trailing bytes.
  const record = { version: 1 };
  for (const key of fields) record[key] = identity[key];
  return record;
}

function completion(record, { inventory, snapshot }) {
  record.version = 4;
  record.inventory = canonicalRecoveryInventory(inventory);
  if (snapshot !== undefined)
    record.role_snapshot = canonicalAuthoritySnapshot(snapshot);
  return record;
}

// Versions 1–3 are read-only. Never infer inventory from an absent field.
function canonicalRecord(record, stored) {
  if (stored.version === 4)
    return completion(record, {
      inventory: stored.inventory,
      snapshot: stored.role_snapshot,
    });
  if (stored.version === 1) return record;
  const snapshot = canonicalRoleSnapshot(stored.role_snapshot);
  record.version = Object.hasOwn(snapshot, "role_capabilities") ? 3 : 2;
  record.role_snapshot = snapshot;
  return record;
}

function recordBytes(record) {
  return Buffer.from(JSON.stringify(record) + "\n");
}

export function restoreCompletionDigest(identity, observation) {
  const bytes = recordBytes(completion(recordIdentity(identity), observation));
  return createHash("sha256").update(bytes).digest("hex");
}

async function recordPath(stack, operation) {
  if (typeof operation !== "string" || !uuidV4.test(operation))
    throw new Error("Invalid restore completion operation.");
  const directoryPath = resolve(stack.directory);
  const directory = await lstat(directoryPath);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.geteuid() ||
    (directory.mode & 0o7777) !== 0o700
  )
    throw new Error(
      "Owner-only stack directory required for restore completion records.",
    );
  return join(directoryPath, `restore-complete-${operation}.json`);
}

async function requireAbsent(path) {
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(
    "A prior or interrupted restore completion record already exists.",
  );
}

export async function requireNoRestoreRecord(stack, operation) {
  const path = await recordPath(stack, operation);
  await requireAbsent(path);
  await requireAbsent(path + ".pending");
}

// The coordinator holds the stack lock and calls this only after import and seal.
// Never adopt a staged record on retry. A crash between link and unlink leaves
// two names for the inode, which verification rejects.
export async function publishRestoreRecord(stack, identity, observation) {
  const bytes = recordBytes(completion(recordIdentity(identity), observation));
  const path = await recordPath(stack, identity.operation);
  await requireAbsent(path);
  const pending = path + ".pending";
  await using writer = await open(pending, "wx", 0o600);
  await writer.writeFile(bytes);
  await writer.chmod(0o400);
  await writer.sync();
  await writer.close();
  try {
    await link(pending, path);
  } catch (error) {
    // An exclusive link can lose a race after the initial absence check.
    // Only this publisher could have created this staging file.
    if (error.code === "EEXIST") await unlink(pending);
    throw error;
  }
  await syncDirectory(dirname(path));
  await unlink(pending);
  await syncDirectory(dirname(path));
}

export async function verifyRestoreRecord(stack, identity) {
  const verified = recordIdentity(identity);
  const path = await recordPath(stack, verified.operation);
  await requireAbsent(path + ".pending");
  const flags =
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  await using reader = await open(path, flags).catch((error) => {
    if (error.code === "ENOENT")
      throw new Error("Missing protected restore completion record.");
    throw new Error("Cannot open the protected restore completion record.");
  });
  const before = await reader.stat({ bigint: true });
  if (
    !before.isFile() ||
    before.uid !== BigInt(process.geteuid()) ||
    before.nlink !== 1n ||
    (before.mode & 0o7777n) !== 0o400n
  )
    throw new Error("Unsafe protected restore completion record.");
  const mismatch =
    "Restore completion record does not match the verified identity.";
  if (before.size < 1n || before.size > 48n * 1024n) throw new Error(mismatch);
  const actual = Buffer.alloc(Number(before.size));
  for (let offset = 0; offset < actual.length;) {
    const { bytesRead } = await reader.read(
      actual,
      offset,
      actual.length - offset,
    );
    if (!bytesRead) throw new Error(mismatch);
    offset += bytesRead;
  }
  const after = await reader.stat({ bigint: true });
  if (before.ctimeNs !== after.ctimeNs) throw new Error(mismatch);
  let record;
  try {
    record = canonicalRecord(verified, JSON.parse(actual));
    if (!actual.equals(recordBytes(record))) throw new Error();
  } catch {
    throw new Error(mismatch);
  }
  // Ensure the final unlink is durable even after interruption of the publisher.
  await syncDirectory(dirname(path));
  return {
    snapshot: record.role_snapshot,
    inventory: record.inventory,
    completion_sha256: createHash("sha256").update(actual).digest("hex"),
  };
}
