import { catalogCommands } from "./lib/catalog-command-test.mjs";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { run } from "./lib/command.mjs";
import {
  setupStack,
  stackDirectory,
  loadStack,
} from "./lib/deployment-state.mjs";
import {
  compose,
  operator,
  migrate,
  check,
  backup,
  stopped,
} from "./lib/deployment-operations.mjs";
import {
  assertLogoutArchive,
  assertLogoutRestore,
} from "./lib/logout-restore-snapshot.mjs";
import {
  logoutRestoreFixture,
  readLogoutSnapshot,
  assertQuarantinedLogoutHistory,
} from "./lib/logout-restore-fixture.mjs";
import { requireQuarantine } from "./lib/restore-quarantine-fixture.mjs";
import { seedRecoveryRoles } from "./lib/recovery-test-roles.mjs";
import { recoveryPersonalKeyFixture } from "./lib/recovery-test-personal-keys.mjs";
import { seedRecoverySecrets } from "./lib/recovery-test-secrets.mjs";
import { recoverySessionCodeFixture } from "./lib/recovery-test-sessions-codes.mjs";
import { recoveryTokenFixture } from "./lib/recovery-test-tokens.mjs";
import {
  checkReplacedRestore,
  qualifyRestore,
  restoreProbe,
} from "./lib/recovery-test-restore.mjs";
import {
  admitRecoveryFixture,
  checkServingRecoveryLock,
  enrollRecoveryFixture,
} from "./lib/recovery-test.mjs";
import {
  accountCommand,
  accountResult,
  directoryPage,
  lostComposeAccountResponse,
} from "./lib/container-account-test.mjs";
import { killComposeAccountMutationDuringAudit } from "./lib/compose-account-termination-test.mjs";
import { httpsCall } from "./lib/deployment-client.mjs";
import { validateIdToken, validateCallback } from "./lib/reference-client.mjs";
import { arrivalPlan, arrivalSummary } from "./lib/benchmark-arrival-model.mjs";
import { runArrivals } from "./lib/benchmark-arrival-load.mjs";
import { operatorFixture } from "./lib/benchmark-operator-fixture.mjs";
import { operatorOperations } from "./lib/benchmark-operator-model.mjs";
import { runBenchmarkCommand } from "./lib/benchmark-command.mjs";
import {
  composeHttpAvailabilityResponseClass,
  composeHttpAvailabilityResponseClasses,
  composeHttpStatusCounts,
  composeOperatorMeasurement,
} from "./lib/compose-operator-measurement.mjs";
import { composeOperatorProfile } from "./lib/compose-operator-plan.mjs";
import { parseComposeOperatorProfileLine } from "./lib/compose-operator-profile.mjs";
process.chdir(resolve(import.meta.dirname, ".."));
const name = `verify-${randomBytes(6).toString("hex")}`;
let stack;
const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => abort.abort());
const command = (name, args, options = {}) =>
  run(name, args, { signal: abort.signal, ...options });
