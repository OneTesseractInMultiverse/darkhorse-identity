import assert from "node:assert/strict";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  publishRestoreRecord as publish,
  requireNoRestoreRecord,
  verifyRestoreRecord,
} from "../../lib/deployment-restore-record.mjs";
import { inventory } from "./recovery-inventory-fixture.mjs";

const identity = {
  deployment: "e8b131ed-7aff-437d-b9d1-cb6fbf9a7520",
  issuer: "https://auth.example:8443",
  operation: "5a28ad25-6c31-4a5e-bc4c-3760204bafce",
  archive_sha256: "ab".repeat(32),
  proof_sha256: "cd".repeat(32),
  system_identifier: "18446744073709551615",
  database_oid: "4294967295",
};
const fileName = `restore-complete-${identity.operation}.json`;

function publishRestoreRecord(stack, identity, snapshot) {
  return publish(stack, identity, { inventory, snapshot });
}

function fixture() {
  return mkdtempDisposable(join(tmpdir(), "darkhorse-restore-record-"));
}

test("publication binds each verified field and persists one private read-only host record", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const path = join(temp.path, fileName);
  await requireNoRestoreRecord(stack, identity.operation);
  await assert.rejects(verifyRestoreRecord(stack, identity), /missing/i);
  await publishRestoreRecord(stack, identity);
  assert.deepEqual(await readdir(temp.path), [fileName]);
  const info = await lstat(path);
  assert.ok(info.isFile());
  assert.equal(info.uid, process.getuid());
  assert.equal(info.mode & 0o7777, 0o400);
  assert.equal(info.nlink, 1);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    version: 4,
    ...identity,
    inventory,
  });
  await verifyRestoreRecord(
    stack,
    Object.fromEntries(Object.entries(identity).reverse()),
  );
  for (const [field, value] of Object.entries({
    deployment: identity.operation,
    issuer: "https://foreign.example",
    operation: identity.deployment,
    archive_sha256: "00".repeat(32),
    proof_sha256: "11".repeat(32),
    system_identifier: "18446744073709551614",
    database_oid: "4294967294",
  })) {
    await assert.rejects(
      verifyRestoreRecord(stack, { ...identity, [field]: value }),
    );
  }
  await assert.rejects(requireNoRestoreRecord(stack, identity.operation));
  await assert.rejects(
    publishRestoreRecord(stack, { ...identity, database_oid: "1" }),
  );
  await verifyRestoreRecord(stack, identity);
});

test("concurrent publication cannot replace the winning identity", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const candidates = [identity, { ...identity, database_oid: "1" }];
  const results = await Promise.allSettled(
    candidates.map((value) => publishRestoreRecord(stack, value)),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const winner = results.findIndex((result) => result.status === "fulfilled");
  await verifyRestoreRecord(stack, candidates[winner]);
  await assert.rejects(verifyRestoreRecord(stack, candidates[1 - winner]));
  assert.deepEqual(await readdir(temp.path), [fileName]);
});

test("invalid identities cannot create a record or leak rejected field values", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  for (const [field, value] of [
    ["deployment", identity.deployment.toUpperCase()],
    ["operation", "../escape"],
    ["operation", identity.operation.replace("-4a5e-", "-5a5e-")],
    ["issuer", "http://auth.example"],
    ["issuer", "https://auth.example:0"],
    ["issuer", "https://do-not-disclose:password@auth.example"],
    ["issuer", "https://auth.example?do-not-disclose"],
    ["issuer", "https://" + "x".repeat(4096)],
    ["archive_sha256", identity.archive_sha256.toUpperCase()],
    ["proof_sha256", identity.proof_sha256 + "\n"],
    ["system_identifier", "18446744073709551616"],
    ["system_identifier", "0"],
    ["system_identifier", "01"],
    ["database_oid", "4294967296"],
    ["database_oid", "0"],
    ["database_oid", "1e2"],
    ["database_oid", 42],
    ["unknown", "do-not-disclose"],
  ]) {
    const bad = { ...identity, [field]: value };
    await assert.rejects(publishRestoreRecord(stack, bad), (error) => {
      assert.doesNotMatch(error.message, /do-not-disclose/);
      return true;
    });
  }
  const { proof_sha256, ...incomplete } = identity;
  await assert.rejects(publishRestoreRecord(stack, incomplete));
  await assert.rejects(requireNoRestoreRecord(stack, "../escape"));
  assert.deepEqual(await readdir(temp.path), []);
});

