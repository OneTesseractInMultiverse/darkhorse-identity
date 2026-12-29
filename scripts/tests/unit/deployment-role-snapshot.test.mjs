import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalAuthoritySnapshot,
  canonicalRoleSnapshot,
  readQuarantinedRoleSnapshot,
  roleReviewScope,
} from "../../lib/deployment-role-snapshot.mjs";

const principal = "aaaa0000-0000-0000-0000-000000000001";
const application = "bbbb0000-0000-0000-0000-000000000002";
const nil = "00000000-0000-0000-0000-000000000000";
const roles = Array.from(
  { length: 129 },
  (_, i) => "cccc0000-0000-0000-0000-" + (i + 1).toString(16).padStart(12, "0"),
);
const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const owner = "dh_restore_82ed9a1c2cab4570a14fc669542da2c8";
const scope = { principal_id: principal, application_id: application };
const values = {
  principal_revision: "0",
  policy_revision: "9223372036854775807",
  role_ids: roles.slice(0, 2),
};
const record = { ...scope, ...values };
const capabilities = Array.from({ length: 257 }, (_, i) => ({
  role_id: roles[0],
  capability_id:
    "dddd0000-0000-0000-0000-" + (i + 1).toString(16).padStart(12, "0"),
}));
const authority = {
  principal_active: false,
  application_active: true,
  platform_administrator: true,
  role_capabilities: [
    capabilities[0],
    capabilities[1],
    { ...capabilities[0], role_id: roles[1] },
  ],
};
const expanded = { ...record, ...authority };
const row = (ids, pairs = [], flags = "f|t|t") =>
  `0|9223372036854775807|{${ids.join(",")}}|${flags}|{${pairs
    .map(({ role_id, capability_id }) => role_id + ":" + capability_id)
    .join(",")}}\n`;
const response = (stdout) => async () => ({ code: 0, stdout });

test("an omitted scope skips review, while a supplied scope needs two canonical non-nil UUIDs", () => {
  assert.equal(roleReviewScope(undefined, undefined), undefined);
  assert.equal(roleReviewScope("", ""), undefined);
  assert.deepEqual(roleReviewScope(principal, application), scope);
  for (const invalid of [
    undefined,
    "",
    null,
    nil,
    principal.toUpperCase(),
    principal + "\n",
    1,
  ]) {
    assert.throws(() => roleReviewScope(invalid, application), /scope/i);
    assert.throws(() => roleReviewScope(principal, invalid), /scope/i);
  }
});

test("the protected record has a stable field order and owns its role list", () => {
  const input = Object.fromEntries(Object.entries(record).reverse());
  const normalized = canonicalRoleSnapshot(input);
  assert.deepEqual(Object.keys(normalized), Object.keys(record));
  assert.deepEqual(normalized, record);
  assert.notEqual(normalized.role_ids, input.role_ids);
});

test("authority records own both lists and preserve membership independently of active state", () => {
  const input = Object.fromEntries(Object.entries(expanded).reverse());
  input.role_capabilities = authority.role_capabilities.map(
    ({ role_id, capability_id }) => ({ capability_id, role_id }),
  );
  for (const normalize of [canonicalRoleSnapshot, canonicalAuthoritySnapshot]) {
    const output = normalize(input);
    assert.equal(JSON.stringify(output), JSON.stringify(expanded));
    assert.notEqual(output.role_ids, input.role_ids);
    assert.notEqual(output.role_capabilities, input.role_capabilities);
    assert.notEqual(output.role_capabilities[0], input.role_capabilities[0]);
  }
  assert.throws(() => canonicalAuthoritySnapshot(record), /snapshot/i);
});

