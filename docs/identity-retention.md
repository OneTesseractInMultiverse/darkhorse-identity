# Identity record lifecycle and retention

This inventory is the policy boundary for [issue #33](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/33). It records primary-database authority, foreign-key relationships, and the row-limited cleanup implemented for authorization requests, legacy access tokens, terminal authorization codes and disposable logout work. Browser-session, consent, audit, logout-event and relying-party reference retention remain separate policies.

Logical expiry and physical row retention are separate policies. A row past its protocol expiry must already fail authorization checks; deletion additionally follows credential dependencies. Cleanup uses protocol expiries and existing refresh-family retention, without adding a guessed universal grace period.

## Dependency map

```mermaid
flowchart LR
  S[Browser session]
  R[Authorization request]
  G[Authorization resource grant]
  C[Authorization code]
  A[Access token]
  F[Refresh family]
  T[Refresh token generation]
  SA[Session audit]
  RP[Relying-party session reference]
  TA[Token audit]
  CO[OAuth consent]
  CA[Consent audit]

  S -->|bound_session FK| R
  R -->|ON DELETE CASCADE| G
  S -->|session_digest FK| C
  C -->|code_digest FK| A
  C -->|code_digest FK| F
  F -->|ON DELETE CASCADE| T
  T -->|generation FK, ON DELETE CASCADE| A
  S -->|target and actor FKs| SA
  S -->|session_id FK| RP
  RP -->|redemption FK| TA
  CO -.->|change snapshot; no direct row FK| CA
```

Solid arrows show foreign keys; a relationship without an explicit cascade blocks parent deletion while the child exists. The dotted line marks an audit snapshot by principal/client, not a direct consent-row foreign key. Audit references are retained; they are not cleanup cascades. Source contracts are in migrations [0004](../crates/adapters/migrations/0004_browser_sessions.sql), [0007](../crates/adapters/migrations/0007_authorization_requests.sql), [0008](../crates/adapters/migrations/0008_code_exchange.sql), [0012](../crates/adapters/migrations/0012_refresh_rotation.sql), [0013](../crates/adapters/migrations/0013_session_management.sql), [0016](../crates/adapters/migrations/0016_relying_party_sessions.sql), [0035](../crates/adapters/migrations/0035_authorization_expiry_order.sql) and [0037](../crates/adapters/migrations/0037_identity_credential_cleanup.sql).

## Current records and future eligibility

| Record class                     | Current authority and expiry                                                                                                                                             | References and evidence                                                                                                                                                                  | Current physical cleanup                                                                                                                                                                                                                                                                                                                                                                           | Future deletion eligibility                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser sessions                 | `expires_ms` is fixed at creation and bounded to eight hours. Revocation is terminal. Live checks also evaluate the account, credential epoch and current primary state. | Authorization requests, authorization codes, immutable session audit target/actor references, immutable relying-party session references, and session logout intents.                    | No session-row cleanup.                                                                                                                                                                                                                                                                                                                                                                            | Only after the stored expiry or revocation, dependent requests/codes/credential families and logout work are handled, and audit and relying-party references have a reviewed retention representation. Existing session cookies and tokens must remain rejected throughout. |
| Authorization requests           | Five-minute lifetime; approval, binding and terminal state are monotonic.                                                                                                | Optional resource grants reference the request and cascade with its removal. A bound browser session is a child-to-parent foreign key; deleting the request does not delete the session. | Authentication-enabled server instances run a sweep every 60 seconds, including while OIDC endpoints are disabled. Each database transaction deletes at most 100 expired rows, skips rows locked by active transactions or another worker, and has a 500 ms lock timeout and 2 s statement timeout. A sweep stops after ten full batches. New authorization requests also prune one bounded batch. | Expired rows are eligible at `expires_ms <=` primary database time. The existing five-minute protocol expiry is sufficient because authorization requests have no replay/audit foreign keys; resource-grant children are removed by their declared cascade.                 |
| Authorization codes              | Sixty-second lifetime and one-use consumption. A consumed row supplies the current replay path while a dependent credential exists.                                      | Access tokens and refresh families reference the code. Token audit records retain principal/client/event, but not the code digest.                                                       | A scheduled sweep runs after refresh-family and legacy access-token cleanup. It deletes at most 100 rows per transaction and 1,000 per minute, skipping locked rows. It removes a code only after expiry and only when no access-token or refresh-family child remains. Lock timeout is 500 ms; statement timeout is 2 s.                                                                          | Eligible at `expires_ms <=` primary database time after all credential children are gone. Replay evidence remains while an access token or refresh family can still be active; once all such credentials are terminal, retries receive the generic invalid-grant outcome.   |
| Access tokens                    | At most five minutes; revocation is terminal. Introspection checks current primary authority, grant and expiry.                                                          | Each row references an authorization code. Refresh-issued access rows also reference a refresh generation and cascade when that generation is removed.                                   | Legacy rows (`refresh_generation IS NULL`) are removed in a scheduled sweep after refresh-family cleanup. At most 100 rows per transaction and 1,000 per minute; locked rows are skipped. Rows bound to refresh generations are retained for the existing family sweep. Lock timeout is 500 ms; statement timeout is 2 s.                                                                          | Legacy rows are eligible at `expires_ms <=` primary database time. Refresh-bound rows remain until the family cleanup removes them with their generation.                                                                                                                   |
| Refresh families and members     | A family ends no later than eight hours after original authentication. A member lasts at most 15 minutes and cannot outlive the family.                                  | The family references its root code. Family deletion cascades to refresh members and their access rows.                                                                                  | Existing sweep waits until 24 hours after family expiry, removes at most ten families per batch, skips busy roots and attempts at most ten batches per minute while the provider is active. The root authorization code remains.                                                                                                                                                                   | Retain the current rule unless a separately measured and reviewed policy change is made. Coordinate any code cleanup after the family has been removed. See [refresh maintenance](refresh-tokens.md#migration-and-maintenance).                                             |
| Consent grants                   | No time-based expiry is defined. Current grant changes are authoritative policy transitions.                                                                             | Consent rows reference principal and client. Immutable consent audit records retain grant-change history.                                                                                | No generic consent cleanup.                                                                                                                                                                                                                                                                                                                                                                        | Only under explicit consent-revocation semantics, while preserving the audit trail and avoiding resurrection after restore.                                                                                                                                                 |
| Relying-party session references | Immutable mapping of issuer, client, principal and browser session to the `sid` included in new ID tokens.                                                               | References provider issuer, browser session/principal and client; redemption audit rows and logout deliveries reference the mapping.                                                     | No deletion path. Retained through back-channel notification expansion, retries and payload cleanup.                                                                                                                                                                                                                                                                                               | Requires a separately reviewed representation for immutable redemption history and notification context. Local revocation or terminal delivery does not authorize association deletion.                                                                                     |
| Audit records                    | Historical evidence; not an authorization cache.                                                                                                                         | Session, token, consent, policy and logout audit records have immutable update/delete protections. Session audit and new token-redemption audit rows also have restrictive foreign keys. | No audit deletion or archival worker is part of this issue.                                                                                                                                                                                                                                                                                                                                        | Retention, export and any archival representation remain under [issue #23](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23). Any schema change must keep audit records immutable and preserve their meaning.                                       |

Principals, credentials, applications, OAuth clients and access-catalog records are outside a generic expiry sweep. They carry durable ownership, policy or audit relationships and use their own deactivation/revision contracts.

## Logout dependencies and retention

The PostgreSQL regression suite exercises cleanup across all four disposable
queues: batch limits, held row locks, queued children, rollback, immutable history
and later expansion from a retained credential event. A harness gated by the
`postgres-tests` feature calls the same cleanup coordinator with an explicit time
to check the exact seven-day boundary and one millisecond beyond it. It holds the
normal authority fence and transaction; default builds do not expose the harness,
and the production claim path continues to read primary database time.

Each integration fixture owns a randomly named database and removes it on normal
completion or unwinding, including when an independent connection remains open.
Cleanup targets that exact database, has a five-second deadline, and fails the
test if removal fails. The standalone runner checks that no owned test databases
remain before proceeding. Its Percona storage uses bounded tmpfs mounts for all
six image-declared volumes, with a 2 GiB database limit and rotated container logs.
The outer runner still removes the owned container and network on failure or
interruption. These test-resource controls do not delete operational databases.

Migrations [0042](../crates/adapters/migrations/0042_logout_delivery.sql), [0043](../crates/adapters/migrations/0043_account_logout.sql) and [0044](../crates/adapters/migrations/0044_credential_logout.sql) add notification work and retained history. These records do not replace primary session, account or credential authority. A local revocation takes effect independently of delivery success.

```mermaid
flowchart LR
  P[Principal]
  CR[Credential]
  S[Browser session]
  RP[Relying-party session reference]
  AI[Account logout intent]
  E[Immutable credential logout event]
  CI[Credential logout intent]
  SI[Session logout intent]
  D[Logout delivery]
  V[Immutable destination revision]
  LA[Immutable logout audit]

  P -->|principal_id FK| AI
  P -->|principal_id FK| E
  CR -->|credential_id FK| E
  E -->|ordering and created_ms FK| CI
  S -->|session_id FK| SI
  SI -->|intent_id FK| D
  RP -->|sid FK| D
  V -->|client_id and revision FK| D
  AI -.->|original ordering and time copied| SI
  E -.->|original ordering and time copied| SI
  D -.->|delivery_id snapshot; no FK| LA
```

Solid arrows show restrictive foreign keys; none of these edges cascades a deletion. Dotted arrows show copied values, not foreign keys. Account roots reference a principal, not their generated session intents. A credential queue row references its immutable event; deleting the queue row does not delete the event. Destination revisions also reference an OAuth client, and logout audit rows can reference a client and actor principal.

| Record class                                            | Role and retained dependencies                                                                                                                                                                                                                                                                                      | Current physical cleanup                                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account logout intents (`logout_account_intents`)       | Disposable expansion roots for an invalidated principal epoch. Their ordering and original `created_ms` are copied into session intents unless an earlier matching credential event supplies the snapshot. Expansion advances over at most 100 sessions per selected root, including sessions without RP bindings.  | At most 100 expanded roots per cleanup call when `created_ms < database_now - 7 days`. Unexpanded roots remain. Child intents retain their copied snapshot after root removal; no child deletion cascades.                        |
| Credential logout intents (`logout_credential_intents`) | Disposable cursor/expansion state keyed by immutable credential event ordering and creation time. Expansion reads the event's credential, principal and epoch, and visits at most 100 sessions per selected root.                                                                                                   | At most 100 expanded roots per cleanup call under the same strict seven-day cutoff. Unexpanded roots and the underlying immutable events remain.                                                                                  |
| Credential logout events (`credential_logout_events`)   | Immutable password-revocation facts, inserted atomically with the credential queue root. Each retains the credential, principal, epoch, transaction ordering, original time and database role. Later account expansion or individual logout can still use an earlier matching event after credential queue cleanup. | No deletion or archival path. Update/delete protection and credential/principal foreign keys remain. The seven-day queue rule does not apply to this history.                                                                     |
| Session logout intents (`logout_intents`)               | Disposable per-session expansion state. References the browser session. `destination_order`, when present, is a copied source ordering, not a foreign key to an account or credential root. `created_ms` preserves the selected source time. Delivery children reference this intent.                               | At most 100 expanded roots per cleanup call under the seven-day cutoff, and only when **no delivery child remains**, including terminal children. Unexpanded roots remain.                                                        |
| Logout deliveries (`logout_deliveries`)                 | Pending/retry work or terminal payload. References its session intent, immutable RP association and immutable destination revision. Stores the original creation time and next attempt/lease time. Attempts stop at eight or 24 hours from original creation.                                                       | At most 100 terminal payloads (`delivered`, `failed`, `cancelled`) per cleanup call under the seven-day cutoff. Queued rows are excluded even if old. Retention is measured from original creation, not from terminal completion. |
| Logout destination revisions (`logout_destinations`)    | Immutable client registration history, ordered with logout roots/events. Expansion selects the latest revision preceding the source ordering; existing deliveries retain their selected revision.                                                                                                                   | No deletion or archival path; update/delete protection remains. A changed destination cancels old work instead of redirecting it.                                                                                                 |
| Logout audit (`logout_audit`)                           | Immutable configuration and delivery-attempt/outcome evidence. `delivery_id` and revision are historical values, not foreign keys to disposable payloads or destination revisions; client and actor references remain restrictive.                                                                                  | No deletion or archival path. Removing a delivery does not remove its audit records.                                                                                                                                              |

[Queue claims](../crates/adapters/src/postgres/logout/queue.rs) take the shared primary-authority fence, read database time, expand at most one root of each kind, and run cleanup in the same transaction before selecting a delivery. Cleanup removes account roots, credential roots, terminal deliveries and then empty session roots, each with its own 100-row limit and `FOR UPDATE SKIP LOCKED`. The four deletion limits are per claim transaction, not a combined 100-row limit or a per-minute allowance.

Expansion copies the original time into delivery `created_ms` and `next_ms`. The [delivery policy](../crates/domain/src/logout.rs) computes the 24-hour deadline from that original time; queue cleanup or delayed expansion cannot start a new delivery window. Immutable credential events remain available after their disposable roots are removed. Ordinary access-token and authorization-code cleanup removes neither browser sessions nor RP associations, logout work or immutable evidence. These relationships do not require keeping an expired code after all its access-token and refresh-family children are gone.

## Cleanup rules

1. Compute eligibility from explicit database time and category-specific cutoffs. Do not use a process clock or infer retention from protocol token lifetime alone.
2. Sweep in dependency order: expired refresh families first (their generation-bound access rows cascade), then expired legacy access tokens, then expired authorization codes with no remaining child. Use bounded batches and skip-on-contention behavior.
3. Keep current authorization checks on the primary. Cleanup state never grants access, changes consent or reduces the immediate effect of a committed revocation.
4. Preserve audit rows and necessary replay evidence. Do not disable immutable triggers, cascade through audit tables, reuse identifiers or reset bootstrap state to make rows deletable.
5. Treat cancellation, shutdown, uncertain command outcomes and backup restoration as first-class cases. A later sweep must recompute eligibility against restored primary state; a partial batch must not remove its audit or replay dependencies.
6. Add only aggregate, bounded backlog/age/deletion/failure metrics. Do not label metrics with principals, clients, identifiers, queries or credentials.

The packaged Compose boundary test backs up a stopped identity stack, restores the
archive into a separate database that denies the runtime, operator and migration-owner logins, and compares
the source/restored table inventory and row counts for sessions, session audits,
codes, access and refresh credentials, consents, relying-party session references
and token audits. It also compares all seven logout tables through bounded,
secret-free projections: immutable credential events, destination revisions,
account/credential/session intents, delivery state and audit. Session and credential
bindings, copied source order/times, pending/completed expansion cursors and both
sequence positions must survive exactly. Real UPDATE and DELETE probes confirm
that restored immutable-history triggers still reject mutation. The packaged
fixture passed locally on **2026-11-24**. The restored database stayed offline from the API and delivery workers.
See [the Compose qualification and limits](compose.md#backup-and-quarantined-restoration).

A later revocation or permission reduction can be absent from a valid archive.
The managed Compose recovery command verifies an archive-bound request against an Ed25519 key enrolled outside the backup. Its quarantine receipt survives process and container restarts. The managed restore verifies that receipt against the staged archive and imports the approved bytes into an operation-specific database for offline inspection. A scoped restore can retain one principal’s account status, administrator membership, application status, role assignments and role-to-capability mappings for comparison with a current independent approval. [Scoped role review](compose.md#compare-restored-application-roles-with-a-current-approval). [Recovery enrollment and procedure](compose.md#enroll-the-independent-recovery-administrator).

The [recovery inventory](compose.md#inspect-the-recovery-inventory) records
bounded row counts during import. Use it to identify credential stores and
delivery queues that require reconciliation. It includes historical rows.
A zero count cannot demonstrate that the backup includes a later revocation.

[Signed token invalidation](compose.md#invalidate-restored-access-tokens-and-refresh-families)
marks restored access tokens and refresh families revoked in bounded batches.
It retains refresh members, earlier receipts and original expiry times. An
interrupted batch may have committed. Retry under current approval to reconcile
the remaining rows.

[Session and code invalidation](compose.md#invalidate-restored-browser-sessions-and-authorization-codes)
requires its own signed approval. It marks restored browser sessions revoked
and authorization codes consumed, including expired rows. It preserves the rows,
authorization requests, prior audit history, relying-party references and logout
queues. No logout notifications are created. Migration [0045](../crates/adapters/migrations/0045_recovery_invalidation_audit.sql)
retains one aggregate record for each nonempty batch. The record contains
the operation UUID, completion and approval digests, both counts and database
time. It contains no session handles, authorization codes or user identifiers.
There is no automatic deletion policy for these records.

[Personal API key invalidation](compose.md#invalidate-restored-personal-api-keys)
requires a separate signed approval. It revokes the restored credentials,
including expired and nonexpiring keys, while retaining metadata, verifiers,
resource grants and the original user audit history. Migration
[0046](../crates/adapters/migrations/0046_recovery_personal_key_audit.sql)
retains one aggregate receipt per nonempty batch with the operation UUID,
completion and approval digests, number of keys revoked and database time.
It stores no key or user identifiers. These receipts have no automatic
deletion policy.

[Client secret retirement](compose.md#invalidate-restored-client-secrets)
and [resource introspection secret retirement](compose.md#invalidate-restored-resource-introspection-secrets)
each require a separate signed approval. They retain the original secret
rows, verifiers, creation and expiry times, registrations and audit history.
Migration [0047](../crates/adapters/migrations/0047_recovery_secret_audit.sql)
retains one aggregate receipt per nonempty batch with the operation UUID,
completion and approval digests, retirement counts and database time. Only
the approved type has a positive count. Receipts contain no secret values,
verifiers or registration identifiers and have no automatic deletion policy.

Keep service quarantined until an independently trusted recovery administrator
has reconciled current authority and invalidated restored credentials. The
reopening design requires credential replacement and fresh authentication.
The periodic sweeps use restored primary-database time and cannot reconstruct a
missing revocation. See the [recovery acceptance criteria](compose.md#returning-to-service).

## Retention work still open

- How session audit keeps its immutable target and actor references if the browser-session row eventually becomes eligible for deletion.
- Archiving RP associations, immutable credential logout events and logout audit/configuration history. Disposable account/credential roots, terminal delivery payloads and expanded empty session intents have the seven-day cleanup described above; immutable history and associations remain retained.
- Which consent snapshots remain in the live table versus an approved immutable archive.
- Restore-to-service qualification and organization-specific retention for audit, consent and session references. The Compose fixture verifies the quarantined logout checkpoint and existing lifecycle row counts; serving safety remains unqualified. Credential sweeps recompute eligibility against restored primary database time, while stale metrics or pre-restore sweep state is never an authority.

The authorization-request, legacy access-token and terminal authorization-code sweeps check primary database time while holding the shared primary-authority fence. A delay or failure in cleanup never extends a credential's protocol lifetime or grants access. Lock contention, statement failure and shutdown leave the batch retryable. Credential removal follows refresh-family dependencies; a family or token row that could still affect authorization blocks code deletion. The queries emit no per-record logs or metric labels.

Migration 35 replaces the single-column authorization-expiry index with a B-tree
on `(expires_ms, digest)`. The second key matches the cleanup query's stable
tie-breaking order. On a large synthetic set with identical expiry times, the
single-column index made PostgreSQL read and incrementally sort the entire
expired set to obtain each 100-row batch. The composite key lets the bounded
scan follow both ordering columns. This changes no request data or expiry
semantics. The migration is transactional and uses the repository's ordinary
index-build path, so database operators should account for its write-lock window
when upgrading a deployment with a large request table.

Migration 37 replaces the access-token expiry index with a partial composite
index on `(expires_ms, digest)` for legacy rows and adds the same ordered index
for authorization codes. This keeps refresh-generation access rows out of the
legacy-token scan and lets each bounded query read its stable expiry order.
Index creation uses the repository's transactional migration path; operators
should account for the index-build write-lock window and added index storage
when upgrading a large credential population.

When a scheduled sweep deletes rows or observes expired backlog, the server emits one structured stderr event with fixed fields:

```text
maintenance authorization_request_cleanup status=ok batches=10 deleted=1000 backlog_remaining=true oldest_expired_age_ms=... duration_ms=...
```

`batches` and `deleted` describe that scheduled sweep only; authorization-start transactions may independently remove one batch and are not included. `duration_ms` is wall time for the OIDC sweep, including its bounded database transactions, and excludes the separate refresh-family sweep. `backlog_remaining` means at least one expired row was visible after the last batch in its SQL statement snapshot. This is a lower-bound signal, not an exact queue count; another worker may have the row locked or be deleting it. `oldest_expired_age_ms` is an aggregate age derived from primary database time and the oldest expired row observed in the processed or remaining set. Failed sweeps include the same aggregate duration and a fixed `error=unavailable` field, then retry at the next interval. Empty successful sweeps are silent. These are bounded log observations, not a Prometheus/OpenTelemetry exporter or a complete count of cleanup initiated by request traffic.

The real PostgreSQL scale test seeds 20,000 expired and 20,000 live synthetic requests. One scheduled pass reports no more than ten batches and 1,000 deletions, preserves every live row, and reports aged remaining work. This demonstrates the configured work bound at that fixture size; it does not establish production latency, query-plan stability, vacuum/WAL impact, or interference with login, introspection, and security writes.

The PostgreSQL boundary suite also terminates the cleanup transaction's backend
while its delete trigger is blocked. It verifies the expired row remains after
the interrupted transaction rolls back, removes the test-only blocker, and
confirms a later sweep deletes the row. This exercises recovery from an
uncertain in-flight cleanup command; it does not simulate a database-host crash
or replace backup/restore qualification.

The access-token and authorization-code sweep tests use a separate 205-row
expired fixture. They hold one candidate row open while a sweep deletes its
100-row limit, then run two workers against the remaining backlog and verify
each stays within its batch limit and the combined work removes each eligible
row once. The same checks run for codes after token children have been removed.
Injected token-delete failure rolls back the batch, while terminating a backend
blocked during code deletion preserves the row for a later successful sweep.
These tests validate row-level contention, retry and transaction recovery for
the credential categories; they do not qualify a database-host crash or
backup/restore to service.

Credential cleanup emits fixed aggregate events such as
`maintenance legacy_access_token_cleanup status=ok batches=... deleted=...`
and `maintenance authorization_code_cleanup status=ok ...`. A failed category
is retried at the next interval; the independent categories still run. Empty
sweeps are silent. Age and backlog fields are lower-bound observations from
primary-database snapshots, not exact queue sizes.

`make benchmark-lifecycle-baseline` adds a separate restricted-runtime profile.
It provisions real browser/OIDC credentials, inserts 20,000 expired and 20,000
live synthetic requests into the disposable benchmark database, and runs the
60-second cleanup worker alongside the paced introspection, permission
reduction, and revocation phases. Reports include the aggregate cleanup event,
phase overlap and latency, the query planner's bounded-selection and deletion
plans, authorization-request table-size and vacuum-stat snapshots, and the
existing per-phase PostgreSQL statement/WAL and Rust-stage observations. The
selection plan is analyzed against the fixture; the deletion CTE is explained
without executing it. Only a bounded projection of plan nodes is kept, without
query text. The disposable benchmark owner creates fixtures; server traffic
uses the restricted `darkhorse_runtime` role.

Use the adjacent `profile-baseline` workload as a directional control for
traffic without the large expired backlog. These local, single-host runs do not
establish a deployment capacity or SLO. They do not model multiple server
instances, disk-cold behavior, prolonged autovacuum/vacuum interaction, backup
growth, or production arrival distributions. Vacuum tuple counts and relation
bytes are point-in-time snapshots, not a long-term storage-growth forecast.

## Local lifecycle profile — 2026-09-27

Two control runs and two cleanup runs were collected from clean source commit
`b20be9207d988e1d5a6588bfdc8bb342e71c3f2c` with the same five-connection
`darkhorse_runtime` profile. The full aggregate reports and bounded query plans
are in the [lifecycle measurement record](measurements/authorization-cleanup-lifecycle-2026-09-27.json).

| Run       | Authorized introspection p95 at 200/s |   800/s | 1,600/s | Scheduled sweep |
| --------- | ------------------------------------: | ------: | ------: | --------------: |
| Control 1 |                               16.2 ms | 57.7 ms | 48.0 ms |               — |
| Cleanup 1 |                               42.7 ms | 49.0 ms | 48.2 ms |           43 ms |
| Control 2 |                               10.5 ms | 44.6 ms | 42.8 ms |               — |
| Cleanup 2 |                               18.1 ms | 45.6 ms | 52.2 ms |           35 ms |

Each cleanup run deleted exactly its 1,000-row budget from the expired backlog,
left 19,000 expired rows for later passes, preserved all 20,000 live requests,
and overlapped the concurrent revocation phase. The post-migration candidate
plan used `authorization_expiry` and returned 100 rows after reading 100 index
entries in 0.106–0.132 ms. The exploratory pre-migration plan read 20,000
same-expiry rows through an incremental sort in 8.887 ms. That earlier plan
probe had dirty source and is marked as such in the record; the four workload
runs used clean source.

The relation heap measured 10.25 MB in these fixtures. Total relation and index
size was 13.24 MB before the composite index and 15.70–15.72 MB after it, a
roughly 2.47 MB increase for this 40,000-row fixture. After one cleanup pass,
PostgreSQL estimated 1,000 dead tuples and reported no autovacuum during the
short run. Treat these as local observations, not scale projections. The 200/s
authorized p95 varied by more than 20 ms within the cleanup runs, and both
profiles returned substantial `unavailable` responses at 800/s and 1,600/s.
These samples do not establish a causal latency change, supported request rate,
or production capacity; more controlled repetitions and longer vacuum/storage
measurements remain open work.

Sessions, consent, audit and relying-party references still have no deletion path. Their retention and failure boundaries remain open in #33; the credential sweeps do not imply authorization to delete those records.

## Sources

- [Session validity and management](sessions.md)
- [Refresh rotation and existing family maintenance](refresh-tokens.md#migration-and-maintenance)
- [Back-channel logout session references](backchannel-logout.md)
- [Request and code redemption transactions](../crates/adapters/src/postgres/oidc/writes.rs)
- [Refresh-family maintenance transaction](../crates/adapters/src/postgres/tokens/refresh/maintenance.rs)
