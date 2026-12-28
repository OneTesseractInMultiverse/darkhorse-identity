import assert from "node:assert/strict";
import test from "node:test";
import { checkedResponse } from "../../lib/provider-disclosure.mjs";

const client = "11111111-1111-4111-8111-111111111111";
const secret = "ab".repeat(32);
const basic = Buffer.from(`${client}:${secret}`).toString("base64");
const code = "dc_" + "cd".repeat(32);
const proof = "p".repeat(43);
const token = "da_" + "ef".repeat(32);
const check = (response) =>
  checkedResponse(
    Promise.resolve(response),
    client,
    secret,
    code,
    proof,
    token,
  );

test("provider responses reject submitted credentials before assertions can print them", async () => {
  for (const value of [
    secret,
    basic,
    encodeURIComponent(basic),
    code,
    proof,
    token,
  ]) {
    for (const response of [
      { status: 400, body: { error: { detail: [`input ${value}`] } } },
      { status: 401, headers: { "www-authenticate": `Basic ${value}` } },
      { status: 200, body: { active: false, [value]: true } },
      { status: 200, body: null, headers: { "set-cookie": [`sid=${value}`] } },
    ]) {
      await assert.rejects(
        check(response),
        (error) =>
          error.message === "Provider response exposed a credential." &&
          !error.stack.includes(value) &&
          !JSON.stringify(error).includes(value),
      );
    }
  }
});

test("provider checks preserve public metadata, fresh issuance and empty revocation", async () => {
  for (const response of [
    {
      status: 200,
      body: { client_id: client, active: true, token_type: "Bearer" },
    },
    { status: 200, body: { access_token: "da_" + "55".repeat(32) } },
    { status: 200, body: null },
    { status: 401, body: { error: "invalid_client" } },
  ])
    assert.ok((await check(response)) === response);
});

test("errors and headers cannot introduce an unrelated credential", async () => {
  const other = "dr_" + "ab12".repeat(16);
  for (const response of [
    { status: 400, body: { error: "invalid_grant", description: other } },
    { status: 200, headers: { location: "/?credential=" + other } },
  ])
    await assert.rejects(check(response), {
      message: "Provider response exposed a credential.",
    });
});