test("authority records reject partial flags, extra fields, and invalid or unrelated pairs", () => {
  const [first, second, third] = authority.role_capabilities;
  const invalid = [
    { ...expanded, version: 3 },
    { ...expanded, principal_revision: 1 },
    { ...expanded, role_ids: [] },
    ...Object.keys(authority).map((key) => {
      const partial = { ...expanded };
      delete partial[key];
      return partial;
    }),
    { ...expanded, principal_active: 0 },
    { ...expanded, application_active: "true" },
    { ...expanded, platform_administrator: null },
    ...[
      null,
      {},
      [null],
      [[first.role_id, first.capability_id]],
      [{ ...first, role_id: roles[2] }],
      [{ ...first, capability_id: nil }],
      [{ ...first, capability_id: first.capability_id.toUpperCase() }],
      [{ ...first, application_id: application }],
      [first, first],
      [second, first],
      [third, first],
      capabilities,
    ].map((role_capabilities) => ({ ...expanded, role_capabilities })),
  ];
  for (const value of invalid) {
    assert.throws(() => canonicalRoleSnapshot(value), /snapshot/i);
    assert.throws(() => canonicalAuthoritySnapshot(value), /snapshot/i);
  }
});

test("records reject ambiguous fields, invalid fences, and noncanonical or unbounded assignments", () => {
  for (const invalid of [
    null,
    [],
    {},
    { ...record, version: 2 },
    values,
    { ...record, principal_id: nil },
    { ...record, application_id: application.toUpperCase() },
    ...[-1, 1, "", "01", "1\n", "+1", "-1", "9223372036854775808"].flatMap(
      (value) =>
        ["policy_revision", "principal_revision"].map((key) => ({
          ...record,
          [key]: value,
        })),
    ),
    ...[
      null,
      {},
      [nil],
      [1],
      [roles[0], roles[0]],
      [roles[1], roles[0]],
      roles,
    ].map((role_ids) => ({ ...record, role_ids })),
  ]) {
    assert.throws(() => canonicalRoleSnapshot(invalid));
  }
});

test("observations preserve 64-bit revisions and accept up to 128 roles and 256 pairs together", async () => {
  for (const [role_ids, role_capabilities] of [
    [[], []],
    [values.role_ids, []],
    [values.role_ids, authority.role_capabilities],
    [roles.slice(0, 128), capabilities.slice(0, 256)],
  ]) {
    const got = await readQuarantinedRoleSnapshot(
      {},
      database,
      scope,
      {},
      response(row(role_ids, role_capabilities)),
    );
    assert.deepEqual(got, {
      ...values,
      ...authority,
      role_ids,
      role_capabilities,
    });
  }
  assert.deepEqual(
    await readQuarantinedRoleSnapshot(
      {},
      database,
      scope,
      {},
      response(row([], [], "t|f|f")),
    ),
    {
      ...values,
      role_ids: [],
      principal_active: true,
      application_active: false,
      platform_administrator: false,
      role_capabilities: [],
    },
  );
});

test("missing scope rows, ambiguous rows, oversized output, or bad projections cannot produce evidence", async () => {
  for (const output of [
    "",
    row([]) + row([]),
    row(roles),
    row([nil]),
    row([roles[1], roles[0]]),
    row([roles[0], roles[0]]),
    "1|2|{}\n",
    "1|2|{}|t|f|t|{}\n\n",
    "1|2|{NULL}|t|f|t|{}\n",
    "-1|2|{}|t|f|t|{}\n",
    "1|9223372036854775808|{}|t|f|t|{}\n",
    row([], [], "f|t|"),
    row([], [], "t|true|t"),
    row([], [], "0|t|t"),
    row([], [capabilities[0]]),
    row([roles[0]], capabilities),
    row([roles[0]], [capabilities[0], capabilities[0]]),
    row([roles[0]], [capabilities[1], capabilities[0]]),
    row([roles[0]], [capabilities[0]]).replace(":", "::"),
    row([roles[0]], [capabilities[0]]).replace("}\n", ":}\n"),
    row([]) + "x".repeat(32_768),
  ]) {
    await assert.rejects(
      readQuarantinedRoleSnapshot({}, database, scope, {}, response(output)),
      /snapshot/i,
    );
  }
});

