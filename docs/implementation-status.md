# Implementation status

Reviewed against the source and tests on **2026-12-29 UTC**. Darkhorse serves
one organization per deployment. There is no qualified production release or
selected project license. The [architecture](architecture.md) describes the
trust boundaries and [worked examples](architecture.md#worked-authorization-examples).

## Status vocabulary

**Implemented** means the named behavior has code and relevant tests.
**Partial** means a broader workflow still has missing steps. **Planned** means
there is no supported implementation. Test results apply to the configurations
and revisions exercised. Release qualification requires separate evidence.

## Feature inventory

### Identity and access

| Area                                                                                 | State       | Implemented boundary                                                                                                                                        | Remaining work                                                                                |
| ------------------------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [Sign-in](authentication.md)                                                         | Implemented | Argon2id passwords, opaque browser sessions, shared login attempt limits                                                                                    | Password screening and privileged MFA or step-up                                              |
| [Invitations](invitations.md)                                                        | Implemented | Administrator invites a new ordinary account. Acceptance grants no roles, administrator status or session                                                   | Broader onboarding policy and invitation administration                                       |
| [Email](email-verification.md)                                                       | Implemented | Current-address proof and authenticated TLS SMTP. Verification and invitation retries preserve language and template version                                | Verified email changes, key and origin migration, retention                                   |
| [Password replacement](../crates/application/src/password_change.rs)                 | Partial     | Bounded preparation of a new credential ID and salted verifier                                                                                              | Authorized password change, reset proof, persistence, notifications and recovery assurance    |
| [Passkeys](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/22) | Planned     | Password sign-in remains the available method                                                                                                               | WebAuthn authentication and authenticator lifecycle                                           |
| [OIDC code flow](provider.md)                                                        | Implemented | Confidential clients, HTTP Basic client authentication over TLS, exact registered redirects, S256 PKCE, consent, discovery, JWKS and signed RS256 ID tokens | Independent interoperability and provider conformance                                         |
| [Resource authorization](authorization.md)                                           | Implemented | Explicit application roles, capability and scope bounds, immutable credential ceilings                                                                      | Delegated administration and scale qualification                                              |
| [Access tokens](resource-issuance.md)                                                | Implemented | Opaque identity or single-resource access tokens lasting at most five minutes                                                                               | Further fault and load qualification                                                          |
| [Refresh](refresh-tokens.md)                                                         | Implemented | Client opt-in, session-bound rotation, narrowing and family revocation on replay                                                                            | Public clients and offline access remain unsupported                                          |
| [Token checks](token-checks.md)                                                      | Implemented | Scoped UserInfo, client-bound revocation, separate client and resource introspection with [shared attempt limits](introspection-admission.md)               | Abuse controls across other token routes and sustained-load testing                           |
| [Personal API keys](personal-api-keys.md)                                            | Implemented | User-owned keys for one application with per-resource ceilings and optional expiry                                                                          | Usage summaries, retention controls and a decision on independent service identities          |
| [Sessions](sessions.md)                                                              | Implemented | Owner history, individual termination, login replacement, local logout and account-wide epoch invalidation                                                  | Administrator session commands and session-row retention                                      |
| [Back-channel logout](backchannel-logout.md)                                         | Partial     | Signed, session-specific HTTPS notifications on session termination, account deactivation, revoke-all and password-credential revocation                    | Authenticated password workflows, expiry handling, independent receivers and capacity testing |

The browser cookie holds a random session handle. The signed ID token identifies
the sign-in to its client. Protected APIs check access tokens or personal keys.
The initial [personal-key policy](personal-api-keys.md#issuance-policy-and-limits)
defaults to 30 days and permits explicit nonexpiring keys. A deployment can
prohibit new nonexpiring keys.

The provider records logout work with the local transition. A worker expands
account or credential events to the affected sessions and sends signed Logout
Tokens to registered clients. Each delivery has at most eight attempts within
24 hours of local termination. A changed destination cancels pending work.
Database triggers capture password revocation even though users cannot yet
change or reset passwords. An HTTPS acknowledgment cannot prove remote session
removal. Discovery omits provider-wide logout support.

### Console and administration

| Area                                              | State       | Implemented boundary                                                                                                                                          | Remaining work                                                              |
| ------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [Console](console.md)                             | Implemented | Directory, application, client and access catalogs, read-only [policy map](policy-map.md) and searchable [API reference](api-reference.md)                    | Audit browser, delegated administration and accessibility review            |
| [Profiles and media](profiles-and-media.md)       | Implemented | Owner and administrator access, private portraits in S3-compatible storage, public login branding                                                             | Storage migration, restore qualification and broader image fuzzing          |
| [Languages](localization.md)                      | Implemented | English and Spanish web flows, transaction-specific OIDC language hints, email and human CLI output                                                           | [Fluent and accessibility reviews](localization-release.md) across channels |
| [Account CLI](operator-accounts.md)               | Partial     | Fresh administrator proof, audited list and detail, deactivate, reactivate and revoke-all                                                                     | Administrator membership and individual session commands                    |
| [Application and client CLI](operator-catalog.md) | Partial     | Read, create and update applications and clients. List, rotate and retire client secrets with explicit one-time stdout delivery on creation or rotation       | Protected-file secret delivery and broader administration                   |
| [Access CLI](operator-access-catalog.md)          | Partial     | List and inspect definitions. Apply one revision-checked change to definitions, bindings or grants, including assigning or removing a user's application role | Additional catalog operations and deployment qualification                  |

Application ownership identifies a contact by stable principal ID. Assigning an
owner requires an active account. Ownership alone grants no administration or
resource permissions. An application role assignment checks both the policy
revision and the target user's revision.

Profiles require first and last names. Additional names, country, a phone number
with calling code, a bio of up to 2,000 Unicode scalar values and a portrait are
optional. Phone numbers are unverified contact data. The private profile can
contain more than UserInfo discloses. Consent to the existing `profile` scope
allows `name`, `given_name` and `family_name`. Adding profile data does not
expand an existing token's claim ceiling.

### Operations and deployment

| Area                                                     | State       | Implemented boundary                                                                                                                                               | Remaining work                                                                             |
| -------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| [Database authority](database-authority.md)              | Implemented | Separate runtime, nonowner operator and schema-owner credentials with reviewed grants                                                                              | Stronger runtime containment and exceptional-credential lifecycle                          |
| [Operator evidence](operator-authority.md)               | Implemented | One-time bootstrap and inspectable [migration](migration-operations.md), [signing](signing-operations.md) and [limiter activation](limiter-activation.md) journals | Protected audit export, retention and emergency access                                     |
| [Redis computation cache](redis.md)                      | Partial     | Optional authenticated, revision-bound policy projections for OAuth resource introspection. Disabled by default                                                    | Operational metrics and matched comparisons with local caching and bypass                  |
| [Retention](identity-retention.md)                       | Partial     | Bounded cleanup of expired authorization requests, terminal codes, legacy access tokens, refresh families and disposable logout work                               | Session, audit, consent and relying-party history policies                                 |
| [Compose](compose.md)                                    | Implemented | Local HTTPS topology, private services, isolated database roles, account and catalog launchers, quiesced backup                                                    | Certificate lifecycle, upgrades and production topology                                    |
| [Restore](compose.md#backup-and-quarantined-restoration) | Partial     | Signed quarantine, isolated import, inventory, role review and scoped invalidation of sessions, codes, tokens, personal keys and client and resource secrets       | Credential replacement, wider reconciliation, queued deliveries and safe return to service |
| [Kubernetes](kubernetes.md)                              | Implemented | Explicit namespace and context, two-replica fixtures, network policies, operator and migrator Jobs, account and catalog launchers                                  | Multi-host failures and production network and storage qualification                       |

Runtime database credentials retain broad application write privileges. The
[CLI authority checks](authenticated-operator-authority.md) protect supported
commands. Direct SQL using stolen deployment credentials bypasses those checks.

The managed Compose command verifies the sealed snapshot before comparing it
with a fresh, independently signed decision. A `v2` review compares up to 128
direct roles and 256 role–capability pairs per side, principal and application
activity, and platform-administrator membership. Earlier role-only snapshots
require a `v1` approval. New restores include a [bounded inventory](compose.md#inspect-the-recovery-inventory)
of 44 tables even when no principal or application was selected. It counts
retained rows, including revoked credentials, up to a lower bound of 10,000
per table. Neither report evaluates effective access, changes a grant or
authorizes reopening. Operators can run five independently approved actions
one at a time in any order. They can [revoke access tokens and refresh families](compose.md#invalidate-restored-access-tokens-and-refresh-families),
[revoke browser sessions and consume authorization codes](compose.md#invalidate-restored-browser-sessions-and-authorization-codes),
[revoke personal API keys](compose.md#invalidate-restored-personal-api-keys),
[retire OAuth client secrets](compose.md#invalidate-restored-client-secrets)
and [retire resource introspection secrets](compose.md#invalidate-restored-resource-introspection-secrets).
Authorization requests remain unchanged. The API and delivery workers stay offline.

## Schema inventory

The binary embeds the forward migrations below. HTTP startup does not apply
them. Existing installations require explicit migration and grant review with
writers stopped. When adding a migration, update the table and run
`make migration-inventory-check` to verify the count and version ranges.

<!-- migration-inventory -->

| [47 versions](../crates/adapters/migrations) | Introduced state                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| `0001`–`0004`                                | Directory, administrator eligibility, limiter authority, browser sessions             |
| `0005`–`0008`                                | Registration, signing keys, authorization requests, code exchange                     |
| `0009`–`0012`                                | Identity checks, resource authority, introspection credentials, refresh families      |
| `0013`–`0016`                                | Session management, email verification, invitations, relying-party session references |
| `0017`–`0019`                                | User directory audit, catalog administration, personal keys                           |
| `0020`–`0021`                                | Extended profiles and media assets                                                    |
| `0022`–`0024`                                | Account-command audit, limiter activation journal, signing operation journal          |
| `0025`                                       | Authenticated operator directory-read audit                                           |
| `0026`                                       | Authenticated operator catalog-read audit                                             |
| `0027`                                       | Authenticated operator application/client detail-read audit                           |
| `0028`                                       | Authenticated operator application-write audit                                        |
| `0029`                                       | Authenticated operator client-configuration audit                                     |
| `0030`                                       | Client-secret lifecycle audit and paged inventory index                               |
| `0031`                                       | Access-catalog read audit commands and selector constraints                           |
| `0032`                                       | User locale preferences                                                               |
| `0033`                                       | Language and template version pinned to each verification and invitation delivery     |
| `0034`                                       | Language hint stored with each authorization request                                  |
| `0035`                                       | Expiry and digest index for ordered authorization-request cleanup                     |
| `0036`                                       | Authenticated operator client-creation audit                                          |
| `0037`                                       | Bounded identity credential cleanup                                                   |
| `0038`                                       | Access-catalog detail-read audit                                                      |
| `0039`                                       | Access-catalog mutation audit                                                         |
| `0040`                                       | Authenticated operator client-secret rotation audit                                   |
| `0041`                                       | Application-role assignment audit and principal revision checks                       |
| `0042`                                       | Logout destination history, session intents, delivery queue and immutable audit       |
| `0043`                                       | Account-wide logout intents and session lookup by principal and epoch                 |
| `0044`                                       | Password-revocation events, credential logout intents and session lookup index        |
| `0045`                                       | Aggregate audit for restored browser session and authorization code invalidation      |
| `0046`                                       | Aggregate audit for restored personal API key invalidation                            |
| `0047`                                       | Aggregate audit for separate client and resource introspection secret retirements     |

A migration's existence does not certify an upgrade for every data volume or
mixed-version deployment. Each operational guide states its transition requirements.

## Qualification and issue tracking

The review date describes this inventory. The following evidence applies to
earlier revisions.

- The [2026-09-27 cache trial](performance.md#september-27-2026-redis-computation-cache-trial)
  at `54656c5` avoided repeated policy queries in warm phases. It showed no
  consistent end-to-end improvement. [Cache qualification](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/11)
  and [contention measurements](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/32)
  remain open.
- The [2026-11-16 provider and receiver check](https://github.com/OneTesseractInMultiverse/darkhorse-identity/commit/5e146d1d33672afc13a92ab2df0bc4b10366319d)
  exercised HTTPS discovery, key rotation and targeted logout against a reference
  receiver. [Independent interoperability](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/14)
  still needs qualification.
- The [2026-12-04 Compose rehearsal](https://github.com/OneTesseractInMultiverse/darkhorse-identity/commit/7ab1b1c71f91fa862713da694ff406686fabca4d)
  compared direct role IDs. Two fresh processes identified a withdrawn role.
  This evidence covers the earlier role-only review.
- The [dependency review](dependencies.md#release-advisory-review) records dated
  changes, including the December 2026 console and Rust updates. Repeat the
  advisory scans and complete a separate license review for the release revision.

[Product and security contracts](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/1)
track open policy choices. [Foundation qualification](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/2)
and [hosted boundary tests](hosted-boundary-tests.md) cover distinct parts of
the [verification plan](verification.md). The remaining CLI work spans
[operator authority](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23),
[accounts](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/25),
[catalogs](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/26)
and [container operations](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/27).
[Recovery and retention](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/33)
remain open. [Release qualification](release-readiness.md) lists the gates for
[issue #21](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/21),
including independent security review, protocol conformance, failover, restores,
load, coverage and licensing.

## Migration operation evidence

The CLI records durable batch intent, an immutable target manifest, atomic per-step
history and receipts, and final completion. Read-only owner inspection distinguishes
historical evidence from current checksum matches. Empty databases and existing
installations use the same workflow. A partially applied batch requires explicit
reconciliation. See [migration operations](migration-operations.md).
