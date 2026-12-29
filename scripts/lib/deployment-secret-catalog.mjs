import { immutableAudit } from "./deployment-invalidation-sql.mjs";
import { policyCatalog } from "./deployment-policy-catalog.mjs";

// Each action locks and validates its own secret table and owner. Pin the
// predicates as well as the names of both partial unique indexes.
function catalog({
  table,
  owner,
  reference,
  ownerKey,
  indexes,
  triggers,
  key,
}) {
  const schema = policyCatalog({
    relations: {
      [table]: {
        id: "uuid",
        [reference]: "uuid",
        verifier: "bytea",
        created_ms: "int8",
        expires_ms: "int8",
        retired: "bool",
      },
      [owner]: { [ownerKey]: "uuid" },
      recovery_secret_audit: {
        id: "int8",
        operation: "uuid",
        completion_sha256: "bytea",
        approval_sha256: "bytea",
        client_secrets: "int2",
        resource_secrets: "int2",
        occurred_ms: "int8",
      },
    },
    writes: [table, "recovery_secret_audit"],
    identities: ["recovery_secret_audit"],
    nullable: ["expires_ms"],
    partialIndexes: Object.keys(indexes),
    triggers: `${triggers},
  ${immutableAudit("recovery_secret_audit", "recovery_secret_immutable", "6c8b171cfe73324b9f1aa1d2869c8af38b69c42cd1b80ef378954fb6b57de688")}`,
    keys: key,
  });
  const checks = Object.entries(indexes).map(
    ([
      name,
      digest,
    ]) => `pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.pg_get_indexdef('public.${name}'::pg_catalog.regclass), 'UTF8')), 'hex') = '${digest}'`,
  );
  return `${schema}
SELECT 1 AS secret_indexes WHERE ${checks.join("\n  AND ")}
\\gset`;
}

export const clientSecretCatalog = catalog({
  table: "oauth_client_secrets",
  owner: "oauth_clients",
  reference: "client_id",
  ownerKey: "id",
  indexes: {
    one_current_client_secret:
      "1677ea29810b0b877de9d99fa86337aba0cf5ff0242e94e2e1a980c9ec3a794f",
    one_overlapping_client_secret:
      "e2203de0072fea83afc4b44d94a6b2c5db33a0b85547d0f87697dc2d8c081903",
  },
  triggers: `  ('oauth_client_secrets', 'client_secrets_policy', 21, 'public.bump_policy_revision()', 'f3f558356c03c99b45cab67174e697412eee00bc357e9486da71332d9f9ad884', '2b855805f4f88a8affcaeada3769b08fc233fdeea787fb6edee1380e46dba457'),
  ('oauth_client_secrets', 'client_secrets_retained', 11, 'public.forbid_mutation()', '180e3bea741437195dbc29e2f60b2ff3fb35a32ad025a7a3d7a0a12beaa7bd9d', '08917aa9778a6faa31b8db3155d112a9bba03e42c3be45143be59ad224ec4347'),
  ('oauth_client_secrets', 'client_secrets_transition', 19, 'public.client_secret_transition()', '75564177d0ba05ecaa63450e81b794c207f0753c0e1825f4998b6dbc3541f4b3', '9784865f0ed43c8a569a4d8f4dd0b1b6b8eed7a4e349723ee02fc3e77e3319d1')`,
  key: `  ('public.oauth_client_secrets', 'FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id)')`,
});

export const resourceSecretCatalog = catalog({
  table: "resource_introspection_secrets",
  owner: "resource_introspection",
  reference: "resource_id",
  ownerKey: "resource_id",
  indexes: {
    resource_current_secret:
      "d119ca28736e626c6c05547af1518d3dc494d087e3c831adb288413a722c6d84",
    resource_overlapping_secret:
      "4af63c9095bb561bfb42d4d0122e41a667ef4cbc9d1f7b01cfb0f2af9e80a000",
  },
  triggers: `  ('resource_introspection_secrets', 'resource_secret_transition', 19, 'public.resource_secret_transition()', '41eab42161613502356518a88e1ae995eb3d20d38e11976048012f65ba409412', 'de0e9e3f08bdbcf020c489d1c47bac07aeb1ea25f0e45a45a395109551adae6e'),
  ('resource_introspection_secrets', 'resource_secrets_policy', 22, 'public.bump_policy_revision()', 'f3f558356c03c99b45cab67174e697412eee00bc357e9486da71332d9f9ad884', '0e0c8db31197fc330a61f7ff58a480a71faf3957962ced7b2a7974435b6abe16'),
  ('resource_introspection_secrets', 'resource_secrets_retained', 11, 'public.forbid_mutation()', '180e3bea741437195dbc29e2f60b2ff3fb35a32ad025a7a3d7a0a12beaa7bd9d', 'dbd705e6c8fe7e732a65291152248ac42a2d27728ef014a13323bac8c8dc388b')`,
  key: `  ('public.resource_introspection_secrets', 'FOREIGN KEY (resource_id) REFERENCES public.resource_introspection(resource_id)')`,
});
