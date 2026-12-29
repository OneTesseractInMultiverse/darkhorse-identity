import { resolve } from "node:path";
import {
  inspectQuarantinedRestore,
  inspectRecoveryInventory,
  reviewRestoredRoles,
  restoreQuarantinedArchive,
} from "./lib/deployment-recovery-restore.mjs";
import {
  invalidateTokens,
  invalidateClientSecrets,
  invalidateResourceIntrospectionSecrets,
  invalidatePersonalKeys,
  invalidateSessionsAndCodes,
} from "./lib/deployment-token-invalidation.mjs";
import { setupStack, loadStack } from "./lib/deployment-state.mjs";
import {
  beginRecovery,
  enrollRecovery,
  makeRecoveryRequest,
} from "./lib/deployment-recovery.mjs";
import {
  inspectStackOperation,
  withStackOperation,
} from "./lib/deployment-lock.mjs";
import {
  compose,
  operator,
  migrate,
  check,
  backup,
} from "./lib/deployment-operations.mjs";
import { run } from "./lib/command.mjs";
import { interruption } from "./lib/process.mjs";
process.chdir(resolve(import.meta.dirname, ".."));
const recoveryReports = new Map([
  ["recovery-inventory", inspectRecoveryInventory],
  ["recovery-review-roles", reviewRestoredRoles],
  ["recovery-invalidate-tokens", invalidateTokens],
  ["recovery-invalidate-client-secrets", invalidateClientSecrets],
  [
    "recovery-invalidate-resource-introspection-secrets",
    invalidateResourceIntrospectionSecrets,
  ],
  ["recovery-invalidate-personal-keys", invalidatePersonalKeys],
  ["recovery-invalidate-sessions-codes", invalidateSessionsAndCodes],
]);

function recoveryLockName(mode) {
  if (mode === "recovery-invalidate-resource-introspection-secrets")
    return "invalidate-resource-secrets";
  return mode.length > 32 ? mode.slice("recovery-".length) : mode;
}

async function main() {
  const [mode, name, ...args] = process.argv.slice(2);
  const report = recoveryReports.get(mode);
  const cancellable =
    report || mode === "recovery-restore" || mode === "recovery-inspect";
  if (
    cancellable ||
    ["recovery-enroll", "recovery-request", "recovery-begin"].includes(mode)
  ) {
    if (name !== undefined)
      throw new Error(
        "Select the stack and recovery input files via the environment.",
      );
    const selected = process.env.STACK ?? "local";
    const signal = cancellable ? interruption().signal : undefined;
    // The on-disk lock has a 32-character operation field.
    const operation = recoveryLockName(mode);
    await withStackOperation(selected, operation, async () => {
      const stack = await loadStack(selected);
      if (mode === "recovery-enroll") {
        const status = await enrollRecovery(
          stack,
          process.env.RECOVERY_PUBLIC_KEY,
        );
        console.log(`Recovery administrator public key ${status}.`);
      } else if (mode === "recovery-request") {
        process.stdout.write(
          await makeRecoveryRequest(stack, process.env.RECOVERY_ARCHIVE),
        );
      } else {
        const files = {
          archive: process.env.RECOVERY_ARCHIVE,
          request: process.env.RECOVERY_REQUEST,
          signature: process.env.RECOVERY_SIGNATURE,
          principal: process.env.RECOVERY_REVIEW_PRINCIPAL,
          application: process.env.RECOVERY_REVIEW_APPLICATION,
          approval: process.env.RECOVERY_ROLE_APPROVAL,
          roleSignature: process.env.RECOVERY_ROLE_SIGNATURE,
          invalidationApproval: process.env.RECOVERY_INVALIDATION_APPROVAL,
          invalidationSignature: process.env.RECOVERY_INVALIDATION_SIGNATURE,
        };
        if (mode === "recovery-begin") await beginRecovery(stack, files);
        else if (report) {
          const result = await report({ ...stack, signal }, files, { signal });
          console.log(JSON.stringify(result));
        } else if (mode === "recovery-inspect") {
          const database = await inspectQuarantinedRestore(
            { ...stack, signal },
            files,
            { signal },
          );
          console.log(`Verified sealed quarantine database ${database}.`);
        } else {
          const database = await restoreQuarantinedArchive(
            { ...stack, signal },
            files,
            { signal },
          );
          console.log(
            `Archive restored into quarantined database ${database}.`,
          );
        }
      }
    });
    return;
  }
  if (
    ["limiter-inspect", "signing-inspect", "migration-inspect"].includes(mode)
  ) {
    if (name !== undefined)
      throw new Error("Use STACK and OPERATION_ID for operation inspection.");
    await withStackOperation(
      process.env.STACK ?? "local",
      "inspect",
      async () => {
        const stack = await loadStack(process.env.STACK ?? "local");
        await operator(stack, mode, [process.env.OPERATION_ID]);
      },
    );
    return;
  }
  if (mode === "lock-status") {
    const state = await inspectStackOperation(name);
    if (state.status === "available") {
      console.log(`Stack ${name} has no managed operation lock.`);
      return;
    }
    console.log(
      `Stack ${name} lock: ${state.operation}; pid ${state.pid} on ${state.host}; started ${state.startedAt}. Process liveness is not verified.`,
    );
    return;
  }
  if (mode === "setup") {
    if (args.length !== 2)
      throw new Error(
        "Setup needs a stack name, canonical HTTPS origin and local image.",
      );
    await withStackOperation(name, "setup", async () => {
      const s = await setupStack(name, args[0], args[1], run);
      console.log(
        `Stack ${s.settings.name} is prepared at ${s.directory}. Local test certificates expire in seven days; no host trust was changed.`,
      );
    });
    return;
  }
  if (
    ![
      "infra",
      "migrate",
      "up",
      "stop",
      "down",
      "status",
      "check",
      "backup",
      "operator",
    ].includes(mode)
  )
    throw new Error(
      "Use setup, infra, migrate, up, stop, down, status, check, backup, operator or lock-status.",
    );
  await withStackOperation(name, mode, async () => {
    const stack = await loadStack(name);
    if (mode === "infra")
      await compose(stack, [
        "up",
        "--detach",
        "--wait",
        "--wait-timeout",
        "90",
        "postgres",
        "cache",
        "limiter",
      ]);
    else if (mode === "migrate") await migrate(stack);
    else if (mode === "up")
      await compose(stack, [
        "up",
        "--detach",
        "--wait",
        "--wait-timeout",
        "60",
        "api",
        "edge",
      ]);
    else if (mode === "stop") await compose(stack, ["stop", "edge", "api"]);
    else if (mode === "down") await compose(stack, ["down"]);
    else if (mode === "status") await compose(stack, ["ps"]);
    else if (mode === "check") await check(stack);
    else if (mode === "backup") await backup(stack);
    else await operator(stack, args[0], args.slice(1));
  });
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