async function port() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const value = server.address().port;
  await new Promise((r) => server.close(r));
  return value;
}
const captured = { capture: true };
async function sql(statement, acceptFailure = false, database = "darkhorse") {
  if (database !== "darkhorse") requireQuarantine(database);
  const result = await compose(
    stack,
    [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "postgres",
      "-d",
      database,
      "-At",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    { input: statement, capture: true, acceptFailure: true },
  );
  if (result.code !== 0 && !acceptFailure) {
    const diagnostic = result.stderr
      .split("\n")
      .find((line) => line.startsWith("ERROR:"))
      ?.replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, "[email]")
      .replace(/\b[a-fA-F0-9-]{32,}\b/g, "[identifier]")
      .slice(0, 400);
    throw new Error(
      `Compose SQL fixture failed (${result.code})${diagnostic ? `: ${diagnostic}` : "."}`,
    );
  }
  return result;
}
async function query(statement, database) {
  return (await sql(statement, false, database)).stdout.trim();
}
async function operation(command, args = [], options = {}) {
  return operator(stack, command, args, { ...captured, ...options });
}
async function fixtureRecovery() {
  const state = JSON.parse((await operation("limiter-fence")).stdout);
  assert.ok(state.not_before_ms - state.database_ms >= 903000);
  assert.notEqual(
    (await operation("limiter-activate", [], { acceptFailure: true })).code,
    0,
  );
  // Only this disposable database's clock fixture advances; published commands retain the full wait.
  await sql(
    "ALTER TABLE limiter_authority DISABLE TRIGGER limiter_authority_transition; UPDATE limiter_authority SET not_before_ms=0; ALTER TABLE limiter_authority ENABLE TRIGGER limiter_authority_transition;",
  );
  const activated = (await operation("limiter-activate")).stdout;
  const id = /Correlation: ([a-f0-9-]{36})/.exec(activated)?.[1];
  assert.ok(id);
  const inspected = await run(
    "make",
    ["--no-print-directory", "--silent", "stack-limiter-inspect"],
    {
      env: { ...stack.env, STACK: stack.settings.name, OPERATION_ID: id },
      capture: true,
    },
  );
  const record = JSON.parse(inspected.stdout);
  assert.equal(record.recorded_outcome, "activated");
  assert.equal(record.database_role, "darkhorse_operator");
  assert.equal(record.same_generation, true);
}
async function prepare() {
  const config = JSON.parse(
    (await compose(stack, ["config", "--format", "json"], captured)).stdout,
  );
  assert.deepEqual(
    Object.keys(config.services).filter(
      (k) => config.services[k].ports?.length,
    ),
    ["edge"],
  );
  assert.ok(
    config.networks.database.internal &&
      config.networks.cache.internal &&
      config.networks.limiter.internal,
  );
  assert.equal(config.services.api.user, "10001:10001");
  assert.ok(config.services.api.read_only);
  assert.ok(
    !config.services.api.secrets.some((s) =>
      /owner|operator|admin/.test(s.source),
    ),
  );
  const operations = JSON.parse(
    (
      await compose(
        stack,
        ["--profile", "operations", "config", "--format", "json"],
        captured,
      )
    ).stdout,
  ).services;
  for (const service of Object.values(operations))
    assert.deepEqual(service.logging, {
      driver: "json-file",
      options: { "max-size": "10m", "max-file": "2" },
    });
  assert.deepEqual(operations.api.command, ["serve-managed"]);
  for (const name of ["recovery", "recovery-verify"]) {
    assert.equal(operations[name].network_mode, "none");
    assert.deepEqual(operations[name].secrets ?? [], []);
    assert.equal(operations[name].read_only, true);
    assert.equal(operations[name].volumes.length, 1);
  }
  for (const name of [
    "api",
    "account",
    "migrator",
    "operator",
    "recovery",
    "recovery-verify",
  ]) {
    const [mount] = operations[name].volumes;
    assert.equal(mount.target, "/run/darkhorse-recovery");
    assert.equal(mount.source, join(stack.directory, "recovery"));
    assert.equal(Boolean(mount.read_only), name !== "recovery");
  }
  assert.deepEqual(operations.migrator.secrets.map((s) => s.source).sort(), [
    "ca",
    "owner_db",
  ]);
  assert.deepEqual(Object.keys(operations.migrator.networks), ["database"]);
  assert.ok(
    !operations.operator.secrets.some((s) => /owner|runtime/.test(s.source)),
  );
  assert.ok(
    operations.operator.secrets.some((s) => s.source === "operator_db"),
  );
  assert.deepEqual(operations.account.secrets.map((s) => s.source).sort(), [
    "ca",
    "cache_url",
    "limiter_url",
    "login_key",
    "runtime_db",
  ]);
  assert.deepEqual(Object.keys(operations.account.networks).sort(), [
    "database",
    "limiter",
  ]);
  assert.equal(operations.account.user, "10001:10001");
  assert.ok(operations.account.read_only);
  assert.equal(
    operations.account.environment.DARKHORSE_DATABASE_POOL_SIZE,
    "2",
  );
  await compose(
    stack,
    [
      "up",
      "--detach",
      "--wait",
      "--wait-timeout",
      "90",
      "postgres",
      "cache",
      "limiter",
    ],
    captured,
  );
  const postgresId = (
    await compose(stack, ["ps", "-q", "postgres"], captured)
  ).stdout.trim();
  assert.match(postgresId, /^[a-f0-9]{64}$/);
  const [postgresContainer] = JSON.parse(
    (
      await command("docker", ["inspect", postgresId], {
        ...captured,
        signal: abort.signal,
      })
    ).stdout,
  );
  assert.deepEqual(
    postgresContainer.Mounts.filter((mount) => mount.Type === "volume").map(
      (mount) => mount.Destination,
    ),
    ["/data/db"],
    "PostgreSQL should retain only its explicitly named data volume",
  );
  assert.deepEqual(
    Object.keys(postgresContainer.HostConfig.Tmpfs).sort(),
    [
      "/backrestrepo",
      "/pgconf",
      "/pgdata",
      "/pgwal",
      "/run/darkhorse",
      "/sshd",
    ].sort(),
    "unused Percona volume paths should use tmpfs mounts",
  );
  console.log("Compose fixture: private dependencies started.");
  await migrate(stack);
  console.log("Compose fixture: schema and runtime grants ready.");
  const migrationId = (
    await sql(
      "SELECT operation_id FROM darkhorse_migration_v1.intents ORDER BY prepared_ms DESC LIMIT 1",
    )
  ).stdout.trim();
  const migrationRecord = JSON.parse(
    (
      await run(
        "make",
        ["--no-print-directory", "--silent", "stack-migration-inspect"],
        {
          env: {
            ...stack.env,
            STACK: stack.settings.name,
            OPERATION_ID: migrationId,
          },
          capture: true,
        },
      )
    ).stdout,
  );
  assert.equal(migrationRecord.recorded_outcome, "completed");
  assert.equal(migrationRecord.database_role, "darkhorse_owner");
  assert.ok(
    migrationRecord.steps.every(
      (v) => v.current_matches && v.completed_ms !== null,
    ),
  );
  assert.notEqual(
    (
      await compose(
        stack,
        [
          "run",
          "--rm",
          "--no-deps",
          "-T",
          "operator",
          "operator",
          "migrate",
          "inspect",
          migrationId,
        ],
        { ...captured, acceptFailure: true },
      )
    ).code,
    0,
  );

  const permissions = (
    await sql(
      "SELECT has_schema_privilege('darkhorse_runtime','public','CREATE'),has_table_privilege('darkhorse_runtime','platform_administrators','INSERT'),has_table_privilege('darkhorse_runtime','signing_keys','INSERT'),has_table_privilege('darkhorse_runtime','limiter_authority','UPDATE'),rolsuper,rolcreaterole FROM pg_roles WHERE rolname='darkhorse_runtime';",
    )
  ).stdout.trim();
  assert.equal(permissions, "f|f|f|f|f|f");
  assert.notEqual(
    (
      await compose(
        stack,
        ["run", "--rm", "--no-deps", "-T", "operator", "--yes", "migrate"],
        { ...captured, acceptFailure: true },
      )
    ).code,
    0,
  );
  const password = randomBytes(24).toString("base64url");
  const boot = await operation("bootstrap", ["--stdin"], {
    input: JSON.stringify({
      email: "compose@example.com",
      first_name: "Compose",
      last_name: "Test",
      password,
    }),
  });
  const principal = boot.stdout.match(/[a-f0-9-]{36}/)[0];
  const stage = JSON.parse((await operation("signing-generate", ["0"])).stdout);
  const inspectedSigning = await run(
    "make",
    ["--no-print-directory", "--silent", "stack-signing-inspect"],
    {
      env: {
        ...stack.env,
        STACK: stack.settings.name,
        OPERATION_ID: stage.operation_id,
      },
      capture: true,
    },
  );
  const signingRecord = JSON.parse(inspectedSigning.stdout);
  assert.equal(signingRecord.recorded_outcome, "completed");
  assert.equal(signingRecord.database_role, "darkhorse_operator");
  assert.equal(signingRecord.current_phase, "staged");
  assert.notEqual(
    (
      await operation("signing-activate", [stage.kid, "1"], {
        acceptFailure: true,
      })
    ).code,
    0,
  );
  // Reuse the explicit disposable signing publication fixture used by the provider suite.
  await sql(
    "ALTER TABLE signing_keys DISABLE TRIGGER signing_transition; UPDATE signing_keys SET created_ms=created_ms-60001; ALTER TABLE signing_keys ENABLE TRIGGER signing_transition;",
  );
  await operation("signing-activate", [stage.kid, "1"]);
  await fixtureRecovery();
  console.log(
    "Compose fixture: administrator, signing and waited-recovery contracts exercised.",
  );
  return { principal, password };
}
async function transport(origin, ca) {
  const portal = await httpsCall(origin, ca, "/");
  assert.equal(portal.status, 200);
  assert.match(portal.text, /<!doctype html>/i);
  assert.notEqual(
    (
      await httpsCall(origin, ca, "/.well-known/openid-configuration", {
        headers: { host: "api:3001" },
      })
    ).status,
    200,
  );
  await assert.rejects(migrate(stack), /Stop the application/);
  await assert.rejects(backup(stack), /Stop the application/);
  await assert.rejects(httpsCall(origin, undefined, "/health/live"));
  await assert.rejects(
    httpsCall(origin, ca, "/health/live", { servername: "wrong.example" }),
  );
  const inside = await compose(
    stack,
    [
      "exec",
      "-T",
      "edge",
      "curl",
      "--fail",
      "--silent",
      "--show-error",
      "--max-time",
      "5",
      "--cacert",
      "/run/secrets/ca",
      `${origin}/.well-known/openid-configuration`,
    ],
    captured,
  );
  assert.equal(JSON.parse(inside.stdout).issuer, origin);
  const apiId = (
    await compose(stack, ["ps", "-q", "api"], captured)
  ).stdout.trim();
  const inspection = JSON.parse(
    (await command("docker", ["inspect", apiId], captured)).stdout,
  )[0];
  for (const value of inspection.Config.Env)
    assert.ok(
      !/postgres:\/\/|rediss:\/\/|[a-f0-9]{64}$/.test(value),
      "Container environment must contain paths, not credentials",
    );
  for (const args of [
    ["migrate"],
    ["limiter-fence"],
    ["signing-generate", "2"],
  ])
    assert.notEqual(
      (
        await compose(
          stack,
          ["exec", "-T", "api", "darkhorse-server", "--yes", ...args],
          { ...captured, acceptFailure: true },
        )
      ).code,
      0,
    );
  await compose(
    stack,
    [
      "exec",
      "-T",
      "api",
      "sh",
      "-c",
      "test ! -e /run/secrets/owner_db && test ! -e /run/secrets/operator_db && test ! -e /run/secrets/limiter_admin_url && test ! -e /app/context && test ! -e /app/.context",
    ],
    captured,
  );
}
async function sso(origin, ca, principal, password, refreshTokens) {
  const http = (path, options = {}) => httpsCall(origin, ca, path, options);
  let cookie = "";
  const browser = async (path, body) => {
    const r = await http(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        origin,
        "x-darkhorse-csrf": "1",
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const value of r.headers["set-cookie"] ?? []) {
      const pair = value.split(";")[0];
      const key = pair.split("=")[0];
      cookie = [
        ...cookie.split("; ").filter((c) => c && !c.startsWith(`${key}=`)),
        ...(pair.slice(key.length + 1) ? [pair] : []),
      ].join("; ");
    }
    return { ...r, body: r.text.startsWith("{") ? JSON.parse(r.text) : null };
  };
  const login = await browser("/api/auth/login", {
    email: "compose@example.com",
    password,
  });
  assert.equal(login.status, 200, "login HTTP status");
  assert.ok(
    login.headers["set-cookie"].some(
      (c) => c.includes("Secure") && c.includes("HttpOnly"),
    ),
  );
  const app = await browser("/api/admin/registration", {
    operation: "create_application",
    application: { name: "Compose client", owner_id: principal, active: true },
  });
  assert.equal(app.status, 200, "app HTTP status");
  const client = await browser("/api/admin/registration", {
    operation: "create_client",
    application_id: app.body.record.id,
    client: {
      name: "Compose client",
      active: true,
      refresh_tokens: refreshTokens || undefined,
      redirect_uris: [`${origin}/callback`],
      resource_ids: [],
      scope_ids: [],
      token_endpoint_auth_method: "client_secret_basic",
    },
  });
  assert.equal(client.status, 200, "client HTTP status");
  const verifier = randomBytes(32).toString("base64url");
  const expected = {
    issuer: origin,
    client: client.body.record.id,
    subject: principal,
    nonce: randomBytes(24).toString("base64url"),
    state: "compose-state",
    redirect: `${origin}/callback`,
  };
  const query = new URLSearchParams({
    client_id: expected.client,
    response_type: "code",
    redirect_uri: expected.redirect,
    scope: "openid",
    nonce: expected.nonce,
    state: expected.state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const started = await browser(`/authorize?${query}`);
  assert.equal(started.status, 303);
  const reference = new URL(started.headers.location, origin).searchParams.get(
    "request",
  );
  assert.match(reference, /^[0-9a-f]{64}$/);
  const pending = (await browser(`/api/authorization?request=${reference}`))
    .body;
  const decision = await browser(
    `/api/authorization/decision?request=${reference}`,
    {
      request_id: pending.request_id,
      decision: "approve",
    },
  );
  assert.equal(decision.status, 200, "decision HTTP status");
  const code = validateCallback(decision.body.redirect, expected);
  const authorization = `Basic ${Buffer.from(`${encodeURIComponent(expected.client)}:${encodeURIComponent(client.body.client_secret)}`).toString("base64")}`;
  const issued = await http("/token", {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: expected.redirect,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(issued.status, 200, "issued HTTP status");
  const tokens = JSON.parse(issued.text);
  assert.match(tokens.access_token, /^da_[a-f0-9]{64}$/);
  if (refreshTokens)
    assert.ok(
      /^dr_[a-f0-9]{64}$/.test(tokens.refresh_token),
      "SSO must issue a refresh token for recovery",
    );
  const jwks = JSON.parse((await http("/jwks")).text);
  validateIdToken(tokens.id_token, jwks.keys, {
    ...expected,
    now: Math.floor(Date.now() / 1000),
  });
  const introspect = () =>
    http("/introspect", {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: tokens.access_token }).toString(),
    });
  assert.equal(JSON.parse((await introspect()).text).active, true);
  assert.equal(
    (
      await http("/userinfo", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      })
    ).status,
    200,
    "UserInfo HTTP status",
  );
  console.log(
    "Canonical host/container TLS, runtime privilege denials and real OIDC exchange passed.",
  );
  const loginProbe = () =>
    http("/api/auth/login", {
      method: "POST",
      headers: {
        origin,
        "x-darkhorse-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "compose@example.com", password }),
    });
  return {
    introspect,
    loginProbe,
    http,
    benchmarkApplication: {
      identity: { application_id: app.body.record.id },
      client: client.body.record.id,
    },
  };
}
async function outages({ introspect, loginProbe, http }) {
  await compose(stack, ["stop", "cache"], captured);
  assert.equal((await loginProbe()).status, 200);
  assert.equal(JSON.parse((await introspect()).text).active, true);
  await compose(stack, ["start", "cache"], captured);
  await compose(stack, ["restart", "limiter"], captured);
  assert.equal((await loginProbe()).status, 503);
  await fixtureRecovery();
  assert.equal((await loginProbe()).status, 200);
  await compose(stack, ["stop", "postgres"], captured);
  assert.equal((await http("/health/live")).status, 200);
  assert.equal((await introspect()).status, 503);
  await compose(stack, ["up", "--detach", "--wait", "postgres"], captured);
  assert.equal(JSON.parse((await introspect()).text).active, true);
  await compose(stack, ["restart", "api"], captured);
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      if ((await http("/health/live")).status === 200) break;
    } catch {}
    await delay(250, undefined, { signal: abort.signal });
  }
  assert.equal(JSON.parse((await introspect()).text).active, true);
  assert.equal(
    (await sql("SELECT count(*) FROM principals;")).stdout.trim(),
    "1",
  );
}
async function accounts(user) {
  await fixtureRecovery();
  const input = {
    email: "compose@example.com",
    password: user.password,
    reason: "Verify container account commands",
  };
  const settings = { STACK: name, ACCOUNT_ID: user.principal };
  const exec = (extra = {}, auth = input) =>
    accountCommand(command, "compose-exec", { ...settings, ...extra }, auth);
  await runningAccountChecks(exec, user, input);
  await catalogCommands(
    command,
    "stack-catalog-exec",
    { STACK: name },
    sql,
    user.principal,
    user.password,
  );
  await fixtureRecovery();
  await lostComposeAccountResponse(command, { STACK: name }, input, sql);
  await fixtureRecovery();
  await killComposeAccountMutationDuringAudit({
    compose,
    sql,
    stack,
    settings: { STACK: name },
    auth: input,
    signal: abort.signal,
  });
  await stoppedAccountChecks(settings, input, exec);
  console.log(
    "Account and catalog launchers: runtime authentication, confirmation/revision/invariant failures, limiter refusal, lost-response reconciliation, container-termination rollback, running-container catalog reads and stopped-HTTP one-shot commands passed.",
  );
}
async function runningAccountChecks(exec, user, input) {
  const shown = accountResult(await exec(), 0);
  assert.equal(shown.id, user.principal);
  assert.equal(shown.revision, 0);
  accountResult(
    await exec({}, { ...input, password: "source-defined-wrong-password" }),
    1,
    /Administrator authentication or authority denied/,
  );
  accountResult(
    await exec({ ACCOUNT_OPERATION: "revoke-all", ACCOUNT_REVISION: "0" }),
    3,
    /confirmation_required/,
  );
  accountResult(
    await exec({
      ACCOUNT_OPERATION: "revoke-all",
      ACCOUNT_REVISION: "99",
      ACCOUNT_CONFIRM: "yes",
    }),
    1,
    /principal changed/,
  );
  accountResult(
    await exec({
      ACCOUNT_OPERATION: "deactivate",
      ACCOUNT_REVISION: "0",
      ACCOUNT_CONFIRM: "yes",
    }),
    1,
    /directory invariant/,
  );
  const made = await command(
    "make",
    [
      "--no-print-directory",
      "stack-account-exec",
      `STACK=${name}`,
      `ACCOUNT_ID=${user.principal}`,
      "ACCOUNT_OPERATION=show",
      "ACCOUNT_REVISION=",
      "ACCOUNT_CONFIRM=no",
    ],
    { input: JSON.stringify(input), ...captured },
  );
  assert.equal(accountResult(made, 0).id, user.principal);
  assert.ok(
    !made.stdout.includes(input.password) &&
      !made.stderr.includes(input.password),
  );
  const unconfirmed = await command(
    "make",
    [
      "--no-print-directory",
      "stack-account-exec",
      `STACK=${name}`,
      `ACCOUNT_ID=${user.principal}`,
      "ACCOUNT_OPERATION=revoke-all",
      "ACCOUNT_REVISION=0",
      "ACCOUNT_CONFIRM=no",
    ],
    { input: JSON.stringify(input), ...captured, acceptFailure: true },
  );
  accountResult(unconfirmed, 2, /confirmation_required/);
}
async function stoppedAccountChecks(settings, input, exec) {
  await compose(stack, ["stop", "edge", "api"], captured);
  assert.notEqual((await exec()).code, 0, "exec cannot start a stopped API");
  await compose(stack, ["restart", "limiter"], captured);
  accountResult(
    await accountCommand(command, "compose-run", settings, input),
    1,
    /Account operation unavailable/,
  );
  await fixtureRecovery();
  const target = "00000000-0000-0000-0000-000000000009";
  await sql(
    `INSERT INTO principals(id,email,first_name,last_name) VALUES('${target}','target@example.com','Target','Fixture');`,
  );
  for (const [operation, revision] of [
    ["deactivate", 0],
    ["reactivate", 1],
    ["revoke-all", 2],
  ]) {
    const result = accountResult(
      await accountCommand(
        command,
        "compose-run",
        {
          ...settings,
          ACCOUNT_ID: target,
          ACCOUNT_OPERATION: operation,
          ACCOUNT_REVISION: String(revision),
          ACCOUNT_CONFIRM: "yes",
        },
        input,
      ),
      0,
    );
    assert.equal(result.revision, revision + 1);
    assert.equal(result.changed, true);
  }
  const after = accountResult(
    await accountCommand(
      command,
      "compose-run",
      { ...settings, ACCOUNT_ID: target },
      input,
    ),
    0,
  );
  assert.equal(after.active, true);
  assert.equal(after.revision, 3);
  await directoryPage(
    command,
    "compose-run",
    settings,
    input,
    target,
    "target@example.com",
    sql,
  );
  await catalogCommands(
    command,
    "stack-catalog-run",
    { STACK: name },
    sql,
    settings.ACCOUNT_ID,
    input.password,
  );
  const running = (
    await compose(stack, ["ps", "--services", "--status", "running"], captured)
  ).stdout.split("\n");
  assert.ok(
    !running.some((service) => ["api", "edge", "account"].includes(service)),
  );
  assert.equal(
    (
      await sql(
        "SELECT bool_and(database_role='darkhorse_runtime') FROM operator_account_audit;",
      )
    ).stdout.trim(),
    "t",
  );
}
async function archive(recovery) {
  await compose(stack, ["stop", "edge", "api"], captured);
  for (const role of [
    "operator",
    "migrator",
    "account",
    "recovery",
    "recovery-verify",
  ]) {
    const job = (
      await compose(
        stack,
        [
          "run",
          "--rm",
          "--detach",
          "--no-deps",
          "--entrypoint",
          "/bin/sleep",
          role,
          "60",
        ],
        captured,
      )
    ).stdout.trim();
    try {
      await assert.rejects(backup(stack), /Stop the application/);
      await assert.rejects(migrate(stack), /Stop the application/);
    } finally {
      // This disposable process only sleeps to hold its workload slot.
      await command("docker", ["stop", "--time", "1", job], {
        ...captured,
        signal: undefined,
      });
    }
  }
  await stopped(stack);
  await sql(logoutRestoreFixture);
  await sql(recoveryTokenFixture);
  await sql(recoverySessionCodeFixture);
  await sql(recoveryPersonalKeyFixture);
  await seedRecoverySecrets(query);
  await sql(restoreProbe);
  const roles = await seedRecoveryRoles(query);
  const logoutBefore = await readLogoutSnapshot(compose, stack, "darkhorse");
  const archive = await backup(stack);
  await roles.withdrawAfterBackup();
  const auditCountsQuery =
    "SELECT (SELECT count(*) FROM principals),(SELECT count(*) FROM operator_catalog_audit),(SELECT count(*) FROM operator_catalog_detail_audit),(SELECT count(*) FROM operator_access_detail_audit),(SELECT count(*) FROM operator_application_audit),(SELECT count(*) FROM operator_client_audit),(SELECT count(*) FROM operator_client_secret_audit),(SELECT count(*) FROM operator_client_creation_audit),(SELECT count(*) FROM operator_client_secret_rotation_audit)";
  const lifecycleCountsQuery =
    "SELECT (SELECT count(*) FROM browser_sessions),(SELECT count(*) FROM session_audit),(SELECT count(*) FROM authorization_codes),(SELECT count(*) FROM access_tokens),(SELECT count(*) FROM refresh_families),(SELECT count(*) FROM oauth_consents),(SELECT count(*) FROM consent_audit),(SELECT count(*) FROM relying_party_sessions),(SELECT count(*) FROM token_audit)";
  const auditCounts = (await sql(auditCountsQuery)).stdout.trim();
  const lifecycleCounts = (await sql(lifecycleCountsQuery)).stdout.trim();
  const lifecycleRows = lifecycleCounts.split("|").map(Number);
  assert.equal(lifecycleRows.length, 9);
  assert.ok(lifecycleRows.every(Number.isSafeInteger));
  for (const [table, index] of [
    ["browser_sessions", 0],
    ["session_audit", 1],
    ["relying_party_sessions", 7],
    ["token_audit", 8],
  ])
    assert.ok(lifecycleRows[index] > 0, `lifecycle fixture table ${table}`);
  const bytes = await readFile(join(archive, "database.dump"));
  const inventory = await compose(
    stack,
    ["exec", "-T", "postgres", "pg_restore", "--list"],
    { input: bytes, capture: true },
  );
  assertLogoutArchive(inventory.stdout);
  assert.match(inventory.stdout, /browser_sessions/);
  for (const table of [
    "session_audit",
    "authorization_codes",
    "access_tokens",
    "refresh_families",
    "refresh_tokens",
    "oauth_consents",
    "consent_audit",
    "relying_party_sessions",
    "token_audit",
    "recovery_invalidation_audit",
    "recovery_personal_key_audit",
    "recovery_secret_audit",
    "oauth_client_secrets",
    "resource_introspection_secrets",
    "resource_registration_audit",
    "personal_keys",
    "personal_key_verifiers",
    "personal_key_grants",
    "personal_key_audit",
  ])
    assert.ok(inventory.stdout.includes(table), `archive table ${table}`);
  const admission = await admitRecoveryFixture(
    stack,
    recovery,
    archive,
    bytes,
    query,
    roles,
  );
  assertLogoutRestore(
    logoutBefore,
    await readLogoutSnapshot(compose, stack, "darkhorse"),
  );
  const database = await qualifyRestore(stack, admission, query);
  await assertQuarantinedLogoutHistory(compose, stack, database);
  for (const selected of ["darkhorse", database]) {
    assert.equal(await query(auditCountsQuery, selected), auditCounts);
    assert.equal(await query(lifecycleCountsQuery, selected), lifecycleCounts);
    assertLogoutRestore(
      logoutBefore,
      await readLogoutSnapshot(compose, stack, selected),
    );
  }
  await admission.invalidation.qualify(database, query, logoutBefore);
  await admission.roleReview.checkAfterInvalidation(database);
  await checkReplacedRestore(stack, admission, database, query);
  console.log(
    "Cache degradation, limiter recovery, database outage, durable restart, signed recovery admission, interrupted import, rejection of an oversized role snapshot, restored lifecycle/audit/logout history, sealed restore inspection, read-only role review, separately approved token, session/code, personal key, client secret and resource introspection secret invalidations with rollback and retry, and same-name replacement rejection passed.",
  );
}