test("malformed, incomplete, duplicated and oversized record bytes fail closed", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const path = join(temp.path, fileName);
  await publishRestoreRecord(stack, identity);
  const valid = await readFile(path, "utf8");
  for (const bytes of [
    "",
    valid.slice(0, -3),
    valid.replace('"version":4', '"version":2'),
    valid.replace('"version":4', '"version":0,"version":1'),
    valid.replace('"version":4', '"secret":"do-not-disclose","version":1'),
    valid + " ".repeat(65536),
  ]) {
    await unlink(path);
    await writeFile(path, bytes, { mode: 0o400, flag: "wx" });
    await assert.rejects(verifyRestoreRecord(stack, identity), (error) => {
      assert.doesNotMatch(error.message, /do-not-disclose/);
      return true;
    });
    await assert.rejects(requireNoRestoreRecord(stack, identity.operation));
    await assert.rejects(publishRestoreRecord(stack, identity));
    assert.equal(await readFile(path, "utf8"), bytes);
  }
});

test("record access rejects unsafe permissions, directories and additional links", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const path = join(temp.path, fileName);
  const alias = join(temp.path, "alias");
  await publishRestoreRecord(stack, identity);
  for (const mode of [0o444, 0o600, 0o640]) {
    await chmod(path, mode);
    await assert.rejects(verifyRestoreRecord(stack, identity));
  }
  await chmod(path, 0o400);
  await link(path, alias);
  await assert.rejects(verifyRestoreRecord(stack, identity));
  await unlink(path);
  await symlink(alias, path);
  await assert.rejects(verifyRestoreRecord(stack, identity));
  await assert.rejects(requireNoRestoreRecord(stack, identity.operation));
  await assert.rejects(publishRestoreRecord(stack, identity));
  await unlink(path);
  await unlink(alias);
  await symlink(alias, path);
  await assert.rejects(requireNoRestoreRecord(stack, identity.operation));
  await assert.rejects(publishRestoreRecord(stack, identity));
  await unlink(path);
  await mkdir(path, { mode: 0o700 });
  await assert.rejects(verifyRestoreRecord(stack, identity));
});

test("an interrupted staging file never attests the restore or admits a retry", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const pending = join(temp.path, fileName + ".pending");
  const complete = join(temp.path, fileName);
  await writeFile(pending, JSON.stringify({ version: 1, ...identity }) + "\n", {
    flag: "wx",
    mode: 0o400,
  });
  for (const linked of [false, true]) {
    if (linked) await link(pending, complete);
    await assert.rejects(verifyRestoreRecord(stack, identity));
    await assert.rejects(requireNoRestoreRecord(stack, identity.operation));
    await assert.rejects(publishRestoreRecord(stack, identity));
  }
});

test("a separate pending entry invalidates an otherwise complete record", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const pending = join(temp.path, fileName + ".pending");
  await publishRestoreRecord(stack, identity);
  await writeFile(pending, "", { mode: 0o600, flag: "wx" });
  await assert.rejects(verifyRestoreRecord(stack, identity));
  assert.equal((await lstat(pending)).size, 0);
});

test("all operations require an owner-only stack directory and refuse a symlink to it", async () => {
  await using temp = await fixture();
  const directory = join(temp.path, "stack");
  const alias = join(temp.path, "link");
  await mkdir(directory, { mode: 0o700 });
  await symlink(directory, alias);
  await publishRestoreRecord({ directory }, identity);
  for (const unsafe of [alias, alias + "/", directory]) {
    if (unsafe === directory) await chmod(directory, 0o755);
    await assert.rejects(verifyRestoreRecord({ directory: unsafe }, identity));
    await assert.rejects(
      requireNoRestoreRecord({ directory: unsafe }, identity.deployment),
    );
    await assert.rejects(
      publishRestoreRecord(
        { directory: unsafe },
        { ...identity, operation: identity.deployment },
      ),
    );
  }
});

