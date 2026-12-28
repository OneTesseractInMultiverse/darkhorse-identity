import test from "node:test";
import assert from "node:assert/strict";
import {
  boundarySuite,
  resourceLabels,
  resourceIds,
  boundaryResult,
} from "../../lib/boundary-ci.mjs";
const summary = (passed, ignored = 0, failed = 0, filtered = 0) =>
  `test result: ${failed ? "FAILED" : "ok"}. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; ${filtered} filtered out; finished in 1.00s\n`;
const worker =
  "test multiprocess_worker ... ignored, executed by the separate-process parent scenario with disposable infrastructure\n";
const parent =
  "test separate_processes_share_one_budget_without_shared_connection_pools ... ok\n";
const outageTest =
  "test resource_introspection::redis_cache_outage_keeps_postgres_introspection_authoritative ... ok\n";
const result = (stdout, code = 0, stderr = "") => ({
  code,
  stdout,
  stderr,
  interrupted: false,
  overflow: false,
});
test("only explicit boundary suites and owned Docker identifiers are accepted", () => {
  assert.equal(boundarySuite(["postgres"]), "postgres");
  assert.equal(boundarySuite(["redis"]), "redis");
  assert.equal(boundarySuite(["browser"]), "browser");
  for (const input of [[], ["all"], ["redis", "--skip"], [";echo token"]])
    assert.throws(() => boundarySuite(input));
  assert.deepEqual(resourceLabels(undefined), []);
  assert.deepEqual(resourceLabels("a".repeat(32)), [
    "--label",
    `org.darkhorse.boundary-run=${"a".repeat(32)}`,
  ]);
  for (const value of ["", "a".repeat(31), "a".repeat(33), "-all", "abc\n"])
    assert.throws(() => resourceLabels(value));
  assert.deepEqual(resourceIds(`${"b".repeat(64)}\n`), ["b".repeat(64)]);
  assert.deepEqual(resourceIds(""), []);
  for (const value of [
    "some-container",
    "--all",
    "a".repeat(64) + " x",
    ("b".repeat(64) + "\n").repeat(101),
  ])
    assert.throws(() => resourceIds(value));
});
test("complete suites report actual counts and separately invoked worker handling", () => {
  const pg = boundaryResult("postgres", result(summary(251)));
  assert.equal(pg.status, "passed");
  assert.deepEqual(pg.suites, [
    { passed: 251, failed: 0, ignored: 0, measured: 0, filtered: 0 },
  ]);
  const redis = boundaryResult(
    "redis",
    result(
      summary(5) + worker + parent + summary(34, 1) + summary(1, 0, 0, 289),
      0,
      outageTest,
    ),
  );
  assert.equal(redis.status, "passed");
  assert.equal(redis.worker, "executed by passing parent scenario");
});
test("failed, incomplete, filtered and accidentally skipped execution cannot qualify", () => {
  for (const output of [
    "",
    summary(0),
    summary(1, 1),
    summary(1, 0, 0, 1),
    summary(1, 0, 1),
    summary(1) + summary(1),
  ])
    assert.equal(boundaryResult("postgres", result(output)).status, "failed");
  for (const output of [
    summary(5),
    summary(5) + summary(34, 1),
    summary(5) + worker + summary(34, 1),
    summary(5) + worker + parent + summary(34, 2),
    summary(5) + parent + summary(34, 0),
    summary(5) +
      worker +
      parent +
      summary(34, 1) +
      outageTest +
      summary(1, 0, 0, 289).replace("1 passed", "0 passed"),
    summary(5) +
      worker +
      parent +
      summary(34, 1) +
      outageTest.replace(" ... ok", " ... FAILED") +
      summary(1, 0, 0, 289),
    summary(5) +
      worker +
      parent +
      summary(34, 1) +
      outageTest +
      outageTest +
      summary(1, 0, 0, 289),
  ])
    assert.equal(boundaryResult("redis", result(output)).status, "failed");
  for (const extra of [
    { code: 3 },
    { code: null },
    { interrupted: true },
    { overflow: true },
  ])
    assert.equal(
      boundaryResult("postgres", { ...result(summary(10)), ...extra }).status,
      "failed",
    );
});
test("reports disclose bounded test identifiers and counts rather than failure payloads", () => {
  const raw =
    "postgres://private:credential@host/db\ntest accounts::denied ... FAILED\nsecret-token\n" +
    summary(3, 0, 1);
  const report = boundaryResult("postgres", result(raw, 101));
  assert.deepEqual(report.failedTests, ["accounts::denied"]);
  assert.ok(!JSON.stringify(report).includes("credential"));
  assert.ok(!JSON.stringify(report).includes("secret-token"));
});