function benchmarkDatabase(options, args, runOptions = {}) {
  if (args[0] !== "exec" || args[1] !== "compose-benchmark-postgres")
    throw new Error("Unexpected Compose benchmark database command.");
  const database = [...args.slice(2)];
  const databaseFlag = database.indexOf("-d");
  if (databaseFlag < 0 || database[databaseFlag + 1] !== "browser_test")
    throw new Error("Unexpected Compose benchmark database selection.");
  database[databaseFlag + 1] = "darkhorse";
  return compose(options.stack, ["exec", "-T", "postgres", ...database], {
    capture: true,
    ...runOptions,
  });
}

async function composeRuntimeConnections() {
  return JSON.parse(
    (
      await sql(`SELECT json_build_object(
        'connections', count(*)::int,
        'active', count(*) FILTER (WHERE state='active')::int,
        'waiting_locks', (SELECT count(*)::int FROM pg_locks WHERE NOT granted AND pid IN (
          SELECT pid FROM pg_stat_activity WHERE datname='darkhorse' AND usename='darkhorse_runtime'
        ))
      )
      FROM pg_stat_activity WHERE datname='darkhorse' AND usename='darkhorse_runtime';`)
    ).stdout.trim(),
  );
}

async function composeRuntimeObservation() {
  const activity = await composeRuntimeConnections();
  async function stats(service) {
    const id = (
      await compose(stack, ["ps", "-q", service], captured)
    ).stdout.trim();
    assert.match(id, /^[a-f0-9]{64}$/);
    const row = JSON.parse(
      (
        await command(
          "docker",
          ["stats", "--no-stream", "--format", "{{json .}}", id],
          captured,
        )
      ).stdout.trim(),
    );
    return { cpu: row.CPUPerc, memory: row.MemUsage };
  }
  const [api, database] = await Promise.all([stats("api"), stats("postgres")]);
  return {
    runtimeConnections: activity.connections,
    activeRuntimeConnections: activity.active,
    waitingLocks: activity.waiting_locks,
    apiCpu: api.cpu,
    apiMemory: api.memory,
    databaseCpu: database.cpu,
    databaseMemory: database.memory,
  };
}

