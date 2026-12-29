# Architecture and security boundaries

Darkhorse serves one organization per deployment. It separates identity, delegated
access, application policy, and deployment authority. PostgreSQL holds their current
state. Every new authorization check reads the primary database.

The implementation favors explicit consistency over cached positive decisions.
A completed revocation changes subsequent checks. A previously completed check
cannot retract work already accepted by another service.

## Code dependencies

```mermaid
flowchart TB
    Composition["Composition: apps/server"] --> Adapters["Adapters: HTTP, CLI, SQL, Redis, crypto"]
    Composition --> Application["Application: use cases and ports"]
    Adapters --> Application
    Adapters --> Domain["Domain: typed values and policy"]
    Application --> Domain
    Web["Static SvelteKit console"] -->|HTTPS contracts| Adapters
```

Arrows represent source dependencies, except the labeled browser connection.
Dependencies point inward. The domain has no framework or infrastructure dependency.
The application declares project-owned ports for effects required by actual use cases.
Adapters implement those ports and translate library-specific types.

| Layer       | Responsibility                                                                  | Source                                                |
| ----------- | ------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Domain      | Validate values, compute transitions, intersect authority, reject invalid state | [`crates/domain/src`](../crates/domain/src)           |
| Application | Coordinate ports and computations using explicit inputs                         | [`crates/application/src`](../crates/application/src) |
| Adapters    | Enforce transport bounds, implement storage and cryptography, map errors        | [`crates/adapters/src`](../crates/adapters/src)       |
| Composition | Select commands, load settings, construct dependencies, supervise workers       | [`apps/server/src`](../apps/server/src)               |
| Console     | Present state, collect input, call Rust APIs, handle uncertain outcomes         | [`apps/console/src`](../apps/console/src)             |

Functions follow one of two roles. A computation transforms explicit inputs without
external effects. A coordinator sequences effects and calls computations. Review
must inspect transaction ownership and policy placement, not just crate imports.

Identifiers have distinct domain types. A principal identifier cannot substitute
for a client identifier. Their UUID representation supplies a reference, not authority.
The [engineering rules](engineering.md) define these constraints and their test structure.

## Runtime and trust

```mermaid
flowchart TB
    subgraph Public["Untrusted callers"]
        Browser["Browser"]
        Client["Confidential client backend"]
        Resource["Registered resource server"]
    end
    Public -->|Canonical HTTPS origin| Proxy["TLS proxy"]
    Proxy -->|Private HTTP and canonical Host| Rust["Rust process"]
    Rust --> Primary[("PostgreSQL primary")]
    Rust --> Limiter[("Dedicated Redis limiter")]
    Rust -.-> Cache[("Redis policy cache")]
    Rust -.-> Logout["Registered HTTPS logout destinations"]
    Rust -.-> SMTP["TLS SMTP"]
    Rust -.-> Bucket["Private S3 bucket"]
    Operator["Explicit operator process"] --> Primary
    Operator -->|Activation and status| Limiter
    Operator -->|Status| Cache
    CLI["Account and catalog commands"] --> Primary
    CLI -->|Administrator login budget| Limiter
```

Dashed edges describe optional integrations. The browser never connects
directly to PostgreSQL, Redis or private objects. The provider sends signed
logout notifications to registered destinations. Email and media storage
require separate configuration.

[Login](redis.md) and [introspection](introspection-admission.md) require
shared attempt limits. For introspection the deployment budget precedes caller
authentication. A verified client or resource then consumes its own budget.
The final transaction repeats authentication. An unavailable limiter blocks
admission. The separate optional cache can fail without blocking a primary read.

Rust owns all server behavior. SvelteKit produces static assets with TypeScript and
Svelte 5. Node serves development assets and builds the console. The packaged
application serves the resulting files without Node.

The proxy terminates TLS and preserves the canonical `Host`. Rust does not trust
forwarded headers as proof of origin, scheme, or caller identity. Network isolation
must prevent public access to the plain HTTP listener.

