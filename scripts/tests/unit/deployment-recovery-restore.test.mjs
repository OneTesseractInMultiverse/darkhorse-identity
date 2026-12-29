import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inventory } from "./recovery-inventory-fixture.mjs";
import { restoreQuarantinedArchive } from "../../lib/deployment-recovery-restore.mjs";

const operation = "82ed9a1c-2cab-4570-a14f-c669542da2c8";
const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const owner = "dh_restore_82ed9a1c2cab4570a14fc669542da2c8";
const bytes = Buffer.alloc(1024 * 1024 + 17, 0x56);
bytes.write("PGDMP");
const digest = createHash("sha256").update(bytes).digest("hex");

async function fixture(t, scenario, signal) {
  const dir = await mkdtemp(join(tmpdir(), "darkhorse-restore-test-"));
  t.after(() => rm(dir, { recursive: true }));
  const paths = Object.fromEntries(
    ["archive", "request", "signature"].map((key) => [key, join(dir, key)]),
  );
  const record = {
    action: "darkhorse.recovery.begin.v1",
    deployment: "718a739b-1c5f-4674-89bc-21df61ae835a",
    issuer: "https://issuer.localhost:9443",
    operation,
    archive_sha256: digest,
  };
  await writeFile(paths.archive, bytes);
  await writeFile(paths.request, JSON.stringify(record) + "\n");
  await writeFile(paths.signature, Buffer.alloc(64));
  const log = join(dir, "calls");
  await writeFile(log, "");
  await writeFile(
    join(dir, "docker"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const args = process.argv.slice(2);
const scenario = process.env.SCENARIO;
const record = JSON.parse(fs.readFileSync(process.env.REQUEST, "utf8"));
function log(value) { fs.appendFileSync(process.env.CALLS, JSON.stringify(value) + "\\n"); }
if (args.includes("ps")) {
  log({ step: "stopped" });
  console.log(scenario === "busy" ? "account" : "postgres");
} else if (args.includes("run") && args.includes("verify")) {
  const input = JSON.parse(fs.readFileSync(0));
  log({ step: "verify", input });
  if (scenario === "unsigned" || input.archive_sha256 !== record.archive_sha256) process.exit(1);
  fs.writeFileSync(process.env.ARCHIVE, "overwritten after verification");
  console.log(JSON.stringify({schema_version: 1, ok: true, data: {verified: true}}));
} else if (args.includes("verify-invalidation") || args.includes("verify-session-invalidation") || args.includes("verify-personal-key-invalidation") || args.includes("verify-client-secret-invalidation") || args.includes("verify-resource-secret-invalidation")) {
  const input=JSON.parse(fs.readFileSync(0));
  const {action,...approval}=JSON.parse(input.approval);
  log({step:"approval", verifier:args.at(-1), sessions:args.includes("verify-session-invalidation"), keys:args.includes("verify-personal-key-invalidation")});
  if(process.env.WIDEN)approval.expires_at+=60;
  const approval_sha256=crypto.createHash("sha256").update(input.approval).digest("hex");
  console.log(JSON.stringify({schema_version:1,ok:true,data:{verified:true,...approval,approval_sha256}}));
} else if (args.includes("psql")) {
  const role = args[args.indexOf("-U")+1];
  const db = args[args.indexOf("-d")+1];
  if (role === "postgres") {
    const sql = fs.readFileSync(0, "utf8");
    log({step: "admin", db, sql, args});
    if (sql.includes("/* open recovery writer */")) {
      log({step:"activate"});
      fs.writeFileSync(process.env.OPEN,"");
    } else if (sql.includes("/* seal recovery writer */")) {
      log({step:"seal"});
      if (process.env.NO_SEAL) process.exit(1);
      fs.rmSync(process.env.OPEN,{force:true});
    } else if (sql.includes("pg_control_system()")) {
      const reserved = sql.includes("NOT d.datallowconn");
      const open=fs.existsSync(process.env.OPEN);
      const writer=sql.includes("AS writer_open");
      if (open && !writer) process.exit(1);
      console.log("7612854401171067931|" + (!reserved && scenario === "replaced" ? "16391" : "16390") + (writer?(open?"|t":"|f"):""));
    }
    if (scenario === "cancel-activation" && sql.includes(" LOGIN;")) {
      log({step: "activating"});
      const until = Date.now() + 5000;
      while (!fs.existsSync(process.env.ACK) && Date.now() < until) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      if (!fs.existsSync(process.env.ACK)) process.exit(5);
      log({step: "activated"});
    }
    if (scenario === "occupied" && sql.includes("CREATE DATABASE")) process.exit(3);
    if (scenario === "existing-role" && sql.includes("CREATE ROLE")) process.exit(3);
    if (scenario === "unsealed" && sql.includes("REVOKE CONNECT ON DATABASE")) process.exit(3);
  } else if (args.includes("-qAt") && role === db) {
    const input = fs.readFileSync(0, "utf8");
    const sessions=input.includes("INSERT INTO public.recovery_invalidation_audit");
    const keys=input.includes("INSERT INTO public.recovery_personal_key_audit");
    const secret = input.includes("INSERT INTO public.recovery_secret_audit");
    const target = /UPDATE ONLY public\\.(oauth_client_secrets|resource_introspection_secrets)/.exec(input)?.[1];
    if(secret || keys || sessions || input.includes("INSERT INTO public.token_audit")) {
      log({step:"batch",args,sessions,keys,target});
      if(!fs.existsSync(process.env.OPEN))process.exit(1);
      if(process.env.DENIED){console.error("private rows");process.exit(3);}
      console.log(process.env.BATCH??(keys||secret?"1|f":"1|3|f"));
      process.exit(0);
    }
    if (input.includes("FROM ONLY public.access_tokens LIMIT 10000")) {
      log({step:"inventory"});
      if (scenario === "bad-inventory") {
        console.error("private-archive");
        console.log("private-rows");
        process.exit(3);
      }
      console.log(process.env.COUNTS);
      process.exit(0);
    }
    log({step:"snapshot",sql:input});
    if (scenario === "bad-snapshot") process.exit(3);
    console.log("0|11|{}|t|t|f|{}");
  } else {
    log({step:"probe", args});
    const host = args.includes("-h") ? "127.0.0.1" : "[local]";
    const encryption = args.includes("PGSSLMODE=require") ? "SSL encryption" : "no encryption";
    console.error('psql: error: FATAL:  pg_hba.conf rejects connection for host "' + host + '", user "' + role + '", database "' + db + '", ' + encryption);
    process.exit(2);
  }
} else if (args.includes("pg_restore")) {
  const source = fs.fstatSync(0);
  const imported = fs.readFileSync(0);
  log({ step: "import", args, mode: source.mode & 0o777, links: source.nlink,
    digest: crypto.createHash("sha256").update(imported).digest("hex") });
  if (scenario === "failed") { console.error("synthetic private archive contents"); process.exit(1); }
} else process.exit(6);
`,
    { mode: 0o700 },
  );
  const stack = {
    args: ["compose", "--project-name", "fixture"],
    directory: dir,
    signal,
    settings: { origin: record.issuer, image: "sha256:" + "1".repeat(64) },
    env: {
      ...process.env,
      PATH: dir + ":" + process.env.PATH,
      CALLS: log,
      OPEN: join(dir, "opened"),
      SCENARIO: scenario,
      COUNTS: Object.values(inventory)
        .map((n) => (n === "10000+" ? 10000 : n))
        .join("|"),
      ARCHIVE: paths.archive,
      REQUEST: paths.request,
      ACK: join(dir, "ack"),
    },
  };
  return {
    async restore(scope = {}) {
      return restoreQuarantinedArchive(
        stack,
        { ...paths, ...scope },
        { signal },
      );
    },
    async inspect() {
      const { inspectQuarantinedRestore } =
        await import("../../lib/deployment-recovery-restore.mjs");
      return inspectQuarantinedRestore(stack, {
        request: paths.request,
        signature: paths.signature,
      });
    },
    async inventory() {
      const { inspectRecoveryInventory } =
        await import("../../lib/deployment-recovery-restore.mjs");
      return inspectRecoveryInventory(stack, paths);
    },
    async calls() {
      return (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    },
    dir,
    paths,
    stack,
    record,
  };
}

test("the stopped guard precedes input access and a rejected admission never creates a database", async (t) => {
  for (const scenario of ["busy", "unsigned"]) {
    const f = await fixture(t, scenario);
    if (scenario === "busy") await rm(f.paths.archive);
    await assert.rejects(f.restore());
    const calls = await f.calls();
    assert.deepEqual(
      calls.map((c) => c.step),
      scenario === "busy" ? ["stopped"] : ["stopped", "verify"],
    );
  }
});

test("empty, symlinked, and oversized sparse inputs create no snapshot or database", async (t) => {
  const f = await fixture(t, "bad-file");
  await rm(f.paths.archive);
  await symlink(f.paths.request, f.paths.archive);
  await assert.rejects(f.restore());
  await rm(f.paths.archive);
  await writeFile(f.paths.archive, "");
  await assert.rejects(f.restore());
  await using sparse = await open(f.paths.archive, "r+");
  await sparse.truncate(8 * 1024 ** 3 + 1);
  await assert.rejects(f.restore());
  assert.deepEqual(
    (await f.calls()).map((c) => c.step),
    ["stopped", "stopped", "stopped"],
  );
  assert.deepEqual((await readdir(f.dir)).sort(), [
    "archive",
    "calls",
    "docker",
    "request",
    "signature",
  ]);
});

test("restore uses the verified anonymous bytes and a per-operation unprivileged login", async (t) => {
  const f = await fixture(t, "valid");
  assert.equal(await f.restore(), database);
  const calls = await f.calls();
  for (const call of calls.filter((c) => c.step === "admin")) {
    assert.ok(call.args.includes("PGCONNECT_TIMEOUT=5"));
    const options = call.args.find((arg) => arg.startsWith("PGOPTIONS="));
    assert.match(options || "", /statement_timeout=[1-9]/);
    assert.match(options || "", /lock_timeout=[1-9]/);
  }
  const i = calls.findIndex((c) => c.step === "import");
  assert.ok(i > 0);
  const imported = calls[i];
  assert.equal(imported.digest, digest);
  assert.equal(
    imported.args[imported.args.indexOf("--user") + 1],
    "65534:65534",
  );
  assert.equal(imported.mode, 0o400);
  assert.equal(imported.links, 0);
  assert.equal(imported.args[imported.args.indexOf("-U") + 1], database);
  assert.equal(imported.args[imported.args.indexOf("-d") + 1], database);
  assert.equal(imported.args[imported.args.indexOf("--role") + 1], owner);
  for (const flag of [
    "--single-transaction",
    "--exit-on-error",
    "--no-owner",
    "--no-privileges",
    "--format=custom",
  ])
    assert.ok(imported.args.includes(flag), flag);
  const setup = calls
    .slice(0, i)
    .filter((c) => c.step === "admin")
    .map((c) => c.sql)
    .join("\n");
  assert.match(
    setup,
    new RegExp("CREATE DATABASE " + database + "[^;]+ALLOW_CONNECTIONS false"),
  );
  assert.match(
    setup,
    /REVOKE ALL ON DATABASE [a-z0-9_]+ FROM PUBLIC, darkhorse_runtime, darkhorse_operator, darkhorse_owner/,
  );
  assert.match(setup, new RegExp("CREATE ROLE " + owner + " NOLOGIN"));
  assert.match(setup, /VALID UNTIL '-infinity'/);
  assert.match(setup, new RegExp("ALTER SCHEMA public OWNER TO " + owner));
  assert.match(
    setup,
    new RegExp("GRANT CREATE ON DATABASE " + database + " TO " + owner),
  );
  assert.match(
    calls[i + 2].sql,
    new RegExp("ALTER ROLE " + database + " NOLOGIN"),
  );
  const record = join(f.dir, `restore-complete-${operation}.json`);
  assert.equal(calls[i + 1].step, "inventory");
  const completion = await readFile(record);
  assert.deepEqual(JSON.parse(completion).inventory, inventory);
  assert.equal(JSON.parse(completion).version, 4);
  const expected = {
    schema_version: 1,
    operation,
    archive_sha256: digest,
    completion_sha256: createHash("sha256").update(completion).digest("hex"),
    inventory,
  };
  assert.deepEqual(await f.inventory(), expected);
  assert.deepEqual(await f.inventory(), expected);
  assert.equal(
    (await f.calls()).filter((c) => c.step === "inventory").length,
    1,
  );
  assert.ok(completion.equals(await readFile(record)));
  assert.equal(await f.inspect(), database);
  await writeFile(f.paths.signature, Buffer.alloc(64, 1));
  await assert.rejects(f.inspect(), /completion record/i);
  await assert.rejects(f.inventory(), /completion record/i);
  await writeFile(f.paths.signature, Buffer.alloc(64));
  await rm(record);
  await assert.rejects(f.inspect(), /missing.*completion record/i);
});

test("a target replaced between reservation and import closure has no completion record", async (t) => {
  const f = await fixture(t, "replaced");
  await assert.rejects(f.restore(), /identity changed/i);
  assert.equal(
    (await readdir(f.dir)).some((name) => name.startsWith("restore-complete-")),
    false,
  );
});

test("prior completion evidence prevents a second creation attempt", async (t) => {
  const f = await fixture(t, "valid");
  await writeFile(join(f.dir, `restore-complete-${operation}.json`), "earlier");
  await assert.rejects(f.restore(), /completion record/i);
  assert.equal(
    (await f.calls()).some((c) => c.step === "admin"),
    false,
  );
});

test("an occupied target is preserved without import or role modification", async (t) => {
  const f = await fixture(t, "occupied");
  await assert.rejects(f.restore(), new RegExp(database));
  const calls = await f.calls();
  assert.equal(
    calls.some((c) => c.step === "import"),
    false,
  );
  const sql = calls
    .filter((c) => c.step === "admin")
    .map((c) => c.sql)
    .join("\n");
  assert.match(sql, /CREATE DATABASE/);
  assert.doesNotMatch(sql, /DROP DATABASE|ALTER ROLE|CREATE ROLE/);
});

test("an import failure seals its login and reports only the retained target", async (t) => {
  const f = await fixture(t, "failed");
  await assert.rejects(f.restore(), (err) => {
    assert.match(err.message, new RegExp(database));
    assert.doesNotMatch(err.message, /synthetic private archive/);
    return true;
  });
  const calls = await f.calls();
  assert.ok(calls.some((c) => c.step === "import"));
  assert.match(
    calls.at(-1).sql,
    new RegExp("ALTER ROLE " + database + " NOLOGIN"),
  );
  assert.doesNotMatch(calls.at(-1).sql, /DROP DATABASE/);
  assert.equal(calls.at(-1).db, "postgres");
});

test("failure to reserve a role never disables an existing login", async (t) => {
  const f = await fixture(t, "existing-role");
  await assert.rejects(f.restore(), new RegExp(database));
  const calls = await f.calls();
  assert.match(calls.at(-1).sql, /CREATE ROLE/);
  assert.equal(
    calls.some((c) => c.step === "import"),
    false,
  );
});

test("failure to confirm closure identifies the target and unconfirmed login", async (t) => {
  const f = await fixture(t, "unsealed");
  await assert.rejects(f.restore(), (err) => {
    assert.match(err.message, new RegExp(database));
    assert.match(err.message, /confirm.*login/i);
    return true;
  });
  assert.equal((await f.calls()).at(-1).db, "postgres");
});

test("cancellation during LOGIN waits for its acknowledgement before revoking privileges", async (t) => {
  const controller = new AbortController();
  const f = await fixture(t, "cancel-activation", controller.signal);
  const rejected = assert.rejects(f.restore(), new RegExp(database));
  const until = Date.now() + 5000;
  while (!(await f.calls()).some((c) => c.step === "activating")) {
    if (Date.now() > until) assert.fail("activation did not start");
    await delay(10);
  }
  controller.abort();
  await writeFile(join(f.dir, "ack"), "");
  await rejected;
  const calls = await f.calls();
  const ack = calls.findIndex((c) => c.step === "activated");
  assert.ok(ack > 0, "activation was acknowledged");
  assert.equal(
    calls.some((c) => c.step === "import"),
    false,
  );
  assert.match(
    calls[ack + 1].sql,
    new RegExp("ALTER ROLE " + database + " NOLOGIN"),
  );
});

test("partial role scope fails before database provisioning", async (t) => {
  const f = await fixture(t, "valid");
  await assert.rejects(
    f.restore({ principal: operation }),
    /scope|principal|application/i,
  );
  assert.equal(
    (await f.calls()).some((c) => c.step === "admin"),
    false,
  );
});

test("scoped capture uses the existing import window and only publishes after resealing", async (t) => {
  const scope = {
    principal: operation,
    application: "32ef3d3d-6afe-4caf-bf72-3fffb2ac2be2",
  };
  for (const scenario of ["valid", "bad-snapshot"]) {
    const f = await fixture(t, scenario);
    if (scenario === "valid") {
      assert.equal(await f.restore(scope), database);
      const record = JSON.parse(
        await readFile(
          join(f.dir, `restore-complete-${operation}.json`),
          "utf8",
        ),
      );
      assert.deepEqual(record.role_snapshot, {
        principal_id: scope.principal,
        application_id: scope.application,
        principal_revision: "0",
        policy_revision: "11",
        role_ids: [],
        principal_active: true,
        application_active: true,
        platform_administrator: false,
        role_capabilities: [],
      });
      assert.equal(record.version, 4);
      assert.deepEqual(record.inventory, inventory);
      assert.deepEqual((await f.inventory()).inventory, inventory);
      assert.equal(await f.inspect(), database);
    } else {
      await assert.rejects(f.restore(scope), /snapshot/);
      assert.equal(
        (await readdir(f.dir)).some((s) => s.startsWith("restore-complete-")),
        false,
      );
    }
    const steps = await f.calls();
    const sample = steps.findIndex((c) => c.step === "snapshot");
    const imported = steps.findIndex((c) => c.step === "import");
    assert.ok(imported >= 0 && imported < sample);
    assert.ok(
      steps
        .slice(sample + 1)
        .some((c) => c.sql?.includes("REVOKE CONNECT ON DATABASE")),
    );
  }
});

test("an unreadable inventory seals the login, withholds diagnostics and prevents publication", async (t) => {
  const f = await fixture(t, "bad-inventory");
  await assert.rejects(f.restore(), (err) => {
    assert.match(err.message, /Cannot confirm recovery inventory/);
    assert.doesNotMatch(err.message, /private/);
    return true;
  });
  const calls = await f.calls();
  assert.equal(calls.at(-2).step, "inventory");
  assert.match(calls.at(-1).sql, /REVOKE CONNECT ON DATABASE/);
  assert.equal(
    (await readdir(f.dir)).some((name) => name.startsWith("restore-complete-")),
    false,
  );
  await assert.rejects(f.inventory(), /missing.*completion record/i);
});

test("legacy inspection never invents zero counts or reopens a restored database", async (t) => {
  const f = await fixture(t, "valid");
  await f.restore();
  const path = join(f.dir, `restore-complete-${operation}.json`);
  const { inventory: counts, ...legacy } = JSON.parse(await readFile(path));
  assert.ok(counts);
  await chmod(path, 0o600);
  await writeFile(path, JSON.stringify({ ...legacy, version: 1 }) + "\n");
  await chmod(path, 0o400);
  assert.equal(await f.inspect(), database);
  await assert.rejects(f.inventory(), /no captured recovery inventory/i);
  assert.equal(
    (await f.calls()).filter((c) => c.step === "inventory").length,
    1,
  );
});

test("inventory accepts recovery files only through the managed environment", async () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../deployment.mjs", import.meta.url)),
      "recovery-inventory",
      "unexpected",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(
    result.stderr,
    /Select the stack and recovery input files via the environment/,
  );
});

async function invalidation(t) {
  const f = await fixture(t, "valid");
  await f.restore();
  const { completion_sha256 } = await f.inventory();
  const issued_at = Math.floor(Date.now() / 1000) - 10;
  const approval = {
    ...f.record,
    action: "darkhorse.recovery.invalidate-tokens.v1",
    completion_sha256,
    issued_at,
    expires_at: issued_at + 1800,
  };
  const invalidationApproval = join(f.dir, "approval");
  const invalidationSignature = join(f.dir, "signed");
  await writeFile(invalidationSignature, Buffer.alloc(64, 3));
  async function run(changes = {}, method = "invalidateTokens") {
    await writeFile(
      invalidationApproval,
      JSON.stringify({ ...approval, ...changes }) + "\n",
    );
    const operations =
      await import("../../lib/deployment-token-invalidation.mjs");
    const invalidate = operations[method];
    return invalidate(f.stack, {
      ...f.paths,
      invalidationApproval,
      invalidationSignature,
    });
  }
  const events = async () =>
    (await f.calls())
      .map((c) => c.step)
      .filter((s) => ["activate", "batch", "seal"].includes(s));
  const runSessions = (changes = {}) =>
    run({ action: sessionAction, ...changes }, "invalidateSessionsAndCodes");
  const runKeys = (changes = {}) =>
    run({ action: keyAction, ...changes }, "invalidatePersonalKeys");
  return {
    ...f,
    env: f.stack.env,
    run,
    runSessions,
    runKeys,
    runClients: (changes = {}) =>
      run({ action: clientAction, ...changes }, "invalidateClientSecrets"),
    runResources: (changes = {}) =>
      run(
        { action: resourceAction, ...changes },
        "invalidateResourceIntrospectionSecrets",
      ),
    events,
    approval,
  };
}

test("invalidation requires fresh proof for this completion before opening any writer", async (t) => {
  const f = await invalidation(t);
  for (const changes of [
    { completion_sha256: "00".repeat(32) },
    { issuer: "https://other.example" },
    { operation: f.record.deployment },
    { archive_sha256: "cc".repeat(32) },
    { deployment: operation },
    { expires_at: 1 },
    { expires_at: f.approval.issued_at + 86401 },
    { issued_at: f.approval.issued_at + 600 },
  ]) {
    await assert.rejects(f.run(changes), /approval/i);
  }
  assert.deepEqual(await f.events(), []);
  await writeFile(join(f.dir, "signed"), Buffer.alloc(65));
  await assert.rejects(f.run());
  assert.deepEqual(await f.events(), []);
});

test("a lost batch response is sealed and retry resumes without trusting partial results", async (t) => {
  const f = await invalidation(t);
  f.env.BATCH = "private unexpected";
  await assert.rejects(f.run(), /batch.*unconfirmed/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
  f.env.BATCH = "100|100|t";
  assert.equal((await f.run()).status, "pending");
  f.env.BATCH = "0|1|f";
  const receipt = await f.run();
  assert.deepEqual(receipt, {
    schema_version: 1,
    operation,
    completion_sha256: f.approval.completion_sha256,
    status: "complete",
  });
  assert.deepEqual(await f.run(), receipt);
  assert.deepEqual(
    await f.events(),
    Array(3).fill(["activate", "batch", "seal"]).flat(),
  );
  const { args } = (await f.calls()).find((c) => c.step === "batch");
  assert.equal(args[args.indexOf("-U") + 1], database);
  assert.equal(args[args.indexOf("-d") + 1], database);
  assert.ok(args.includes("65534:65534"));
  assert.ok(args.some((a) => a.includes("transaction_timeout=")));
  await assert.rejects(f.run({ completion_sha256: "ff".repeat(32) }));
});

test("unconfirmed closure leaves durable intent, blocks inspection and requires reauthorization to reseal", async (t) => {
  const f = await invalidation(t);
  f.env.NO_SEAL = "1";
  await assert.rejects(f.run(), /seal/i);
  await assert.rejects(f.inspect());
  await assert.rejects(f.run({ operation: f.record.deployment }));
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
  delete f.env.NO_SEAL;
  f.env.DENIED = "1";
  await assert.rejects(
    f.run(),
    (error) =>
      /batch.*unconfirmed/i.test(error.message) &&
      !error.message.includes("private"),
  );
  assert.deepEqual(await f.events(), [
    "activate",
    "batch",
    "seal",
    "seal",
    "activate",
    "batch",
    "seal",
  ]);
  assert.equal(await f.inspect(), database);
  delete f.env.DENIED;
  assert.equal((await f.run()).status, "complete");
});

test("a missing journal or writer without durable intent never authorizes a new attempt", async (t) => {
  const f = await invalidation(t);
  await writeFile(f.env.OPEN, "");
  await assert.rejects(f.run(), /journal/i);
  await rm(f.env.OPEN);
  const dir = (await readdir(f.dir)).find((name) =>
    name.startsWith("token-invalidation-"),
  );
  assert.ok(dir);
  await rm(join(f.dir, dir), { recursive: true });
  await assert.rejects(f.run(), /journal/i);
  assert.deepEqual(await f.events(), []);
});

test("a verifier response cannot change the signed purpose or extend the approved window", async (t) => {
  const f = await invalidation(t);
  await assert.rejects(
    f.run({ action: "darkhorse.recovery.begin.v1" }),
    /approval/i,
  );
  f.env.WIDEN = "1";
  await assert.rejects(f.run(), /approval/i);
  assert.deepEqual(await f.events(), []);
});

test("opening the writer requires database time checks around the grant, closure never depends on time", async (t) => {
  const f = await invalidation(t);
  await f.run();
  const sql = (await f.calls())
    .filter((c) => c.step === "admin" && c.sql.includes("recovery writer"))
    .map((c) => c.sql);
  assert.equal(sql.length, 2);
  const [before, after] = sql[0].split(" LOGIN;");
  for (const part of [before, after]) {
    assert.match(part, /clock_timestamp/);
    assert.ok(part.includes(String(f.approval.issued_at)));
    assert.ok(part.includes(String(f.approval.expires_at)));
  }
  assert.ok(after.indexOf("clock_timestamp") < after.indexOf("COMMIT;"));
  assert.doesNotMatch(sql[1], /clock_timestamp/);
});

const sessionAction = "darkhorse.recovery.invalidate-sessions-codes.v1";

test("session and code approval cannot substitute for token approval in either direction", async (t) => {
  const f = await invalidation(t);
  await assert.rejects(f.run({ action: sessionAction }), /approval/i);
  for (const changes of [
    { action: f.approval.action },
    { completion_sha256: "bb".repeat(32) },
    { expires_at: 1 },
    { expires_at: f.approval.issued_at + 86401 },
  ])
    await assert.rejects(f.runSessions(changes), /approval/i);
  f.env.WIDEN = "1";
  await assert.rejects(f.runSessions(), /approval/i);
  assert.deepEqual(await f.events(), []);
});

test("session and code batches recover from ambiguous replies independently of tokens", async (t) => {
  const f = await invalidation(t);
  f.env.BATCH = "unexpected";
  await assert.rejects(f.runSessions(), /batch.*unconfirmed/i);
  f.env.BATCH = "0|100|t";
  const receipt = {
    schema_version: 1,
    operation,
    completion_sha256: f.approval.completion_sha256,
    status: "pending",
    action: sessionAction,
  };
  assert.deepEqual(await f.runSessions(), receipt);
  f.env.BATCH = "0|1|f";
  const complete = { ...receipt, status: "complete" };
  assert.deepEqual(await f.runSessions(), complete);
  assert.deepEqual(await f.runSessions(), complete);
  await assert.rejects(f.runSessions({ expires_at: 1 }), /approval/i);
  assert.deepEqual(
    await f.events(),
    Array(3).fill(["activate", "batch", "seal"]).flat(),
  );
  assert.equal((await f.run()).status, "complete");
  const calls = await f.calls();
  const batches = calls.filter((c) => c.step === "batch");
  assert.deepEqual(
    batches.map((c) => c.sessions),
    [true, true, true, false],
  );
  assert.deepEqual(
    calls.filter((c) => c.step === "approval").map((c) => c.sessions),
    [true, true, true, true, true, false],
  );
  for (const { args } of batches) {
    assert.equal(args[args.indexOf("-U") + 1], database);
    assert.equal(args[args.indexOf("-d") + 1], database);
    assert.ok(args.includes("65534:65534"));
  }
});

test("session and code interruption requires reauthorization before resealing the writer", async (t) => {
  const f = await invalidation(t);
  f.env.NO_SEAL = "1";
  await assert.rejects(f.runSessions(), /seal/i);
  delete f.env.NO_SEAL;
  await assert.rejects(f.inspect());
  await assert.rejects(f.run(), /journal/i);
  await assert.rejects(f.runSessions({ expires_at: 1 }), /approval/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
  assert.equal(
    (await f.runSessions({ issued_at: f.approval.issued_at + 1 })).status,
    "complete",
  );
  assert.deepEqual(await f.events(), [
    "activate",
    "batch",
    "seal",
    "seal",
    "activate",
    "batch",
    "seal",
  ]);
  assert.equal(await f.inspect(), database);
});

test("session and code journal cannot be reconstructed or replaced with completed token markers", async (t) => {
  const f = await invalidation(t);
  await f.run();
  const names = await readdir(f.dir);
  const journal = (prefix) =>
    join(
      f.dir,
      names.find((name) => name.startsWith(prefix)),
    );
  const sessions = journal("session-code-invalidation-");
  await rm(sessions, { recursive: true });
  await assert.rejects(f.runSessions(), /journal/i);
  await rename(journal("token-invalidation-"), sessions);
  await assert.rejects(f.runSessions(), /journal/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
});

test("two pending actions close any interrupted login before opening a fresh scoped batch", async (t) => {
  const f = await invalidation(t);
  f.env.BATCH = "100|1|t";
  assert.equal((await f.runSessions()).status, "pending");
  f.env.NO_SEAL = "1";
  await assert.rejects(f.run(), /seal/i);
  delete f.env.NO_SEAL;
  await assert.rejects(
    f.runSessions({ action: f.approval.action }),
    /approval/i,
  );
  assert.deepEqual(
    await f.events(),
    Array(2).fill(["activate", "batch", "seal"]).flat(),
  );
  f.env.BATCH = "0|0|f";
  assert.equal((await f.runSessions()).status, "complete");
  assert.deepEqual((await f.events()).slice(6), [
    "seal",
    "activate",
    "batch",
    "seal",
  ]);
  assert.equal((await f.run()).status, "complete");
  const batches = (await f.calls()).filter((c) => c.step === "batch");
  assert.deepEqual(
    batches.map((c) => c.sessions),
    [true, false, true, false],
  );
});

test("session and code command names both actions and rejects positional proof", () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../deployment.mjs", import.meta.url)),
      "recovery-invalidate-sessions-codes",
      "unexpected",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(
    result.stderr,
    /Select the stack and recovery input files via the environment/,
  );
});

const keyAction = "darkhorse.recovery.invalidate-personal-keys.v1";

test("personal key authorization rejects other approvals and cannot approve any other action", async (t) => {
  const f = await invalidation(t);
  for (const action of [f.approval.action, sessionAction])
    await assert.rejects(f.runKeys({ action }), /approval/i);
  for (const run of [f.run, f.runSessions])
    await assert.rejects(run({ action: keyAction }), /approval/i);
  for (const changes of [
    { completion_sha256: "ab".repeat(32) },
    { issuer: "https://other.example" },
    { expires_at: 1 },
    { expires_at: f.approval.issued_at + 86401 },
  ])
    await assert.rejects(f.runKeys(changes), /approval/i);
  f.env.WIDEN = "1";
  await assert.rejects(f.runKeys(), /approval/i);
  assert.deepEqual(await f.events(), []);
});

test("personal keys have an independent restart cursor and require verified proof even after completion", async (t) => {
  const f = await invalidation(t);
  const receipt = {
    schema_version: 1,
    operation,
    completion_sha256: f.approval.completion_sha256,
    status: "pending",
    action: keyAction,
  };
  f.env.BATCH = "100|t";
  assert.deepEqual(await f.runKeys(), receipt);
  for (const batch of ["private data", "2|t", "0|100|f", "101|f"]) {
    f.env.BATCH = batch;
    await assert.rejects(f.runKeys(), /batch.*unconfirmed/i);
  }
  delete f.env.BATCH;
  const complete = { ...receipt, status: "complete" };
  assert.deepEqual(
    await f.runKeys({ issued_at: f.approval.issued_at + 1 }),
    complete,
  );
  assert.deepEqual(await f.runKeys(), complete);
  await assert.rejects(f.runKeys({ expires_at: 1 }), /approval/i);
  assert.deepEqual(
    await f.events(),
    Array(6).fill(["activate", "batch", "seal"]).flat(),
  );
  const calls = await f.calls();
  assert.equal(calls.filter((c) => c.step === "approval" && c.keys).length, 8);
  for (const batch of calls.filter((c) => c.step === "batch")) {
    assert.ok(batch.keys && !batch.sessions);
    assert.ok(batch.args.includes("65534:65534"));
    assert.equal(batch.args[batch.args.indexOf("-d") + 1], database);
    assert.equal(batch.args[batch.args.indexOf("-U") + 1], database);
  }
  assert.equal((await f.run()).status, "complete");
  assert.equal((await f.runSessions()).status, "complete");
  assert.equal((await f.events()).length, 24);
});

test("personal key recovery denies missing or substituted journals", async (t) => {
  const f = await invalidation(t);
  await f.runSessions();
  const names = await readdir(f.dir);
  const journal = (prefix) =>
    join(
      f.dir,
      names.find((n) => n.startsWith(prefix)),
    );
  assert.ok(names.some((n) => n.startsWith("personal-key-invalidation-")));
  const keys = journal("personal-key-invalidation-");
  await rm(keys, { recursive: true });
  await assert.rejects(f.runKeys(), /journal/i);
  await rename(journal("session-code-invalidation-"), keys);
  await assert.rejects(f.runKeys(), /journal/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
});

test("personal key interrupted login must be resealed before the next authorized write", async (t) => {
  const f = await invalidation(t);
  f.env.NO_SEAL = "1";
  await assert.rejects(f.runKeys(), /seal/i);
  delete f.env.NO_SEAL;
  await assert.rejects(f.inspect());
  await assert.rejects(f.run(), /journal/i);
  await assert.rejects(f.runSessions(), /journal/i);
  await assert.rejects(f.runKeys({ expires_at: 1 }), /approval/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
  assert.equal((await f.runKeys()).status, "complete");
  assert.deepEqual((await f.events()).slice(3), [
    "seal",
    "activate",
    "batch",
    "seal",
  ]);
  assert.equal(await f.inspect(), database);
});

const clientAction = "darkhorse.recovery.invalidate-client-secrets.v1";
const resourceAction =
  "darkhorse.recovery.invalidate-resource-introspection-secrets.v1";

test("secret approvals cannot be exchanged, extended, rebound or used for unrelated operations", async (t) => {
  const f = await invalidation(t);
  const clients = f.runClients,
    resources = f.runResources;
  for (const [run, other] of [
    [clients, resourceAction],
    [resources, clientAction],
  ]) {
    for (const changes of [
      { action: other },
      { action: f.approval.action },
      { action: keyAction },
      { action: sessionAction },
      { expires_at: 1 },
      { completion_sha256: "ab".repeat(32) },
      { operation: f.record.deployment },
    ])
      await assert.rejects(run(changes), /approval/i);
    f.env.WIDEN = "1";
    await assert.rejects(run(), /approval/i);
    delete f.env.WIDEN;
  }
  for (const run of [f.run, f.runKeys, f.runSessions]) {
    for (const action of [clientAction, resourceAction])
      await assert.rejects(run({ action }), /approval/i);
  }
  assert.deepEqual(await f.events(), []);
});

test("secret batches resume independently in either order and reject unconfirmed replies", async (t) => {
  const f = await invalidation(t);
  const receipt = (action, status) => ({
    schema_version: 1,
    operation,
    completion_sha256: f.approval.completion_sha256,
    status,
    action,
  });
  f.env.BATCH = "100|t";
  assert.deepEqual(await f.runResources(), receipt(resourceAction, "pending"));
  assert.deepEqual(await f.runClients(), receipt(clientAction, "pending"));
  f.env.BATCH = "1|1|f";
  await assert.rejects(f.runResources(), /batch.*unconfirmed/i);
  f.env.BATCH = "99|t";
  await assert.rejects(f.runClients(), /batch.*unconfirmed/i);
  f.env.BATCH = "0|f";
  assert.deepEqual(
    await f.runClients({ issued_at: f.approval.issued_at + 1 }),
    receipt(clientAction, "complete"),
  );
  assert.deepEqual(await f.runResources(), receipt(resourceAction, "complete"));
  assert.deepEqual(await f.runClients(), receipt(clientAction, "complete"));
  assert.deepEqual(await f.runResources(), receipt(resourceAction, "complete"));
  await assert.rejects(f.runResources({ expires_at: 1 }), /approval/i);
  await assert.rejects(f.runClients({ expires_at: 1 }), /approval/i);
  const calls = await f.calls();
  const client = "oauth_client_secrets",
    resource = "resource_introspection_secrets";
  const batches = calls.filter((c) => c.step === "batch");
  assert.deepEqual(
    batches.map((c) => c.target),
    [resource, client, resource, client, client, resource],
  );
  const verifiers = calls
    .filter((c) => c.step === "approval")
    .map((c) => c.verifier);
  const cv = "verify-client-secret-invalidation",
    rv = "verify-resource-secret-invalidation";
  assert.deepEqual(verifiers, [rv, cv, rv, cv, cv, rv, cv, rv, rv, cv]);
  for (const { args } of batches) {
    assert.ok(args.includes("65534:65534"));
    assert.equal(args[args.indexOf("-d") + 1], database);
    assert.equal(args[args.indexOf("-U") + 1], database);
  }
  assert.deepEqual(
    await f.events(),
    Array(6).fill(["activate", "batch", "seal"]).flat(),
  );
});

test("secret journals reject removal and substitution of another scope's completion", async (t) => {
  const f = await invalidation(t);
  await f.runClients();
  const names = await readdir(f.dir);
  const journal = (prefix) =>
    join(
      f.dir,
      names.find((n) => n.startsWith(prefix)),
    );
  const target = journal("resource-secret-invalidation-");
  await rm(target, { recursive: true });
  await assert.rejects(f.runResources(), /journal/i);
  await rename(journal("client-secret-invalidation-"), target);
  await assert.rejects(f.runResources(), /journal/i);
  await assert.rejects(f.runClients(), /journal/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
});

test("interrupted secret writer requires a pending journal and renewed authorization before closing", async (t) => {
  const f = await invalidation(t);
  f.env.NO_SEAL = "1";
  await assert.rejects(f.runClients(), /seal/i);
  delete f.env.NO_SEAL;
  await assert.rejects(f.inspect());
  await assert.rejects(f.runResources(), /journal/i);
  await assert.rejects(f.runClients({ expires_at: 1 }), /approval/i);
  assert.deepEqual(await f.events(), ["activate", "batch", "seal"]);
  assert.equal((await f.runClients()).status, "complete");
  assert.deepEqual((await f.events()).slice(3), [
    "seal",
    "activate",
    "batch",
    "seal",
  ]);
  assert.equal(await f.inspect(), database);
});

test("two pending secret actions always seal an interrupted login before a fresh scoped grant", async (t) => {
  const f = await invalidation(t);
  f.env.BATCH = "100|t";
  assert.equal((await f.runResources()).status, "pending");
  f.env.NO_SEAL = "1";
  await assert.rejects(f.runClients(), /seal/i);
  delete f.env.NO_SEAL;
  await assert.rejects(f.inspect());
  await assert.rejects(f.runResources({ action: clientAction }), /approval/i);
  await assert.rejects(f.runClients({ action: resourceAction }), /approval/i);
  assert.deepEqual(
    await f.events(),
    Array(2).fill(["activate", "batch", "seal"]).flat(),
  );
  f.env.BATCH = "0|f";
  assert.equal((await f.runResources()).status, "complete");
  assert.deepEqual((await f.events()).slice(6), [
    "seal",
    "activate",
    "batch",
    "seal",
  ]);
  assert.equal((await f.runClients()).status, "complete");
  assert.deepEqual(
    (await f.calls()).filter((c) => c.step === "batch").map((c) => c.target),
    [
      "resource_introspection_secrets",
      "oauth_client_secrets",
      "resource_introspection_secrets",
      "oauth_client_secrets",
    ],
  );
  assert.equal(await f.inspect(), database);
});
