// The caller selects an action. Never derive a verifier, SQL statement or
// journal name from the signed input or restored data.
import { tokenBatchSql } from "./deployment-token-batch.mjs";
import { sessionBatchSql } from "./deployment-session-batch.mjs";
import { personalKeyBatchSql } from "./deployment-personal-key-batch.mjs";

const scopes = new Map([
  [
    "tokens",
    {
      verifier: "verify-invalidation",
      family: "token",
      marker: "",
      batchSql: tokenBatchSql,
      counts: 2,
    },
  ],
  [
    "sessions-codes",
    {
      verifier: "verify-session-invalidation",
      family: "session-code",
      marker: "sessions-",
      batchSql: sessionBatchSql,
      counts: 2,
    },
  ],
  [
    "personal-keys",
    {
      verifier: "verify-personal-key-invalidation",
      family: "personal-key",
      marker: "keys-",
      batchSql: personalKeyBatchSql,
      counts: 1,
    },
  ],
]);

export const invalidationScopes = Object.freeze([...scopes.keys()]);
export function invalidationScope(scope) {
  const spec = scopes.get(scope);
  if (!spec) throw new Error("Unknown recovery invalidation action.");
  return spec;
}