## Different forms of authority

| Subject                        | Authority source                                                 | Boundary                                                             |
| ------------------------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| Browser user                   | Live session, active account, credential epoch                   | Owner operations or explicit platform administrator membership       |
| Platform administrator         | Current membership and recent password authentication for writes | Directory and catalog administration, no resource-access bypass      |
| OAuth client                   | Registered confidential client and secret verifier               | Its callbacks, flow policy, resource allowances, and token ownership |
| Resource server                | Separate resource credential                                     | Introspection for one registered audience                            |
| Personal API key               | Live user authority intersected with its issuance ceiling        | One application and selected resources                               |
| Operator command               | Deployment credentials and command-specific checks               | See the [authority matrix](operator-authority.md)                    |
| Database owner                 | Schema ownership                                                 | Trusted authority outside ordinary runtime restrictions              |
| Compose recovery administrator | Independent signing key enrolled outside the database            | Quarantine admission, scoped review and offline invalidation         |

[Application ownership](registration.md) records a contact by principal ID.
Reads reflect that principal's current email. Assigning ownership requires an
active account and grants no administrator membership or resource permission.
The owner of an application cannot use that relationship to view another
person's [private profile](profiles-and-media.md). Profile and portrait reads
require the subject's own live browser session or a current platform administrator.
Writes also require recent sign-in and the expected revision.

An ID token authenticates an OIDC event to its client. A protected API requires
its own access check. A signed Logout Token asks a registered application to
terminate the session identified by its client-specific `sid`.

## Conceptual data model

```mermaid
erDiagram
    PRINCIPAL ||--o{ BROWSER_SESSION : opens
    PRINCIPAL ||--o{ ROLE_ASSIGNMENT : receives
    APPLICATION ||--o{ ROLE_ASSIGNMENT : bounds
    APPLICATION ||--o{ CLIENT : registers
    APPLICATION ||--o{ RESOURCE : owns
    RESOURCE ||--o{ SCOPE : defines
    ROLE ||--o{ ROLE_ASSIGNMENT : supplies
    ROLE }o--o{ CAPABILITY : contains
    SCOPE }o--o{ CAPABILITY : limits
    BROWSER_SESSION ||--o{ AUTHORIZATION_CODE : originates
    AUTHORIZATION_CODE ||--o{ ACCESS_TOKEN : issues
    AUTHORIZATION_CODE ||--o| REFRESH_FAMILY : starts
    PRINCIPAL ||--o{ PERSONAL_KEY : owns
    PERSONAL_KEY ||--o{ KEY_RESOURCE_CEILING : fixes
```

This diagram describes logical relationships, not literal table names or every
foreign key. Explicit bindings attach shared role and capability definitions to
applications. [Authorization](authorization.md) defines the permitted graph and set operations.

## Worked authorization examples

Assume all accounts, clients, resources and credentials are initially active,
the credentials are unexpired and the required scopes and consent are present.
Each row describes a separate sequence. Checks start after the change commits.

| Change                                                                                                                    | Expected result                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `reader` role grants `read` in applications A and B. Both APIs expose `read`. Ana's only assignment is `reader` in A. | Ana can obtain a `read` grant in A. A request through B's registered client fails because Ana has no assignment in B. A token for A also fails at B's audience check.            |
| Ben's personal key includes `read` and `edit`. His only role loses `edit` and gains `publish`.                            | The key can read. It loses `edit` immediately and cannot use `publish`, which exceeds its original ceiling. Restoring `edit` can restore that permission on the still-valid key. |
| An administrator deactivates Cara and later reactivates her account.                                                      | Deactivation advances the credential epoch. Cara can sign in again after reactivation, but her old sessions, access tokens, refresh tokens and personal keys still fail.         |
| A refresh commits, the response is lost and the same client replays the consumed token during the family's lifetime.      | The replay revokes that family, including the new credentials. Other families survive. The client should start a new authorization flow after an uncertain response.             |

