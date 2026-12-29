import { policyCatalog } from "./deployment-policy-catalog.mjs";
import { immutableAudit } from "./deployment-invalidation-sql.mjs";

// PostgreSQL 18 with migrations through 0046. Each trigger pins both its
// procedure body and pg_get_triggerdef under the restricted catalog path.
// In particular, password logout must still be conditional on password kind.
const operatorAudits = [
  "operator_account_audit",
  "operator_directory_audit",
  "operator_catalog_audit",
  "operator_catalog_detail_audit",
  "operator_application_audit",
  "operator_client_audit",
  "operator_client_secret_audit",
  "operator_client_creation_audit",
  "operator_access_detail_audit",
  "operator_access_catalog_audit",
  "operator_client_secret_rotation_audit",
];

const catalog = policyCatalog({
  relations: {
    credentials: {
      id: "uuid",
      principal_id: "uuid",
      kind: "text",
      revoked: "bool",
      created_at: "timestamptz",
    },
    personal_keys: {
      credential_id: "uuid",
      principal_id: "uuid",
      kind: "text",
    },
    recovery_personal_key_audit: {
      id: "int8",
      operation: "uuid",
      completion_sha256: "bytea",
      approval_sha256: "bytea",
      personal_keys: "int2",
      occurred_ms: "int8",
    },
    invitations: { id: "uuid", issuer_credential_id: "uuid", closed: "bool" },
    browser_sessions: { digest: "bytea", credential_id: "uuid" },
    credential_logout_events: { ordering: "int8" },
    ...Object.fromEntries(operatorAudits.map((name) => [name, { id: "int8" }])),
  },
  writes: ["credentials", "recovery_personal_key_audit"],
  identities: ["recovery_personal_key_audit", ...operatorAudits],
  nullable: [],
  partialIndexes: ["one_live_password"],
  triggers: `  ('credentials', 'cancel_revoked_issuer_invitations', 17, 'public.cancel_revoked_issuer_invitations()', '202bb7148533758fcdfbf2b3e3c437a664ad4801c045600483c42d27a5285fcf', '5695e028942dc45334ac0a7bd87b7be6e1c3ca1cc87635866f9edba030156d5c'),
  ('credentials', 'credential_administrator_guard', 17, 'public.require_active_administrator()', 'd8064a5b0ccc6d9005d72e1913b81246fe670db37c93ed2dcb1f3d7db9af405a', 'd9db75131959e3bc28655ec55b70e6320b5fa210da6c0ec181cbe62ba27d6ee6'),
  ('credentials', 'credential_logout_fence', 18, 'public.lock_credential_logout()', '82157d2eaf9238ed3c761487f4b50267bb6768c5f477f014432c256fabf6b443', '8b985167158b6f462924a1a427bea88da374fa91dcb3f92c6d81ea97a3f63000'),
  ('credentials', 'credential_policy_revision', 20, 'public.bump_policy_revision()', 'f3f558356c03c99b45cab67174e697412eee00bc357e9486da71332d9f9ad884', 'e0d7c079be8dc2681187d57018c9c1a2f0f559ad937a5b6c5e62abd338e273cc'),
  ('credentials', 'credential_transition', 19, 'public.guard_credential()', 'ff42ec95bcad01ff84f46bfc6b4358ce0c37da2350d74c86c6d1389f4253c497', '5863bd64c913ad04929062be0272629635e72119ebaad06e316b70104eb943da'),
  ('credentials', 'password_logout', 17, 'public.record_password_logout()', '582548eeba2514e0fd85294b53e95ed0e99181dfb6705903b54230542a11c4eb', '1f4fb112346e78eb675a9311cb45db55c905e6487a607029726b92247ad11b87'),
  ('credentials', 'retain_credential', 11, 'public.forbid_mutation()', '180e3bea741437195dbc29e2f60b2ff3fb35a32ad025a7a3d7a0a12beaa7bd9d', '50c90c1b8409651ff8256aa3693b795be6ac4668bbebde1ec321d163af35c1ff'),
  ${immutableAudit("recovery_personal_key_audit", "recovery_personal_key_immutable", "ab6c3c34f3886bd11e0c8513eb1680cc9d96e367978817bd848b461bcb8a55ed")}`,
  keys: `  ('public.credentials', 'FOREIGN KEY (principal_id) REFERENCES public.principals(id)'),
  ('public.password_credentials', 'FOREIGN KEY (credential_id, kind) REFERENCES public.credentials(id, kind)'),
  ('public.browser_sessions', 'FOREIGN KEY (credential_id) REFERENCES public.credentials(id)'),
  ('public.invitations', 'FOREIGN KEY (issuer_credential_id) REFERENCES public.credentials(id)'),
  ('public.personal_keys', 'FOREIGN KEY (credential_id, kind) REFERENCES public.credentials(id, kind)'),
  ('public.personal_keys', 'FOREIGN KEY (credential_id, principal_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_account_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_directory_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_catalog_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_catalog_detail_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_application_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_client_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_client_secret_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_client_creation_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_access_detail_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_access_catalog_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.operator_client_secret_rotation_audit', 'FOREIGN KEY (actor_credential_id, actor_id) REFERENCES public.credentials(id, principal_id)'),
  ('public.credential_logout_events', 'FOREIGN KEY (credential_id) REFERENCES public.credentials(id)')`,
});

// The normal credential triggers resolve the administrator view and run an
// invitation update even when no invitation matches. Constrain both paths
// before allowing those triggers to resolve any public objects.
export const personalKeyCatalog = `${catalog}
SELECT 1 AS credential_dependencies
WHERE pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.pg_get_indexdef('public.one_live_password'::pg_catalog.regclass), 'UTF8')), 'hex')
      = '880a58228529c2be4e1bb8ba1f092c3f00b3c49995ff04df86ae0b1c232a4e1b'
  AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.invitations'::pg_catalog.regclass AND (t.tgtype & 1) = 0
  )
\\gset`;
