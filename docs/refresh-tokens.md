# Session-bound refresh tokens

Confidential clients can explicitly activate opaque refresh tokens through the
administrator registration API with `client.refresh_tokens: true`. The default is
`false`, including when the field is omitted from a complete client update. An
update increments the client revision and invalidates its existing grants. This
profile uses `client_secret_basic` over TLS and requires the original PKCE code
flow. It does not support public clients, `offline_access`, or machine credentials.

## Client contract

An opted-in code exchange returns an opaque `refresh_token` alongside the opaque
access token and signed ID token. `POST /token` accepts form-encoded
`grant_type=refresh_token` and `refresh_token`, with the same client's HTTP Basic
credentials. Optional `scope` can retain or narrow the immediately preceding
refresh grant. Optional `resource` must match the original resource. Omission
preserves that resource. Supplying code-flow parameters in a refresh request is
rejected. The existing body, concurrency, browser-origin and cookie restrictions
apply to both grants.

Every successful refresh returns a new access token and a new refresh token,
`token_type=Bearer`, `scope`, and `expires_in`. Refresh responses omit `id_token`.
The original authentication event does not change. Responses and errors carry
`Cache-Control: no-store` and `Pragma: no-cache`.

| Limit            | Behavior                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Family lifetime  | Ends eight hours after the original browser authentication                                      |
| Member lifetime  | At most 15 minutes after issuance, capped by family expiry                                      |
| Access lifetime  | At most five minutes, capped by family expiry                                                   |
| Family size      | At most 256 refresh members, including the initial one                                          |
| Session validity | Original session, credential epoch, active account and current registration must still be valid |

Refresh never updates the browser session's idle timestamp. An idle browser
session expires independently of continued application refresh requests.
The client must then start a new authorization flow. A still-valid SSO session
can avoid another password prompt. A full family requires new authorization.
These are session-bound credentials, not offline access.

### Concurrency, retries and revocation

A client must serialize refresh requests for each family and replace its stored
refresh token atomically with a successful response. Reusing a consumed token
during the family lifetime revokes that family, including every access token issued
from it. Concurrent requests have one committed winner. The losing replay then
invalidates the winner's credentials. Other families remain independent. [Ending the original browser session](sessions.md)
denies all families bound to it. Other browser sessions remain independent.

There is no replay grace period or response recovery cache. If a response is lost
and the outcome is uncertain, start a new authorization flow. Retrying a token
whose rotation committed revokes the family. A transaction that rolls back leaves
the original token unconsumed, but a disconnected client cannot infer rollback.

Authenticated refresh-token revocation at `/revoke` revokes the entire family.
Revoking one access token remains access-only. Authorization-code replay revokes the corresponding family. Wrong-client, wrong-issuer and wrong-resource
requests do not revoke another grant. A bad or expired client secret fails before
any family action, including when it expires during a lock wait.

Refresh credentials are not accepted at UserInfo or returned as active by either
introspection profile. `token_type_hint` never changes a credential's actual
purpose. Keep refresh tokens in a confidential application backend. Browser
JavaScript and local storage must not receive them. The browser holds only its
application's secure, HttpOnly session cookie.

```mermaid
sequenceDiagram
    participant C as Confidential client
    participant D as Darkhorse
    participant P as PostgreSQL primary
    C->>D: Refresh token generation N
    D->>P: Lock root code and check live family
    P->>P: Consume N and commit N+1 with new access
    D-->>C: Replacement refresh and access tokens
    C->>D: Reuse consumed generation N
    D->>P: Commit family revocation and audit
    D-->>C: Reject replay
    Note over C,P: Generation N+1 and family access tokens now fail
```

Clients serialize refresh requests. A lost successful response requires a new
authorization flow. Replaying the old token can invalidate the winning response.

## Persistence and authority

Refresh tokens contain 256 OS-generated random bits with a `dr_` prefix. Only
purpose-bound SHA-256 verifiers are persisted. Immutable family records bind the
issuer and root authorization code. The code binds client, principal, original
session, resource and consent ceiling. Each generation can only retain or narrow
the preceding generation's scopes and capability ceiling. Restoring a removed
permission cannot expand a later generation that already dropped it.

The PostgreSQL adapter owns one transaction around current policy reads,
consumption, replacement credentials and audit. It first acquires the shared
security fence in a separate statement, then locks the root code. Subsequent
primary reads use fresh snapshots. Family operations and access checks use that
same root lock. No positive decision cache or read replica authorizes access.
Time-sensitive client/session/member checks run again after blocking reads.
Initial code exchanges recheck client, session and code expiry after signing.
Storage and audit failures roll back the whole transition and fail closed.