The [role assignment](../crates/domain/tests/unit/authorization/evaluate.rs),
[registration](../crates/adapters/tests/integration/registration.rs),
[personal key](../crates/adapters/tests/integration/personal_keys.rs) and
[refresh](../crates/adapters/tests/integration/refresh.rs) tests exercise
these boundaries.

## Transactions and revocation

Security writers take an exclusive lock on the singleton security state. Relevant
readers take a shared fence, then read current facts in the transaction. A writer
cannot commit through that fence. A reader starting after a committed change sees
the changed authority.

```mermaid
sequenceDiagram
    participant W as Security writer
    participant DB as PostgreSQL primary
    participant R as Authorization reader
    W->>DB: Acquire exclusive security fence
    W->>DB: Recheck actor and expected revision
    W->>DB: Change authority and append audit
    R->>DB: Request shared fence
    Note over R,DB: Reader waits for writer
    W->>DB: Commit
    DB-->>R: Shared fence acquired
    R->>DB: Read current authority and credential state
    DB-->>R: Revoked access rejected
```

Expected revisions detect stale administrative edits. Credential epochs invalidate
previously issued user credentials. Immutable issuance ceilings prevent later policy
expansion from increasing an existing credential's authority. These mechanisms
solve different problems and remain separate.

A global fence simplifies reasoning but creates a contention point. Current loads
require measurement against the [performance methodology](performance.md). A policy
revision alone does not prove that a cached decision remains valid.

The [optional Redis cache](redis.md) stores authenticated policy projections
for OAuth resource introspection. It is disabled by default. A lookup precedes
the [primary transaction](../crates/adapters/src/postgres/tokens/resources.rs).
Reuse requires the correct integrity tag, schema, token context and current
policy revision under the shared fence. PostgreSQL supplies live credential
state and the issuance ceiling. The evaluator computes effective capabilities
again on every request. Invalid or missing projections fall back to primary
queries. The adapter releases the connection after commit and before storing
a new projection.

A resource server must introspect each request under the immediate-revocation
contract. Caching an active response introduces a stale-access interval. A successful
check does not make the resource server's later database write atomic with Darkhorse.

## Consistency assumptions

Let `C` be a committed revocation and `Q` a new authorization check. The contract is:

```text
commit(C) precedes start(Q)  =>  Q evaluates the state containing C
```

For a revoked credential, that state denies access. An overlapping reader can
finish first under its shared fence. The writer then commits after the reader
releases the protected state. This ordering defines the local consistency boundary.
It does not promise cancellation of responses already in transit.

Read Committed transactions take a new statement snapshot. The adapter acquires
the security fence in a preceding statement, then loads policy. Combining both
operations into one statement could retain a snapshot from before a lock wait.
The [projection implementation](../crates/adapters/src/postgres/resource_authority/projection.sql)
and its callers preserve the separate-read ordering.

| Invariant                                   | Mechanism                                               | Assumption                                                   |
| ------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------ |
| Credential authority cannot exceed issuance | Immutable ceilings and set intersection                 | Stored facts satisfy the validated graph                     |
| Committed reductions affect new checks      | Primary reads and matching reader/writer fences         | All supported mutations follow the same lock discipline      |
| Expired credentials cannot authorize        | Database time checked after blocking reads              | Database time remains within the supported clock contract    |
| Successful security changes retain audit    | State and audit commit in one transaction               | Audit storage is available and schema controls remain intact |
| Lost limiter continuity rejects attempts    | PostgreSQL generation binding and Redis identity checks | Recovery uses fencing and the complete wait                  |

These are implementation contracts with targeted tests. They are not a formal
proof against arbitrary privileged SQL, compromised hosts or a restored stale
database. A backup may predate an acknowledged revocation.

### Managed Compose recovery

