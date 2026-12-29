import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtempDisposable,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  createInvalidationJournal,
  openInvalidationJournal,
} from "../../lib/deployment-invalidation-journal.mjs";

const operation = "82ed9a1c-2cab-4570-a14f-c669542da2c8";
const digest = "aa".repeat(32);
const proof = "bb".repeat(32);
const renewal = "cc".repeat(32);
const fixture = () =>
  mkdtempDisposable(join(tmpdir(), "darkhorse-invalidation-"));

test("restart sees only durable stages for this restore, even across approval renewal", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const read = () => openInvalidationJournal(stack, operation, digest);
  await assert.rejects(read());
  await createInvalidationJournal(stack, operation, digest);
  const ready = await read();
  assert.equal(ready.status, "ready");
  await assert.rejects(createInvalidationJournal(stack, operation, digest));
  await assert.rejects(openInvalidationJournal(stack, operation, renewal));
  await assert.rejects(
    openInvalidationJournal(stack, operation.replace("82ed", "83ed"), digest),
  );
  await assert.rejects(ready.start("../private"));
  await ready.start(proof);
  assert.equal((await read()).status, "pending");
  await assert.rejects(ready.start(renewal));
  const pending = await read();
  await pending.finish(renewal);
  const done = await read();
  assert.equal(done.status, "complete");
  assert.deepEqual(Object.keys(done), ["status"]);
  await assert.rejects(pending.finish(proof));
  const [journal] = await readdir(temp.path);
  const root = join(temp.path, journal);
  assert.equal((await lstat(root)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(root), ["started-" + proof]);
  assert.deepEqual(await readdir(join(root, "started-" + proof)), [
    "complete-" + renewal,
  ]);
});

test("unsafe, ambiguous or substituted journal entries cannot authorize a batch", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  await createInvalidationJournal(stack, operation, digest);
  const read = () => openInvalidationJournal(stack, operation, digest);
  const path = join(temp.path, (await readdir(temp.path))[0]);
  await chmod(path, 0o755);
  await assert.rejects(read());
  await chmod(path, 0o700);
  await (await read()).start(proof);
  const pending = await read();
  await rename(path, path + ".moved");
  await symlink(path + ".moved", path);
  await assert.rejects(read());
  await assert.rejects(pending.finish(proof));
  await rename(path, path + ".link");
  await rename(path + ".moved", path);
  const stage = join(path, "started-" + proof);
  await writeFile(join(stage, "complete-" + proof), "forged");
  await assert.rejects(read());
  await rename(join(stage, "complete-" + proof), path + ".file");
  await mkdir(join(path, "started-" + renewal), { mode: 0o700 });
  await assert.rejects(read());
  await assert.rejects(createInvalidationJournal(stack, "../invalid", digest));
  await assert.rejects(
    createInvalidationJournal(stack, operation, digest + "0"),
  );
});