function introspectionSelection(expected) {
  const body = { ...expected };
  if (!Array.isArray(body.capabilities)) body.capabilities = [];
  return {
    client: "compose-runtime",
    epoch: "steady",
    expected: {
      active: true,
      iss: body.iss,
      aud: body.aud,
      sub: body.sub,
      client_id: body.client_id,
      scope: body.scope,
      capabilities: body.capabilities,
    },
  };
}

async function composeRuntimePhase(name, client, expected, settings) {
  const plan = arrivalPlan(settings);
  const start = performance.now();
  const measured = await runArrivals({
    settings,
    clock: () => performance.now() - start,
    sleep: (duration) => delay(duration),
    select: () => introspectionSelection(expected),
    perform: async () => {
      const response = await client.introspect();
      let body;
      try {
        body = JSON.parse(response.text);
      } catch {
        body = {};
      }
      if (!Array.isArray(body.capabilities)) body.capabilities = [];
      return {
        status: response.status,
        body,
        availabilityResponseClass: composeHttpAvailabilityResponseClass(
          response.status,
          body,
        ),
      };
    },
  });
  return {
    name,
    summary: arrivalSummary(name, plan, measured),
    statusCounts: composeHttpStatusCounts(measured.rows),
    availabilityResponseClasses: composeHttpAvailabilityResponseClasses(
      measured.rows,
    ),
  };
}

