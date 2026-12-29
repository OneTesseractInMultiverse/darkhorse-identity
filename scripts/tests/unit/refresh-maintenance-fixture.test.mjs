import assert from "node:assert/strict";
import test from "node:test";
import { refreshMaintenanceFixture } from "../../lib/refresh-maintenance-fixture.mjs";

const client = "00000000-0000-4000-9000-000000000001";
const history = "a".repeat(64);
const before = "3\t" + "b".repeat(64) + "\t" + history + "\n";
const after = "0\t-\t" + history + "\n";

function fixture(...rows) {
  const calls = [];
  const probe = refreshMaintenanceFixture(async (sql, { signal }) => {
    calls.push({ sql, signal });
    return { stdout: sql.startsWith("COPY") ? rows.shift() : "" };
  }, client);
  return { probe, calls };
}

test("only canonical client UUIDs can enter fixture SQL", () => {
  for (const invalid of [
    null,
    [client],
    "",
    client + "\n",
    client + "'",
    client.replace("4000", "1000"),
    client.replace("9000", "0000"),
  ]) {
    assert.throws(() => refreshMaintenanceFixture(assert.fail, invalid));
  }
});

test("prepare copies one revoked grant without weakening triggers and installs a scoped rollback witness", async () => {
  const { probe, calls } = fixture(before, "0\n", "1\n", "2\n", "f\n", "t\n");
  const signal = AbortSignal.timeout(5000);
  await probe.prepare(signal);
  for (const count of [0, 1, 2])
    assert.equal(await probe.attempts(signal), count);
  assert.equal(await probe.paused(signal), false);
  assert.equal(await probe.paused(signal), true);
  const setup = calls[0].sql;
  assert.match(setup, /current_database\(\).*'browser_test'/);
  assert.match(setup, /current_user.*'postgres'/);
  assert.ok(setup.includes(client));
  assert.match(setup, /INTO STRICT/);
  assert.doesNotMatch(setup, /DISABLE TRIGGER|session_replication_role/i);
  assert.match(setup, /AFTER DELETE ON refresh_families[\s\S]+WHEN \(OLD.id/);
  assert.match(setup, /nextval[\s\S]+RAISE EXCEPTION[\s\S]+pg_sleep\(4\)/);
  const pause = calls.at(-1).sql;
  for (const expected of [
    "pg_stat_activity",
    "darkhorse",
    "WITH expired",
    "DELETE FROM refresh_families",
    "PgSleep",
    "1500",
    "last_value",
  ])
    assert.ok(pause.includes(expected));
  assert.ok(calls.every((c) => c.signal === signal));
});

test("a sweep requires the whole family gone and identical audits and other grants", async () => {
  const { probe } = fixture(before, before, before, after, after);
  await probe.prepare();
  assert.equal(await probe.intact(), true);
  assert.equal(await probe.swept(), false);
  assert.equal(await probe.swept(), true);
  await assert.rejects(probe.intact());
  for (const changed of [
    before.replace("b", "c"),
    after.replace("a", "c"),
    before.replace("3", "2"),
    "private material\n",
  ]) {
    const { probe } = fixture(before, changed);
    await probe.prepare();
    await assert.rejects(
      probe.swept(),
      (error) => !error.message.includes("private"),
    );
  }
});

test("ambiguous observations fail and teardown uses a fresh signal even after setup failed", async () => {
  const { probe, calls } = fixture("private details\n", "1\n2\n", "t\nf\n");
  await assert.rejects(
    probe.prepare(),
    (error) => !error.message.includes("private"),
  );
  await assert.rejects(probe.attempts());
  await assert.rejects(probe.paused());
  const signal = AbortSignal.timeout(10000);
  await probe.cleanup(signal);
  const cleanup = calls.at(-1);
  assert.equal(cleanup.signal, signal);
  assert.match(cleanup.sql, /current_database\(\).*'browser_test'/);
  for (const object of ["TRIGGER", "FUNCTION", "SEQUENCE"])
    assert.ok(cleanup.sql.includes("DROP " + object + " IF EXISTS"));
  assert.doesNotMatch(cleanup.sql, /CASCADE/);
});