test("a scoped completion binds one private snapshot, while older records remain inspectable", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const snapshot = {
    principal_id: identity.deployment,
    application_id: identity.operation,
    principal_revision: "0",
    policy_revision: "9223372036854775807",
    role_ids: [identity.operation],
  };
  const path = join(temp.path, fileName);
  for (const [version, role_snapshot] of [
    [1, undefined],
    [2, snapshot],
    [
      3,
      {
        ...snapshot,
        principal_active: true,
        application_active: false,
        platform_administrator: true,
        role_capabilities: [],
      },
    ],
  ]) {
    await writeFile(
      path,
      JSON.stringify({ version, ...identity, role_snapshot }) + "\n",
      { mode: 0o400, flag: "wx" },
    );
    const result = await verifyRestoreRecord(stack, identity);
    assert.deepEqual(result.snapshot, role_snapshot);
    assert.equal(result.inventory, undefined);
    await assert.rejects(
      verifyRestoreRecord(stack, { ...identity, database_oid: "1" }),
      /completion record/,
    );
    await unlink(path);
  }
});

test("a complete authority observation is versioned and cannot be downgraded", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const id = (n) => "00000000-0000-0000-0000-" + n.toString().padStart(12, "0");
  const snapshot = {
    principal_id: identity.deployment,
    application_id: identity.operation,
    principal_revision: "9",
    policy_revision: "10",
    role_ids: Array.from({ length: 128 }, (_, i) => id(i + 1)),
    principal_active: false,
    application_active: true,
    platform_administrator: true,
    role_capabilities: Array.from({ length: 256 }, (_, i) => ({
      role_id: id(1),
      capability_id: id(i + 1),
    })),
  };
  await publishRestoreRecord(stack, identity, snapshot);
  const path = join(temp.path, fileName);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(stored.version, 4);
  const result = await verifyRestoreRecord(stack, identity);
  assert.deepEqual(result.snapshot, snapshot);
  assert.deepEqual(result.inventory, inventory);
  assert.ok((await lstat(path)).size <= 48 * 1024);
  await unlink(path);
  await writeFile(path, JSON.stringify({ ...stored, version: 2 }) + "\n", {
    mode: 0o400,
  });
  await assert.rejects(
    verifyRestoreRecord(stack, identity),
    /completion record/,
  );
});

test("a malformed role snapshot cannot be published or read as a scoped completion", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const bad = {
    principal_id: identity.operation,
    application_id: identity.deployment,
    principal_revision: "-2",
    policy_revision: "0",
    role_ids: [],
  };
  await assert.rejects(publishRestoreRecord(stack, identity, bad));
  assert.deepEqual(await readdir(temp.path), []);
  await writeFile(
    join(temp.path, fileName),
    JSON.stringify({ version: 2, ...identity, role_snapshot: bad }) + "\n",
    { mode: 0o400 },
  );
  await assert.rejects(
    verifyRestoreRecord(stack, identity),
    /completion record/i,
  );
});

test("publication and inspection reject absent, noncanonical and partial inventory evidence", async () => {
  await using temp = await fixture();
  const stack = { directory: temp.path };
  const path = join(temp.path, fileName);
  const { credentials, ...missing } = inventory;
  const legacyScope = {
    principal_id: identity.operation,
    application_id: identity.deployment,
    principal_revision: "1",
    policy_revision: "2",
    role_ids: [],
  };
  await assert.rejects(
    publish(stack, identity, { inventory, snapshot: legacyScope }),
  );
  for (const value of [
    undefined,
    null,
    missing,
    { ...inventory, credentials: 10000 },
    { ...inventory, extra: "private" },
  ]) {
    await assert.rejects(publish(stack, identity, { inventory: value }));
    assert.deepEqual(await readdir(temp.path), []);
    await writeFile(
      path,
      JSON.stringify({ version: 4, ...identity, inventory: value }) + "\n",
      { mode: 0o400, flag: "wx" },
    );
    await assert.rejects(
      verifyRestoreRecord(stack, identity),
      /completion record/,
    );
    await unlink(path);
  }
  await publish(stack, identity, { inventory });
  const text = await readFile(path, "utf8");
  for (const changed of [
    text.replace('"version":4', '"version":1'),
    text.replace('"credentials":3', '"credentials":3,"credentials":3'),
    text.replace('"credentials":3', '"credentials":3.0'),
  ]) {
    await unlink(path);
    await writeFile(path, changed, { mode: 0o400, flag: "wx" });
    await assert.rejects(
      verifyRestoreRecord(stack, identity),
      /completion record/,
    );
  }
});