async function composeRuntimeReadFixture(client, user) {
  const fixture = await operatorFixture(
    {
      principal: user.principal,
      password: user.password,
      databaseRole: "darkhorse_runtime",
      db: { name: "compose-benchmark-postgres" },
      stack,
      runSql: sql,
      docker: (args, options) => benchmarkDatabase({ stack }, args, options),
      benchmarkInvoke: (args, input, expectedExitCode = 0) =>
        runBenchmarkCommand(
          "docker",
          [
            ...stack.args,
            "exec",
            "-T",
            "--user",
            "10001:10001",
            "api",
            "/usr/local/bin/darkhorse-server",
            ...args,
          ],
          {
            env: stack.env,
            input,
            signal: abort.signal,
            expectedExitCodes: [...new Set([0, expectedExitCode])],
          },
        ),
    },
    client.benchmarkApplication,
    true,
  );
  return async (started, durationMs) => {
    const commands = [];
    async function lane(worker) {
      for (const [index, operation] of operatorOperations(
        true,
        worker,
      ).entries()) {
        const scheduledMs = started + (index * durationMs) / 4;
        while (performance.now() < scheduledMs)
          await delay(Math.min(scheduledMs - performance.now(), 100));
        const startMs = performance.now();
        const result = await fixture.read(worker, operation);
        const endMs = performance.now();
        commands.push({
          worker,
          operation,
          operationId: result.operationId,
          result: result.result,
          scheduledMs,
          startMs,
          endMs,
        });
      }
    }
    await Promise.all([lane(0), lane(1)]);
    const outcomes = await fixture.verifyReads(commands);
    assert.deepEqual(outcomes, {
      readCommands: 3,
      notFoundCommands: 1,
      deniedCommands: 4,
    });
    return commands;
  };
}

