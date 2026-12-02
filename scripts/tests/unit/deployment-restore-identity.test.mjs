import assert from "node:assert/strict";
import test from "node:test";
import {
  readReservedRestoreIdentity,
  readSealedRestoreIdentity,
} from "../../lib/deployment-restore-identity.mjs";

const database = "dh_recovery_82ed9a1c2cab4570a14fc669542da2c8";
const owner = "dh_restore_82ed9a1c2cab4570a14fc669542da2c8";
const readers = [readReservedRestoreIdentity, readSealedRestoreIdentity];
const response = (stdout) => async () => ({ code: 0, stderr: "", stdout });

test("both identities preserve every bit of the server's int8 and oid", async () => {
  for (const read of readers) {
    for (const [row, system_identifier, database_oid] of [
      ["1|1\n", "1", "1"],
      ["9223372036854775807|4294967295\n", "9223372036854775807", "4294967295"],
      ["-9223372036854775808|16421\n", "9223372036854775808", "16421"],
      ["-1|16390\n", "18446744073709551615", "16390"],
    ]) {
      assert.deepEqual(await read({}, database, {}, response(row)), {
        system_identifier,
        database_oid,
      });
    }
  }
});

test("missing, ambiguous, malformed or overflowing catalog output cannot establish identity", async () => {
  for (const read of readers) {
    for (const row of [
      "",
      "0|1\n",
      "-0|1\n",
      "1|0\n",
      "01|1\n",
      "1|01\n",
      "1|-1\n",
      "9223372036854775808|1\n",
      "-9223372036854775809|1\n",
      "1|4294967296\n",
      "1|1\n2|2\n",
      "1|1|1\n",
      "1|1\n\n",
      "warning\n1|1\n",
    ]) {
      await assert.rejects(read({}, database, {}, response(row)), /identity/);
    }
  }
});

test("only a canonical UUIDv4-derived target may reach the database client", async () => {
  for (const read of readers) {
    let calls = 0;
    for (const target of [
      undefined,
      "postgres",
      owner,
      database.toUpperCase(),
      database + "'",
      database + "\n",
      database.replace("4570", "1570"),
      database.replace("a14f", "714f"),
    ]) {
      await assert.rejects(
        read({}, target, {}, async () => ++calls),
        /database/i,
      );
    }
    assert.equal(calls, 0);
  }
});

test("both phases read only trusted maintenance catalogs with bounded commands", async () => {
  for (const read of readers) {
    let query;
    await read({}, database, {}, async (_stack, args, options) => {
      assert.equal(args[args.indexOf("-U") + 1], "postgres");
      assert.equal(args[args.indexOf("-d") + 1], "postgres");
      for (const arg of ["-X", "-w", "timeout", "ON_ERROR_STOP=1"])
        assert.ok(args.includes(arg), arg);
      assert.ok(args.some((arg) => /^PGCONNECT_TIMEOUT=[1-9]/.test(arg)));
      const settings = args.find((arg) => arg.startsWith("PGOPTIONS="));
      for (const setting of [
        "default_transaction_read_only=on",
        "search_path=pg_catalog",
        "lock_timeout=",
        "statement_timeout=",
      ])
        assert.ok(settings.includes(setting), setting);
      assert.equal(options.capture, true);
      query = options.input;
      return { code: 0, stdout: "1|1\n", stderr: "" };
    });
    for (const expected of [
      "pg_catalog.pg_control_system()",
      "pg_catalog.pg_database",
      database,
      "datdba",
      "datistemplate",
    ])
      assert.ok(query.includes(expected), expected);
    if (read === readReservedRestoreIdentity) {
      assert.match(query, /NOT d\.datallowconn/);
    } else {
      assert.match(query, /AND d\.datallowconn/);
      // Unknown backend types fail closed. A restore role is checked in every
      // database, regardless of backend type.
      assert.match(
        query,
        /FROM pg_catalog\.pg_stat_activity s\s+WHERE \(s\.datid = d\.oid AND s\.backend_type IS DISTINCT FROM 'autovacuum worker'\)\s+OR s\.usesysid IN /,
      );
      for (const expected of [
        owner,
        "pg_catalog.pg_authid",
        "rolcanlogin",
        "rolpassword IS NULL",
        "pg_catalog.pg_auth_members",
        "pg_catalog.pg_stat_activity",
        "pg_catalog.has_database_privilege",
        "pg_catalog.aclexplode",
        "darkhorse_runtime",
        "darkhorse_operator",
        "darkhorse_owner",
      ])
        assert.ok(query.includes(expected), expected);
    }
  }
});

test("catalog failures retain the target name without exposing client diagnostics", async () => {
  for (const read of readers) {
    for (const connect of [
      async () => ({ code: 2, stdout: "1|1\n", stderr: "private diagnostic" }),
      async () => {
        throw new Error("private diagnostic");
      },
    ]) {
      await assert.rejects(read({}, database, {}, connect), (error) => {
        assert.match(error.message, new RegExp(database));
        assert.doesNotMatch(error.message, /private diagnostic/);
        return true;
      });
    }
  }
});
