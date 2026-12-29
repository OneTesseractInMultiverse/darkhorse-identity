import { invalidationCatalog } from "./deployment-invalidation-sql.mjs";

// Updating policy_revision fires a deferred administrator check. Pin both
// the normal triggers and the view they resolve before enabling public.
const policyTriggers = `  ('security_state', 'bootstrap_administrator_guard', 17, 'public.require_active_administrator()', 'd8064a5b0ccc6d9005d72e1913b81246fe670db37c93ed2dcb1f3d7db9af405a', 'a026c429ebc3ecb93d4b92da8eac959817bb1ff04dba2f5c22b62e7f20026d7d'),
  ('security_state', 'retain_security_state', 11, 'public.forbid_mutation()', '180e3bea741437195dbc29e2f60b2ff3fb35a32ad025a7a3d7a0a12beaa7bd9d', 'c110e877d187715d3fb367b4782f997c7deac548c5e56be7d92b4b5374230667'),
  ('security_state', 'security_state_transition', 19, 'public.guard_security_state()', '296f4a686e2a928ca38058cfd8be5ba1b2d129c75e70818b2b30ce59c79751c3', 'b6b7618250d780bc2b1427d7a3319f10d9772a3fae6ce84bcb3712ac869925c0')`;

export function policyCatalog({ relations, writes, triggers, ...schema }) {
  const catalog = invalidationCatalog({
    ...schema,
    relations: {
      security_state: {
        singleton: "bool",
        bootstrapped: "bool",
        policy_revision: "int8",
      },
      platform_administrators: { principal_id: "uuid" },
      password_credentials: { credential_id: "uuid", kind: "text" },
      principals: { id: "uuid", active: "bool" },
      credentials: {
        id: "uuid",
        principal_id: "uuid",
        kind: "text",
        revoked: "bool",
      },
      ...relations,
    },
    writes: [...writes, "security_state"],
    pinTriggerDefinitions: true,
    triggers: `${policyTriggers},
${triggers}`,
  });
  return `${catalog}
LOCK TABLE public.eligible_administrators IN SHARE MODE;
SELECT 1 AS dependencies
FROM pg_catalog.pg_class v
WHERE v.oid = 'public.eligible_administrators'::pg_catalog.regclass
  AND v.relkind = 'v' AND v.relowner = CURRENT_USER::pg_catalog.regrole AND v.reloptions IS NULL
  AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.pg_get_viewdef(v.oid), 'UTF8')), 'hex')
      = '8d34d5fa483484de9befe726c04e24705813e83c0fb196cc82971eae7b712749'
\\gset`;
}
