import { lstat, mkdir, opendir } from "node:fs/promises";
import { join, basename } from "node:path";
import { syncDirectory } from "./deployment-recovery.mjs";

const digest = /^[a-f0-9]{64}$/;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalid = "Missing or unsafe token invalidation journal.";

function location(stack, operation, completion) {
  if (
    typeof operation !== "string" ||
    !uuid.test(operation) ||
    typeof completion !== "string" ||
    !digest.test(completion)
  )
    throw new Error(invalid);
  return join(stack.directory, `token-invalidation-${operation}-${completion}`);
}

async function requirePrivate(path) {
  const info = await lstat(path).catch(() => null);
  if (
    !info?.isDirectory() ||
    info.uid !== process.geteuid() ||
    (info.mode & 0o7777) !== 0o700
  )
    throw new Error(invalid);
}

// Exclusive creation under the managed stack lock. Each directory name
// commits a whole transition. No partially written file to adopt on retry.
async function append(parent, name) {
  await requirePrivate(parent);
  const path = join(parent, name);
  await mkdir(path, { mode: 0o700 });
  await requirePrivate(path);
  await syncDirectory(path);
  await syncDirectory(parent);
}

export async function createInvalidationJournal(stack, operation, completion) {
  const path = location(stack, operation, completion);
  await append(stack.directory, basename(path));
}

async function marker(path, prefix) {
  await requirePrivate(path);
  const dir = await opendir(path, { bufferSize: 2 });
  let name;
  for await (const entry of dir) {
    if (
      !prefix ||
      name ||
      !entry.name.startsWith(prefix) ||
      !digest.test(entry.name.slice(prefix.length))
    )
      throw new Error(invalid);
    name = entry.name;
  }
  // Finish an interrupted directory sync before relying on its entries.
  await syncDirectory(path);
  return name;
}

export async function openInvalidationJournal(stack, operation, completion) {
  const path = location(stack, operation, completion);
  await requirePrivate(stack.directory);
  const started = await marker(path, "started-");
  if (!started)
    return {
      status: "ready",
      start: (proof) => transition("ready", path, "started-", proof),
    };
  const child = join(path, started);
  const finished = await marker(child, "complete-");
  if (!finished)
    return {
      status: "pending",
      finish: (proof) => transition("pending", child, "complete-", proof),
    };
  await marker(join(child, finished));
  return { status: "complete" };

  async function transition(expected, parent, prefix, proof) {
    if (typeof proof !== "string" || !digest.test(proof))
      throw new Error(invalid);
    const current = await openInvalidationJournal(stack, operation, completion);
    if (current.status !== expected) throw new Error(invalid);
    await append(parent, prefix + proof);
  }
}