async function observeComposeOverlap(durationMs) {
  const started = performance.now();
  const observations = [];
  const intervalMs = Math.max(150, Math.ceil(durationMs / 64));
  while (performance.now() - started < durationMs) {
    observations.push(await composeRuntimeConnections());
    await delay(intervalMs);
  }
  return observations;
}

async function composeRuntimeBenchmark(client, user) {
  const profile = composeOperatorProfile(
    process.env.DARKHORSE_TEST_COMPOSE_PERFORMANCE_PROFILE ?? "smoke",
  );
  await compose(
    stack,
    ["up", "--detach", "--wait", "--wait-timeout", "60", "api", "edge"],
    captured,
  );
  await check(stack);
  const initial = await client.introspect();
  assert.equal(initial.status, 200);
  const expected = JSON.parse(initial.text);
  assert.equal(expected.active, true);
  const measureReads = await composeRuntimeReadFixture(client, user);
  const before = await composeRuntimeObservation();
  const captureProfile =
    process.env.DARKHORSE_TEST_COMPOSE_CAPTURE_PROFILE === "true"
      ? async (phase) => {
          const current = await compose(
            stack,
            ["logs", "--no-color", "--tail", "100", "api"],
            captured,
          );
          const existing = current.stdout
            .split("\n")
            .filter((line) => line.includes("DARKHORSE_PROFILE "));
          await compose(
            stack,
            ["kill", "--signal", "SIGUSR1", "api"],
            captured,
          );
          let reportLine;
          for (let attempt = 0; attempt < 20; attempt += 1) {
            await delay(50, undefined, { signal: abort.signal });
            const logs = await compose(
              stack,
              ["logs", "--no-color", "--tail", "100", "api"],
              captured,
            );
            const lines = logs.stdout
              .split("\n")
              .filter((line) => line.includes("DARKHORSE_PROFILE "));
            if (lines.length === existing.length + 1) {
              reportLine = lines.at(-1);
              break;
            }
            if (lines.length > existing.length + 1)
              throw new Error(
                "Compose database profile emitted extra reports.",
              );
          }
          if (!reportLine)
            throw new Error("Compose database profile report was not emitted.");
          return parseComposeOperatorProfileLine(reportLine, phase);
        }
      : undefined;
  const databaseProfiles = [];
  if (captureProfile) await captureProfile("control-before");
  const phases = [
    await composeRuntimePhase("control-before", client, expected, profile),
  ];
  if (captureProfile)
    databaseProfiles.push(await captureProfile("control-before"));
  const durationMs = profile.durationMs;
  const started = performance.now();
  const [overlap, commands, observations] = await Promise.all([
    composeRuntimePhase("account-detail-overlap", client, expected, profile),
    measureReads(started, durationMs),
    observeComposeOverlap(durationMs),
  ]);
  phases.push(overlap);
  if (captureProfile)
    databaseProfiles.push(await captureProfile("account-detail-overlap"));
  phases.push(
    await composeRuntimePhase("control-after", client, expected, profile),
  );
  if (captureProfile)
    databaseProfiles.push(await captureProfile("control-after"));
  for (const current of phases) {
    const outcomes = current.summary.outcomes;
    assert.equal(
      outcomes.error + outcomes.transport_error + outcomes.violation,
      0,
    );
    assert.equal(outcomes.denied, 0);
  }
  assert.ok(observations.length > 0);
  assert.ok(observations.every((row) => row.waiting_locks === 0));
  assert.ok(observations.every((row) => row.connections <= 15));
  const after = await composeRuntimeObservation();
  const runtimeSamples = observations.map((row) => ({
    runtimeConnections: row.connections,
    activeRuntimeConnections: row.active,
    waitingLocks: row.waiting_locks,
  }));
  const result = composeOperatorMeasurement({
    phases,
    commands,
    observations: runtimeSamples,
    before,
    after,
    ...(captureProfile === undefined ? {} : { databaseProfiles }),
  });
  const directory = resolve(".local/benchmarks");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `compose-operator-${Date.now()}.json`);
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    `Compose runtime measurement: ${path}; runtime-role detail reads=${result.operator.recordedCommands}, maximum sampled connections=${result.runtime.maximumSampledConnections}, waiting locks=${result.runtime.maximumSampledWaitingLocks}.`,
  );
}

