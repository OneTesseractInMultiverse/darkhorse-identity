import assert from "node:assert/strict";
import test from "node:test";
import { requireRestoreIsolation } from "../../lib/deployment-recovery-access.mjs";

const database = "dh_recovery_" + "ab".repeat(16);
function rejection(args) {
  const target = args[args.indexOf("-d") + 1];
  const host = args.includes("-h") ? "127.0.0.1" : "[local]";
  const encryption = args.includes("PGSSLMODE=require")
    ? "SSL encryption"
    : "no encryption";
  return {
    code: 2,
    stderr: `psql: error: FATAL:  pg_hba.conf rejects connection for host "${host}", user "${database}", database "${target}", ${encryption}\n`,
  };
}

test("restore requires explicit PostgreSQL rejection on foreign socket and both TCP transports", async () => {
  const checked = [];
  await requireRestoreIsolation({}, database, {}, async (_stack, args) => {
    assert.equal(args[args.indexOf("-U") + 1], database);
    checked.push([
      args[args.indexOf("-d") + 1],
      args.includes("-h"),
      args.includes("PGSSLMODE=require"),
    ]);
    return rejection(args);
  });
  assert.deepEqual(checked, [
    ["postgres", false, false],
    [database, true, true],
    [database, true, false],
  ]);
});

test("a missing role, password prompt, unreachable server or successful connection cannot prove isolation", async () => {
  for (const result of [
    { code: 2, stderr: "FATAL: role does not exist" },
    { code: 2, stderr: "no password supplied" },
    { code: 2, stderr: "connection refused" },
    { code: 0, stderr: "" },
  ]) {
    let count = 0;
    await assert.rejects(
      requireRestoreIsolation({}, database, {}, async (_stack, args) =>
        ++count === 2 ? result : rejection(args),
      ),
      /connection rules/,
    );
  }
});