test("only the named operation's unprivileged socket login can run the read under bounded deadlines", async (t) => {
  const connect = t.mock.fn(response(row([])));
  await readQuarantinedRoleSnapshot({}, database, scope, {}, connect);
  assert.equal(connect.mock.callCount(), 1);
  const [, args, { input, signal }] = connect.mock.calls[0].arguments;
  const after = (key) => args[args.indexOf(key) + 1];
  assert.equal(after("-U"), database);
  assert.equal(after("-d"), database);
  assert.equal(after("--user"), "65534:65534");
  for (const arg of ["timeout", "-X", "-w", "ON_ERROR_STOP=1"])
    assert.ok(args.includes(arg));
  assert.ok(
    args.some(
      (arg) =>
        arg.includes("statement_timeout=") &&
        arg.includes("lock_timeout=") &&
        arg.includes("search_path=pg_catalog"),
    ),
  );
  assert.ok(signal instanceof AbortSignal);
  assert.match(input, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/i);
  assert.ok(input.includes("SET LOCAL ROLE " + owner));
  const guard = input.indexOf("\\if");
  assert.ok(guard > 0);
  for (const check of [
    "pg_catalog.pg_attribute",
    "pg_catalog.pg_index",
    "pg_catalog.pg_opclass",
    "c.relkind = 'r'",
    "a.attgenerated = ''",
    "c.relrowsecurity",
    "c.relhasrules",
    "i.indisvalid",
  ]) {
    assert.ok(input.slice(0, guard).includes(check), check);
  }
  const select = input.slice(guard, input.indexOf("\\endif"));
  assert.doesNotMatch(select, /TABLESAMPLE/i);
  for (const table of [
    "principals",
    "applications",
    "security_state",
    "principal_roles",
    "platform_administrators",
    "roles",
    "role_applications",
    "role_capabilities",
    "capabilities",
    "capability_applications",
  ]) {
    assert.ok(input.slice(0, guard).includes("ONLY public." + table), table);
    assert.ok(input.slice(0, guard).includes("'" + table + "'"), table);
    assert.ok(select.includes("ONLY public." + table));
  }
  for (const [column, id] of [
    ["p.id", principal],
    ["a.id", application],
    ["principal_id", principal],
    ["application_id", application],
  ]) {
    assert.ok(select.includes(`${column} = '${id}'::pg_catalog.uuid`), column);
  }
  assert.match(select, /LIMIT 129\b/);
  assert.match(select, /LIMIT 257\b/);
  assert.match(select, /LIMIT 2\b/);
});

test("malformed targets/scopes cannot start the client and failed queries discard diagnostics", async () => {
  let calls = 0;
  const failed = async () => {
    calls++;
    throw new Error("private restore detail");
  };
  for (const target of [
    "postgres",
    owner,
    database.toUpperCase(),
    database + "\n",
    database.replace("4570", "3570"),
  ]) {
    await assert.rejects(
      readQuarantinedRoleSnapshot({}, target, scope, {}, failed),
      /database/i,
    );
  }
  for (const selected of [undefined, {}, { ...scope, principal_id: nil }]) {
    await assert.rejects(
      readQuarantinedRoleSnapshot({}, database, selected, {}, failed),
      /scope/i,
    );
  }
  assert.equal(calls, 0);
  for (const client of [
    failed,
    async () => ({
      code: 1,
      stdout: row([]),
      stderr: "private restore detail",
    }),
  ]) {
    await assert.rejects(
      readQuarantinedRoleSnapshot({}, database, scope, {}, client),
      (error) => {
        assert.match(error.message, /snapshot/i);
        assert.doesNotMatch(error.message, /private restore detail/);
        return true;
      },
    );
  }
});

test("cancellation prevents the snapshot reader from starting or accepting a late result", async () => {
  for (const alreadyAborted of [true, false]) {
    const controller = new AbortController();
    let invoked = false;
    if (alreadyAborted) controller.abort();
    await assert.rejects(
      readQuarantinedRoleSnapshot(
        { signal: controller.signal },
        database,
        scope,
        {},
        async () => {
          invoked = true;
          controller.abort();
          return { code: 0, stdout: row([]) };
        },
      ),
      /Cannot confirm role snapshot/,
    );
    assert.equal(invoked, !alreadyAborted);
  }
});