async function main() {
  const origin = `https://identity.localhost:${await port()}`;
  stack = await setupStack(
    name,
    origin,
    process.env.DARKHORSE_TEST_IMAGE ?? "darkhorse:local",
    command,
  );
  stack.signal = abort.signal;
  const manifest = await readFile(
    join(stack.directory, "settings.json"),
    "utf8",
  );
  await writeFile(
    join(stack.directory, "settings.json"),
    JSON.stringify({ ...JSON.parse(manifest), version: 1 }),
  );
  await assert.rejects(loadStack(name), /Incompatible stack manifest/);
  await assert.rejects(
    setupStack(name, origin, stack.settings.image, command),
    /Incompatible stack manifest/,
  );
  assert.equal(
    JSON.parse(await readFile(join(stack.directory, "settings.json"), "utf8"))
      .version,
    1,
  );
  await writeFile(join(stack.directory, "settings.json"), manifest);
  await setupStack(name, origin, stack.settings.image, command);
  await assert.rejects(
    setupStack(
      name,
      "https://other.localhost:9443",
      stack.settings.image,
      command,
    ),
    /already exists/,
  );
  assert.equal(
    await readFile(join(stack.directory, "settings.json"), "utf8"),
    manifest,
  );
  console.log(
    "Compose fixture: isolated credentials, immutable image and private TLS certificates prepared.",
  );
  const { principal, password } = await prepare();
  const performanceOnly =
    process.env.DARKHORSE_TEST_COMPOSE_PERFORMANCE_ONLY === "true";
  const recovery = performanceOnly
    ? undefined
    : await enrollRecoveryFixture(stack);
  await compose(
    stack,
    ["up", "--detach", "--wait", "--wait-timeout", "60", "api", "edge"],
    captured,
  );
  await check(stack);
  if (recovery) await checkServingRecoveryLock(stack, recovery, query);
  const ca = await readFile(join(stack.directory, "secrets/ca.pem"));
  await transport(origin, ca);
  const client = await sso(origin, ca, principal, password, !performanceOnly);
  if (performanceOnly) {
    await composeRuntimeBenchmark(client, { principal, password });
    return;
  }
  await outages(client);
  await accounts({ principal, password });
  await archive(recovery);
}
try {
  await main();
} catch (error) {
  console.error(error.message);
  if (stack) {
    const state = await compose(stack, ["ps", "--all"], {
      ...captured,
      acceptFailure: true,
      signal: undefined,
    });
    console.error(state.stdout);
    const logs = await compose(stack, ["logs", "--no-color", "--tail", "25"], {
      ...captured,
      acceptFailure: true,
      signal: undefined,
    });
    // Diagnostics are private test output; the services never receive real user data.
    await writeFile(
      ".local/compose-test-services.log",
      logs.stdout + logs.stderr,
      { mode: 0o600 },
    );
  }
  process.exitCode = 1;
} finally {
  if (stack) {
    const stopped = await compose(
      stack,
      ["down", "--volumes", "--remove-orphans"],
      {
        ...captured,
        acceptFailure: true,
        signal: undefined,
      },
    );
    assert.equal(
      stopped.code,
      0,
      "owned Compose cleanup failed; fixture state retained",
    );
    for (const resource of [
      ["ps", "-aq"],
      ["network", "ls", "-q"],
      ["volume", "ls", "-q"],
    ]) {
      const remaining = await command(
        "docker",
        [
          ...resource,
          "--filter",
          `label=com.docker.compose.project=${stack.settings.project}`,
        ],
        { ...captured, signal: undefined },
      );
      assert.equal(
        remaining.stdout.trim(),
        "",
        "owned Compose resources remain; fixture state retained",
      );
    }
  }
  await rm(stackDirectory(name), { recursive: true, force: true });
}
