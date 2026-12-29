# Local operator authority

This is the authority inventory for the existing operator interface. The Clap
command tree in [the CLI guide](cli.md) preserves these application operations.
Account and catalog commands require per-command administrator authentication.
Recovery commands verify signed requests against an independently enrolled key.
Other operator commands still use deployment credentials. This does not complete
[#23](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23).
Container location, Unix UID, command spelling, a supplied actor name, and `--yes`
provide no application authority. `--yes` confirms intent only.

The [authenticated command authority matrix](authenticated-operator-authority.md)
defines final checks, state-dependent errors, intentional self-changes and failure
outcomes for password-authenticated account and catalog commands.

## Implemented command and dependency matrix

All operator commands below can run with HTTP stopped. They do not call an
internal HTTP endpoint or start server maintenance workers. Help, version and
invalid syntax use no runtime settings or service connections.

| Command                                                             | Required authority                                                                                                         | Commit or observation boundary                                                                                           |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `serve`                                                             | Configured runtime features and credentials                                                                                | Per-request HTTP authentication and authorization                                                                        |
| `operator account list`                                             | Database, active limiter, fresh administrator password                                                                     | Shared directory query and read audit commit before releasing the page                                                   |
| `operator application list` / `operator client list APPLICATION_ID` | Database, active limiter, fresh administrator password                                                                     | Shared catalog query and read audit commit before releasing the page                                                     |
| `operator client secret list/retire`                                | Runtime database, active limiter, fresh administrator password; retirement also requires confirmation, reason and revision | Read audit before metadata release; retirement, revision and both audits commit together                                 |
| `operator client update APPLICATION_ID CLIENT_ID REVISION`          | Runtime database, active limiter, fresh administrator password, confirmation/reason and revision                           | Shared registration configuration replacement and both audits commit together                                            |
| `operator application create/update`                                | Runtime database, active limiter, fresh administrator password, confirmation/reason and revision for update                | Shared registration mutation and both audits commit together                                                             |
| `operator account show ID`                                          | Database, active limiter, fresh administrator password                                                                     | Verified read and actor audit commit together                                                                            |
| `operator account deactivate/reactivate/revoke-all ID REVISION`     | Same account authority, expected revision, bounded reason                                                                  | Account change and actor audit commit together                                                                           |
| `operator bootstrap`                                                | Nonowner operator database login, unused bootstrap                                                                         | Initial account, credential, membership, flag, and audit commit together                                                 |
| `operator migrate`                                                  | Database-owner login                                                                                                       | Intent, per-migration atomic history/receipt, final batch receipt                                                        |
| `operator migrate inspect OPERATION_ID`                             | Database-owner login                                                                                                       | Read-only primary snapshot of original targets and current history                                                       |
| `operator signing status`                                           | Operator database login, canonical origin, wrapping key                                                                    | Binding creation or validation, then inventory                                                                           |
| `operator signing generate/import/activate/retire`                  | Same signing authority and expected revision                                                                               | Durable intent, atomic binding/change/audit/receipt                                                                      |
| `operator signing inspect OPERATION_ID`                             | Operator journal read privileges                                                                                           | Read-only primary snapshot, database configuration only                                                                  |
| `operator limiter status`                                           | Database and runtime Redis access for active state                                                                         | Point-in-time enforcement observation                                                                                    |
| `operator limiter fence`                                            | Protected database mutation authority                                                                                      | Inactive generation, wait, and audit commit together                                                                     |
| `operator limiter activate`                                         | Database and Redis recovery credential                                                                                     | Durable intent, Redis effect, atomic completion receipt                                                                  |
| `operator limiter inspect OPERATION_ID`                             | Operator journal read privileges                                                                                           | Read-only primary snapshot, no Redis dependency                                                                          |
| `operator recovery begin`                                           | Ed25519 signature from the administrator pinned outside the database and backup                                            | Binding to deployment, issuer, operation and archive. Durable, retryable quarantine receipt                              |
| `operator recovery verify`                                          | Original signed request and matching external quarantine receipt                                                           | Confirms durable quarantine for the selected archive before offline import                                               |
| `operator recovery verify-invalidation`                             | Signed approval for access tokens and refresh families, matching quarantine receipt and current validity window            | Verifies the token approval without changing the database                                                                |
| `operator recovery verify-session-invalidation`                     | Signed approval for browser sessions and authorization codes, matching quarantine receipt and current validity window      | Verifies the session and code approval without changing the database                                                     |
| `operator recovery verify-personal-key-invalidation`                | Signed approval for personal API keys, matching quarantine receipt and current validity window                             | Verifies the personal key approval without changing the database                                                         |
| `operator recovery verify-client-secret-invalidation`               | Signed approval for OAuth client secrets, matching quarantine receipt and current validity window                          | Verifies the client secret approval without changing the database                                                        |
| `operator recovery verify-resource-secret-invalidation`             | Signed approval for resource introspection secrets, matching quarantine receipt and current validity window                | Verifies the resource secret approval without changing the database                                                      |
| `operator recovery review-roles`                                    | Independent signed complete approval and matching external quarantine receipt                                              | Compares one caller-supplied snapshot. The managed command authenticates the snapshot against the sealed restore record. |
| `operator redis status`                                             | Cache and limiter diagnostic credentials                                                                                   | Reachability and configuration, no admission decision                                                                    |
| `operator resource/scope/role/capability list`                      | Runtime database, active limiter and fresh current-administrator password                                                  | Explicit selection, primary shared fence and read audit before bounded metadata output                                   |

The managed Compose commands for [tokens](compose.md#invalidate-restored-access-tokens-and-refresh-families),
[sessions and codes](compose.md#invalidate-restored-browser-sessions-and-authorization-codes),
[personal API keys](compose.md#invalidate-restored-personal-api-keys),
[client secrets](compose.md#invalidate-restored-client-secrets)
and [resource introspection secrets](compose.md#invalidate-restored-resource-introspection-secrets)
each select a verifier that accepts only that action's approval.
The launcher checks the signed digest against the protected restore
completion record, controls the temporary database writer and verifies the seal
before reporting progress.

Signing mutations record [durable intent and completion](signing-operations.md).
Provider binding, revision checks, lifecycle audit, and receipt share the mutation
transaction. `status` can initialize the binding outside this journal, so it
requires confirmation. Publication and verification-retention waits remain mandatory.

[Migration reconciliation](migration-operations.md) preserves a committed prefix after a later
step fails. It does not provide individually authenticated operator attribution.
Signing, limiter, and migration inspection have no human authentication or per-read audit. The limiter
[activation receipt](limiter-activation.md) records the database credential boundary.
A repeated fence starts another wait. Activation cannot reset an active generation
or skip the wait. All operator commands remain subject to their documented grants.

Canonical and compatibility spellings share one dispatch path and confirmation
policy. No command grants application roles, impersonates users, or bypasses the
domain authorization evaluator. Administrator membership and application-resource
access remain separate concepts. Active platform administrators may perform only
the implemented account operations, [bounded catalog reads](operator-catalog.md),
[application writes](operator-applications.md), [client updates](operator-clients.md)
and [credential inventory/retirement](operator-client-secrets.md). This grants no
application-resource authority. Deployments must restrict database credential access.

## Credential separation and limits

The [Compose](compose.md#topology-and-authority) and [Kubernetes](kubernetes.md)
fixtures use independent nonowner runtime and operator database logins. A
separate migrator workload receives only the schema-owner URL and public CA.
Operator workloads receive the nonowner operator URL and recovery credentials.
Neither nonowner role can migrate or edit audit records. Runtime cannot write
selected administrator/signing/limiter records, and operator grants exclude
browser sessions, tokens, client secrets and unrelated application tables.
The explicit [database grant policy](database-authority.md) rejects unsafe role
topology, denies future objects and rebuilds both allowlists atomically.

This remains partial separation: runtime has broad credential/session DML, and
operator bootstrap privileges can create administrator membership through direct
SQL. Both can append misleading audit records. Deployment credentials identify
a credential boundary, not an individual or operation-specific authorization.
Account CLI authentication is additional to these SQL privileges. Other command
groups still rely on trusted deployment authority.

Deliver secrets through the documented protected files/mounts or existing
deployment configuration. Do not put passwords, tokens, database URLs, wrapping
keys or private signing material in command arguments. Limit container exec,
Pod creation, secret access and database-owner access outside the application.
Host/container root and database owners remain trusted. Database owners can alter
stored audit records. Records are not tamper-proof. Kubernetes execution identity
is external evidence and is not automatically verified inside the CLI.

## Required authority work before new privileged capabilities

[#23](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23)
must establish and test the following contracts before the administration groups
planned in #25/#26 ship:

- Routine administration needs verified actor authentication, bounded/recent
  assurance appropriate to the operation, and current operation/target grants.
  Reuse shared attempt limits if passwords are verified. A fresh CLI process
  cannot reset an attempt budget. A platform administrator receives no automatic
  access to application resources or impersonation authority.
- Exceptional recovery needs separately provisioned, bounded credentials and an
  approval/lifecycle contract. For Compose quarantine, the independently enrolled key authorizes one
  signed archive-bound request. Further recovery actions need separate authority.
  See the [recovery enrollment and procedure](compose.md#enroll-the-independent-recovery-administrator).
- Bind grants and actor revocation state to the mutation's coherent authoritative
  transaction. Define in-flight ordering and prove that checks beginning after
  committed revocation/demotion deny the action. Do not cache positive decisions.
- Commit security mutations and authoritative audit together. Audit must record
  the verified actor or identified operator credential, operation, target,
  correlation, relevant revisions, result and required reason without secrets.
  Supplied claims remain unverified. Define retention, read/export access and
  sanitization. Do not silently prune or expose personal audit data.
- Migration, signing, and limiter journals provide durable intent/result recording
  and conservative unknown-outcome handling for their documented scope. Select protected
  out-of-band evidence before claiming recovery with audit storage unavailable.
  No audit-bypass flag or cross-system atomicity claim is permitted.
- Test runtime compromise, stolen operator credentials, forged actor metadata,
  target isolation, self-escalation, concurrent grant reduction, audit failure
  and lost commit responses against actual restricted database roles.

Routine account commands use the password baseline described in
[the account contract](operator-accounts.md). Exceptional recovery, production
privileged assurance level, runtime-compromise containment, and operator audit retention/export policy remain open
decisions in #1/#23. This inventory is not their independent security review.
The design requirements follow [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)
and [logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).
Database role ownership follows [PostgreSQL privileges](https://www.postgresql.org/docs/18/ddl-priv.html).