The [managed runtime](../apps/server/src/main.rs) acquires a shared serving
lease before constructing the server and workers. Quarantine requires an
exclusive lock and an independently signed request bound to the deployment,
issuer, operation and archive digest. Its receipt replaces the serving permit
outside the restored database. An archived administrator account cannot
authorize this transition.

[Offline inspection](compose.md#backup-and-quarantined-restoration) verifies
the protected completion record, database identity and connection restrictions.
A scoped import can capture direct roles, role–capability pairs, account and
application status, and platform-administrator membership for comparison with
an independent signed decision. Even an exact match covers only the selected
facts for that principal and application.

[Token invalidation](compose.md#invalidate-restored-access-tokens-and-refresh-families),
[session and code invalidation](compose.md#invalidate-restored-browser-sessions-and-authorization-codes),
[personal API key invalidation](compose.md#invalidate-restored-personal-api-keys),
[client secret retirement](compose.md#invalidate-restored-client-secrets)
and [resource introspection secret retirement](compose.md#invalidate-restored-resource-introspection-secrets)
each require their own signed action bound to the restore completion digest.
Each action has an external journal. It records intent before the restricted
socket login opens and completion after the database seal is verified.

Each PostgreSQL transaction commits the changes and the required audit together.
Token revocation records one event per transition. Each other action records
one aggregate event per nonempty batch. The two secret retirement actions
share an audit table that enforces one secret type per row. A retry selects
only remaining rows. The API and delivery workers stay offline. Safe return
to service remains unsupported.

## Effects outside PostgreSQL

| Effect                                       | Commit boundary                                                                                                        | Failure handling                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Password hashing                             | Outside the security transaction                                                                                       | Recheck the exact credential and actor after hashing                              |
| Media upload                                 | Pending record, object write, final publication transaction                                                            | Recheck authorization and revision, then clean orphaned objects                   |
| Email delivery                               | Durable queue followed by SMTP                                                                                         | Leases and bounded retries, possible duplicate delivery                           |
| [Back-channel logout](backchannel-logout.md) | Local invalidation and durable intent commit together. Workers expand affected sessions and send signed HTTPS requests | A changed destination cancels old work. Retries can repeat a session notification |
| Limiter activation                           | Durable intent, Redis initialization, PostgreSQL receipt                                                               | Inspect durable evidence, then follow waited recovery                             |
| ID-token signing                             | Bounded local signing inside code-exchange transaction                                                                 | Signing failure rolls back code consumption and issuance                          |

No distributed transaction covers Redis, SMTP, or object storage. Their protocols
record enough state to detect uncertainty or retry a defined effect. A transport
failure after commit does not prove rollback. Administrative clients must reread
state before choosing another mutation.

Signing-key generation/import prepare material in memory. A durable intent then
precedes the atomic binding, lifecycle change, audit, and receipt transaction.
[Signing inspection](signing-operations.md) reports historical completion and current
state from one primary snapshot. A missing receipt cannot exclude an in-flight commit.

## Resource bounds and overload

Each transport defines limits for bytes, fields, concurrency, and time. Expensive
password and image work has separate admission permits. Saturation rejects work
instead of creating an unbounded queue. Database and Redis pools have explicit limits.

Pool limits apply per process. Replica counts and parallel operator commands multiply
the total connection budget. Kubernetes reports conservative namespace budgets through
`make kube-budgets`. Limits constrain resource use. They do not establish a throughput guarantee.

## Evidence and residual risks

The code includes isolated policy tests, real database races, dependency failures,
HTTPS browser checks, and packaged deployment fixtures. [Verification](verification.md)
states their measured scope.

Production qualification remains open. Major concerns include privileged MFA,
recovery assurance, broad runtime DML, audit retention, cross-service restoration,
external protocol conformance, and sustained multi-host load. The
[release requirements](release-readiness.md) track those boundaries without treating
functional implementation as certification.

## Source reference

[composition](../apps/server/src/authentication.rs),
[workspace dependencies](../Cargo.toml),
[bounded policy projection](../crates/adapters/src/postgres/resource_authority/projection.sql).
