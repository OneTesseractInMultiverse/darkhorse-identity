import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalRecoveryInventory,
  readQuarantinedInventory,
  recoveryInventoryRelations,
} from "../../lib/deployment-recovery-inventory.mjs";
import { inventory } from "./recovery-inventory-fixture.mjs";

const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const owner = "dh_restore_82ed9a1c2cab4570a14fc669542da2c8";
const relations = Object.keys(inventory);
const empty = Object.fromEntries(relations.map((key) => [key, 0]));
const row = (values) => values.join("|") + "\n";
const response = (stdout) => async () => ({ code: 0, stdout });

test("inventory has a fixed independent field order and explicit lower bounds", () => {
  assert.deepEqual(recoveryInventoryRelations, relations);
  assert.ok(Object.isFrozen(recoveryInventoryRelations));
  const expected = { ...empty, invitations: 9999, credentials: "10000+" };
  const reversed = Object.fromEntries(Object.entries(expected).reverse());
  const normalized = canonicalRecoveryInventory(reversed);
  assert.equal(JSON.stringify(normalized), JSON.stringify(expected));
  reversed.invitations = 0;
  assert.equal(normalized.invitations, 9999);
});

test("inventory rejects partial, extended, inherited and ambiguous or unbounded counts", () => {
  const { credentials, ...partial } = empty;
  for (const value of [
    null,
    [],
    partial,
    { ...empty, extra: 0 },
    { ...empty, [Symbol()]: 0 },
    Object.assign(Object.create({ credentials }), partial, { extra: 0 }),
    ...[
      null,
      true,
      "0",
      "9999+",
      "10000",
      "10000+\n",
      -0,
      -1,
      0.5,
      10000,
      NaN,
      Infinity,
      {},
      [],
    ].map((count) => ({ ...empty, credentials: count })),
  ]) {
    assert.throws(() => canonicalRecoveryInventory(value), /inventory/i);
  }
});

test("each table count is independently bounded, including empty and saturated restores", async () => {
  for (const counts of [
    relations.map(() => 0),
    relations.map((_, i) => i),
    relations.map((_, i) => (i % 2 ? 9999 : 10000)),
    relations.map(() => 10000),
  ]) {
    const observed = await readQuarantinedInventory(
      {},
      database,
      {},
      response(row(counts)),
    );
    assert.deepEqual(
      observed,
      Object.fromEntries(
        relations.map((key, i) => [
          key,
          counts[i] === 10000 ? "10000+" : counts[i],
        ]),
      ),
    );
  }
});

test("one bounded read uses only the operation's restricted login and a guarded, read-only snapshot", async (t) => {
  const connect = t.mock.fn(response(row(Object.values(empty))));
  const stack = {};
  await readQuarantinedInventory(stack, database, {}, connect);
  assert.equal(connect.mock.callCount(), 1);
  const [source, args, { input, signal }] = connect.mock.calls[0].arguments;
  assert.equal(source, stack);
  assert.ok(signal instanceof AbortSignal);
  const after = (key) => args[args.indexOf(key) + 1];
  assert.equal(after("-U"), database);
  assert.equal(after("-d"), database);
  assert.equal(after("--user"), "65534:65534");
  for (const arg of ["timeout", "-X", "-w", "-qAt", "ON_ERROR_STOP=1"])
    assert.ok(args.includes(arg));
  for (const option of [
    "statement_timeout=",
    "lock_timeout=",
    "transaction_timeout=",
    "search_path=pg_catalog",
    "default_transaction_read_only=on",
    "row_security=off",
    "constraint_exclusion=off",
  ])
    assert.ok(
      args.some((arg) => arg.includes(option)),
      option,
    );
  assert.match(input, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  assert.ok(input.includes("SET LOCAL ROLE " + owner + ";"));
  const lock = input.indexOf("LOCK TABLE ONLY");
  const catalog = input.indexOf("WITH required");
  const guard = input.indexOf("\\if :supported");
  const end = input.indexOf("\\endif");
  assert.ok(lock > 0 && lock < catalog && catalog < guard && guard < end);
  const before = input.slice(0, guard);
  for (const condition of [
    "pg_catalog.pg_class",
    "pg_catalog.pg_attribute",
    "pg_catalog.pg_index",
    "pg_catalog.pg_opclass",
    "pg_catalog.pg_inherits",
    "pg_catalog.pg_depend",
    "relkind = 'r'",
    "relpersistence = 'p'",
    "amname = 'heap'",
    "amname = 'btree'",
    "relowner = '" + owner + "'",
    "relrowsecurity",
    "relforcerowsecurity",
    "relhasrules",
    "relhassubclass",
    "relispartition",
    "attgenerated = ''",
    "indisprimary",
    "indisvalid",
    "indisready",
    "indislive",
    "indisunique",
    "opcdefault",
    "enable_indexscan = off",
    "enable_indexonlyscan = off",
    "enable_bitmapscan = off",
  ])
    assert.ok(before.includes(condition), condition);
  assert.doesNotMatch(before, /FROM (?:ONLY )?public\./i);
  // Pin the entire projection. No selected columns, expressions on archive
  // data, unbounded counts or dynamic filter predicates belong here.
  const queries = relations.map((key) => {
    assert.ok(input.slice(lock, catalog).includes("ONLY public." + key), key);
    assert.ok(input.slice(catalog, guard).includes("'" + key + "'"), key);
    return `(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ONLY public.${key} LIMIT 10000) bounded)`;
  });
  assert.equal(
    input.slice(guard, end).replace(/\s+/g, " ").trim(),
    "\\if :supported SELECT " + queries.join(", ") + ";",
  );
  assert.equal(input.slice(end).trim(), "\\endif\nCOMMIT;");
});

test("invalid names, failed guards, malformed rows and client failures cannot disclose archive data or yield an inventory", async () => {
  const counts = Object.values(empty);
  const valid = row(counts);
  let calls = 0;
  const failed = async () => {
    calls++;
    throw new Error("archive detail");
  };
  for (const name of [
    null,
    "postgres",
    owner,
    database + "\n",
    database.toUpperCase(),
    database.replace("4570", "3570"),
  ]) {
    await assert.rejects(
      readQuarantinedInventory({}, name, {}, failed),
      /database/i,
    );
  }
  assert.equal(calls, 0);
  for (const connect of [
    failed,
    async () => ({ code: 1, stdout: valid, stderr: "archive detail" }),
    ...[
      null,
      "",
      valid.trim(),
      valid + "\n",
      valid + valid,
      row(counts.slice(1)),
      row([...counts, 0]),
      "archive detail".repeat(4096),
      ...[
        "",
        "00",
        "1\n",
        "+2",
        "-1",
        "0.0",
        "1e3",
        "10000+",
        "10001",
        "archive detail",
      ].map((first) => row([first, ...counts.slice(1)])),
    ].map(response),
  ]) {
    await assert.rejects(readQuarantinedInventory({}, database, {}, connect), {
      message: "Cannot confirm recovery inventory for " + database + ".",
    });
  }
});