test("metadata records bounded version identifiers, never arbitrary command output", async () => {
  const { toolVersions } = await import("../../lib/boundary-ci.mjs");
  assert.deepEqual(
    toolVersions({
      rust: "rustc 1.97.1 (hash date)",
      docker: "29.6.2 / 29.6.2\n",
      openssl: "OpenSSL 3.0.13 date (Library: OpenSSL 3.0.13)",
    }),
    {
      rust: "1.97.1",
      dockerClient: "29.6.2",
      dockerServer: "29.6.2",
      openssl: "OpenSSL 3.0.13",
    },
  );
  assert.throws(() =>
    toolVersions({ rust: "secret", docker: "anything", openssl: "bad" }),
  );
});

const browserPhases = [
  "setup",
  "localization",
  "language-preferences",
  "sign-in",
  "rotation",
  "registration",
  "provider",
  "directory",
  "catalog",
  "personal-keys",
  "profiles",
  "console-language",
  "api-documentation",
  "email",
  "invitations",
  "sessions",
  "logout-revocation",
  "page-security",
];
const objectTest =
  "test real_s3_stores_reencoded_images_and_rejects_corruption_or_missing_objects ... ok\n";
const emailTest =
  "test smtp_requires_trusted_chain_correct_hostname_and_valid_credentials ... ok\n";
const browserNative = objectTest + summary(4) + emailTest + summary(1);
const browserMarkers = browserPhases
  .map(
    (phase) =>
      `DARKHORSE_BROWSER:${phase}:started\nDARKHORSE_BROWSER:${phase}:passed\n`,
  )
  .join("");
const browserComplete = "DARKHORSE_BROWSER_COMPLETED:1\n";
test("browser evidence fails privately on credentials in either captured stream", () => {
  const complete = browserNative + browserMarkers + browserComplete;
  const secret = "deadc0de".repeat(8);
  const basic = Buffer.from(
    `11111111-1111-4111-8111-111111111111:${secret}`,
  ).toString("base64");
  for (const value of [
    secret,
    basic,
    "z".repeat(43),
    "dc_" + "12".repeat(32),
    "da_" + "34".repeat(32),
    "dr_" + "56".repeat(32),
    'client_secret="' + "ab".repeat(32) + '"',
    "Authorization: Basic " + "A".repeat(136),
    "Authorization: Bearer " + "B".repeat(48),
  ]) {
    for (const input of [
      result(complete + `test ${value} ... FAILED\n`),
      result(complete, 0, `rejected request ${value}\n`),
    ]) {
      const report = boundaryResult("browser", input);
      assert.equal(report.status, "failed");
      assert.equal(report.browser.credentialDisclosure, true);
      assert.ok(!JSON.stringify(report).includes(value));
    }
  }
});
test("browser qualification requires every native binary, ordered browser phases and completed teardown", () => {
  const raw = browserNative + browserMarkers + browserComplete;
  const report = boundaryResult(
    "browser",
    result(raw.replace(emailTest, ""), 0, emailTest),
  );
  assert.equal(report.status, "passed");
  assert.equal(report.suites.length, 2);
  assert.equal(report.browser.status, "completed");
  for (const stdout of [
    browserNative,
    browserNative + browserMarkers,
    browserMarkers + browserComplete,
    raw + browserComplete,
    raw + summary(1),
    raw.replace("DARKHORSE_BROWSER:catalog:passed\n", ""),
    raw.replace(
      "DARKHORSE_BROWSER:catalog:started",
      "DARKHORSE_BROWSER:secret:started",
    ),
    raw.replace(summary(4), summary(4, 0, 0, 1)),
    raw.replace(summary(1), summary(0)),
    raw.replace(summary(1), summary(1, 1)),
    raw.replace(emailTest, objectTest),
    raw.replace(objectTest, emailTest),
    raw +
      worker +
      parent +
      outageTest +
      summary(5) +
      summary(39, 1) +
      summary(1, 0, 0, 289),
    raw.replace(browserComplete, "DARKHORSE_BROWSER_COMPLETED:2\n"),
    browserComplete + browserNative + browserMarkers,
  ])
    assert.equal(boundaryResult("browser", result(stdout)).status, "failed");
  for (const extra of [
    { code: 1 },
    { code: null },
    { interrupted: true },
    { overflow: true },
  ])
    assert.equal(
      boundaryResult("browser", { ...result(raw), ...extra }).status,
      "failed",
    );
});
test("browser failure evidence identifies the unfinished phase without payloads", () => {
  const raw =
    browserNative +
    browserMarkers.split("DARKHORSE_BROWSER:catalog:passed")[0] +
    "private-token\n";
  const report = boundaryResult("browser", result(raw, 1));
  assert.equal(report.browser.phase, "catalog");
  assert.equal(report.browser.status, "incomplete");
  assert.ok(!JSON.stringify(report).includes("private-token"));
});
