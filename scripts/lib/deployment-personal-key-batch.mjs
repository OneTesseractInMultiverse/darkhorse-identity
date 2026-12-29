import { personalKeyCatalog } from "./deployment-personal-key-catalog.mjs";
import { recoveryAuditSql } from "./deployment-invalidation-audit.mjs";
import { invalidationSql } from "./deployment-invalidation-sql.mjs";

// Never skip an orphan, revoke another kind, or allow the ordinary
// issuer-revocation trigger to close an invitation in this operation.
const selection = `SELECT policy_revision AS original_revision,
  EXISTS (SELECT FROM ONLY public.credentials WHERE kind = 'personal_key' AND NOT revoked) AS has_keys
FROM ONLY public.security_state WHERE singleton
  AND NOT EXISTS (
    SELECT FROM (SELECT id,principal_id FROM ONLY public.credentials WHERE kind = 'personal_key') c
    FULL JOIN ONLY public.personal_keys k ON k.credential_id = c.id
    WHERE k.kind IS DISTINCT FROM 'personal_key' OR c.principal_id IS DISTINCT FROM k.principal_id
  )
  AND NOT EXISTS (
    SELECT FROM ONLY public.invitations i
    JOIN ONLY public.personal_keys k ON k.credential_id = i.issuer_credential_id
    WHERE NOT i.closed
  )
  AND NOT EXISTS (
    SELECT FROM ONLY public.password_credentials p JOIN ONLY public.personal_keys k ON p.credential_id = k.credential_id
  )
\\gset`;

// A zero-row UPDATE still fires the statement-level policy revision trigger.
// Skip the statement on an empty retry, including after a lost COMMIT reply.
const revoke = `WITH picked AS MATERIALIZED (
  SELECT c.id FROM ONLY public.credentials c
  WHERE c.kind = 'personal_key' AND NOT c.revoked ORDER BY c.id LIMIT 100
), transitioned AS (
  UPDATE ONLY public.credentials c SET revoked = true
  FROM picked p WHERE c.id = p.id AND c.kind = 'personal_key' AND NOT c.revoked
  RETURNING 1
), counts AS (
  SELECT (SELECT pg_catalog.count(*) FROM picked) AS selected,
         (SELECT pg_catalog.count(*) FROM transitioned) AS changed
)
SELECT changed AS personal_keys FROM counts WHERE changed = selected AND selected BETWEEN 1 AND 100
\\gset`;

export function personalKeyBatchSql(database, identity, approval) {
  return invalidationSql(database, identity, approval, {
    catalog: personalKeyCatalog,
    changes: `${selection}
\\if :has_keys
SET LOCAL search_path = pg_catalog, public, pg_temp;
${revoke}
${recoveryAuditSql(database, approval, "personal-keys")}
\\else
\\set personal_keys 0
\\endif`,
    result: `SET LOCAL search_path = pg_catalog, pg_temp;
SELECT pg_catalog.format('%s|%s', :personal_keys,
  EXISTS (SELECT FROM ONLY public.credentials WHERE kind = 'personal_key' AND NOT revoked)) AS result
FROM ONLY public.security_state WHERE singleton
  AND policy_revision = :original_revision::pg_catalog.int8 + CASE WHEN :personal_keys > 0 THEN 1 ELSE 0 END`,
  });
}