Database constraints enforce bounded generations, one unconsumed member, one
access token per generation, immutable bindings, shrinking ceilings and terminal
revocation. Audit events record family UUID, generation, principal and client.
They contain no raw token or verifier. Consumed verifiers remain available for
replay detection until the entire family is eligible for cleanup.

## Migration and maintenance

Apply migration `0012_refresh_rotation.sql` with the existing migration command
before running this version against an existing database. Use a maintenance
window: the migration changes uniqueness constraints and triggers used by token
issuance, and mixed old/new application versions are not supported. Existing
clients remain opted out and existing access tokens retain their original expiry.
Back up production data and validate the upgrade on a restored copy before rollout.

Families become eligible for deletion 24 hours after their absolute expiry,
including revoked families. A database batch deletes at most ten families and
cascades their refresh/access rows. Each family is limited to 256 of each, so the
maximum child work is bounded. Ordered root locks with `SKIP LOCKED` let concurrent
workers skip busy families. Audit and authorization-code rows remain retained.
The scheduled maintenance pass now removes expired legacy access tokens and
then authorization codes that have no access-token or refresh-family children.
Refresh-generation access rows remain governed by family cleanup, including its
24-hour post-expiry history window. Consent and audit have no generic cleanup.
The [identity record lifecycle map](identity-retention.md) documents the
dependency order, transaction bounds and remaining retention work.

Server processes with the provider active run periodic cleanup. Each minute they attempt
at most ten batches, stopping early when a batch is not full. Transactions release
locks between batches. Shutdown cancels pending cleanup with transaction rollback.
An unavailable sweep reports a fixed diagnostic without credential data and retries
at the next interval. Operators must size and monitor storage: this bound is not a
throughput guarantee, and cleanup capacity/lag monitoring remains qualification work.

## Verification and limits

`make test-refresh` runs isolated policy/material/transport tests. `make
test-postgres` exercises real rotation, replay, rollback, expiry, lock waits,
permission changes, family bounds and concurrent cleanup. `make test-browser`
verifies the HTTPS registration/code/refresh flow, narrowed UserInfo, purpose
isolation and revocation using a confidential reference client.

The browser fixture also kills and restarts the provider twice against the
same disposable PostgreSQL database, limiter and HTTPS origin.

1. A temporary trigger pauses the rotation audit after the transaction has
   written the replacement credentials. The fixture observes that pause in
   PostgreSQL before killing the process. Dropping the trigger waits for the
   interrupted transaction to release its locks before the provider restarts.
   The fixture then checks that the original token remains unconsumed and no
   replacement or rotation audit survived.
2. Only after confirming rollback in PostgreSQL does the fixture retry. It
   discards the successful response body and kills the provider again. After
   restart, the primary must show one committed rotation. The original access
   token still works until replay of the consumed refresh token returns
   `invalid_grant`. The fixture then checks family revocation, the replay audit
   and UserInfo denial.

Only the fixture has the database visibility to distinguish these outcomes.
Clients with an uncertain result should start a new authorization flow.

### Scheduled cleanup and graceful shutdown

The same HTTPS suite exercises three scheduled sweeps in the disposable
`browser_test` database. It runs on the normal one-minute interval. The fixture
copies a revoked grant into expired history with distinct identifiers, keeping
the production constraints and triggers enabled.

1. A trigger scoped to the expired family raises an error after deletion.
   The test checks the provider's retry message and verifies that the family,
   its refresh member, its access token and the audit history survived.
2. A PostgreSQL sequence records both attempts even when transactions roll
   back. On the second attempt, the trigger pauses the deletion. The test
   observes the active statement before sending `SIGTERM` to the same provider.
   The process must exit successfully within two seconds. Removing the trigger
   waits for the transaction to finish. The test then verifies rollback.
3. A new provider starts against the same database. Its first scheduled sweep
   must remove the expired family and both children. The other refresh grants
   and the token audit history must remain unchanged.

This check covers a provider shutdown during an active sweep. Database
crashes and failover require separate tests.

The functional implementation does not establish OIDC conformance, complete
coverage, sustained performance or release readiness. [Issue #12](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/12) retains those
qualification items, including cleanup lag and storage growth under sustained
load. Shared token-route abuse controls and broader release work remain tracked
separately.

Protocol basis: [OAuth refresh requests](https://www.rfc-editor.org/rfc/rfc6749.html#section-6),
[refresh-token security](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14),
and [OIDC refresh responses](https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse).

## Source reference

[refresh policy](../crates/domain/src/refresh.rs),
[family transactions](../crates/adapters/src/postgres/tokens/refresh/mod.rs),
[maintenance](../crates/adapters/src/postgres/tokens/refresh/maintenance.rs).
