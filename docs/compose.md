# Integrated Compose qualification stack

The `deploy/` topology packages the Rust service and static console with Percona PostgreSQL, separate Redis cache and limiter services, and a TLS proxy. It serves one organization at one canonical HTTPS origin. This is an initial **local qualification topology** for [issue #19](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/19), with short-lived test certificates and loopback-only ingress. Production certificate lifecycle, upgrades, external SMTP/object storage, full operator isolation, load qualification, and restoration to a serving identity system remain open.

The existing [development portal](development.md) remains a separate workflow with reload support. Stack commands never consume its credentials or volumes. Docker, Compose v2, Node 24.19, OpenSSL with `req -addext`, and the repository's normal build prerequisites are required. Node runs host-side management scripts only. Rust owns every application server function.

## Topology and authority

| Service    | Exposure and state                                                         | Authority                                                                      |
| ---------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `edge`     | Only published port. Bound to `127.0.0.1`. HTTPS with canonical hostname   | Proxy only, no application/database credentials                                |
| `api`      | Static frontend and API on private port 3001                               | Nonowner database login and runtime Redis credentials                          |
| `postgres` | TLS only over private database network. Named persistent volume            | Separate superuser, schema owner, runtime and operator logins                  |
| `cache`    | Separate internal network. TLS. Disposable memory. Eviction allowed        | Scoped policy-projection cache ACL; feature defaults off pending qualification |
| `limiter`  | Separate internal network. TLS. Persistent AOF. No eviction                | Bounded runtime script/hash ACL. Independent recovery credential               |
| `operator` | Explicit one-shot container. No HTTP listener or published port            | Nonowner operator login and limiter recovery credential                        |
| `account`  | Explicit one-shot authenticated account command. No HTTP or published port | Runtime database and limiter credentials. Fresh administrator password         |
| `migrator` | Explicit one-shot container. Database network only                         | Schema-owner login and public CA only                                          |
| `recovery` | One-shot command with networking disabled                                  | Write access to the external recovery directory and a signed request on stdin  |

Infrastructure images are pinned by digest. Setup resolves the locally built application and proxy to immutable image IDs and records them in a private manifest. The proxy image removes the upstream executable's port-binding capability so it can run with all capabilities dropped. Application/proxy/cache containers use nonroot users, read-only root filesystems, bounded writable temporary mounts, and no new privileges. PostgreSQL and limiter entrypoints initialize volume ownership before dropping to their database users. Every service has memory, CPU and process limits. Docker rotates JSON logs at 10 MB and retains up to two files per container. The database/cache/limiter networks are marked internal. No Docker socket or repository tree is mounted.

Application, account, operator and migrator share the same binary. Only the migrator receives the owner URL. Only the operator receives the operator URL and limiter recovery credential. `stack-migrate` selects the migrator. Other stack operator commands select the nonowner operator. Runtime cannot create schema, inspect migration history, insert administrator membership, change signing keys, or update limiter authority. The runtime grant script is reapplied explicitly after reviewed migrations. Runtime still has broad DML access required by existing application workflows. This is **partial privilege separation**, not containment of every action a compromised runtime could take. The complete authenticated/operator authority contract remains in [#23](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23) and [#27](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/27). Host/Docker administrators remain trusted.

The [database authority policy](database-authority.md) uses named runtime/operator grants,
append/read audit privileges, and default denial for new objects. Unsafe nonowner
role memberships, elevated attributes or ownership abort grant application.
Reapply the reviewed script to existing stacks with serving stopped.
Rebuilding the application image alone does not update database permissions.

```mermaid
flowchart TB
    Host["Host client with public CA"] -->|Published loopback HTTPS port| Edge["Edge proxy"]
    Edge --> API["Rust and static console"]
    API --> PG[("TLS PostgreSQL")]
    API --> Limiter[("TLS Redis limiter")]
    API --> Cache[("TLS Redis cache")]
    Migrator["Explicit migrator"] -->|Owner credential| PG
    Operator["Explicit operator"] -->|Operator credential| PG
    Operator -->|Recovery credential| Limiter
    Account["One-shot account command"] -->|Runtime credential| PG
    Account -->|Shared admission| Limiter
```

Private networks separate database, cache, and limiter traffic. Only the edge
publishes a port. Host and Docker administrators remain trusted.

## Prepare and initialize

Choose a unique stack name (lowercase letters, digits and hyphens, starting with a letter, at most 32 characters) and a canonical HTTPS DNS origin. Use a high, unused port for local qualification. All subsequent commands must use that same `STACK`.

```sh
make docker-build IMAGE=darkhorse:local
make stack-setup STACK=trial STACK_ORIGIN=https://darkhorse.localhost:9443 IMAGE=darkhorse:local
make stack-infra STACK=trial
make stack-migrate STACK=trial
make stack-bootstrap STACK=trial
make stack-signing-status STACK=trial
make stack-signing-generate STACK=trial REVISION=0
```

Setup generates independent credentials and certificates under `.local/stacks/trial`, never installs host trust, and preserves an existing matching manifest. An incomplete directory or different origin/image fails instead of replacing identity material. Keep manifests and credentials together with their volumes. Rebuilding an image does not select it for an existing stack.

To select Spanish as the deployment fallback, prefix the initial setup with
`DARKHORSE_DEFAULT_LOCALE=es`. Setup records the allowlisted `defaultLocale` in
the private stack manifest; an omitted value retains English and existing manifests
remain compatible. An explicit different value on repeat setup fails rather than
rewriting a running stack. For an intentional change, stop the stack, update this
nonsecret field in its private `settings.json`, and recreate the serving container.
Only `en` and `es` are accepted. Account/browser choices take precedence; see
[language preferences](localization.md).

Bootstrap runs interactively in a one-shot operator container. Password input is hidden and never passed in arguments. For protected automation, pipe the bounded JSON described in [bootstrap input](persistence.md#bootstrap-input-and-password-storage) to `node scripts/deployment.mjs operator trial bootstrap --stdin`. Never put credentials in shell literals, history or trace logs.

After generating a signing key, wait at least 60 seconds before activation. Read the returned `kid` and current inventory revision, then use those values:

```sh
make stack-signing-activate STACK=trial KID=<returned-key-id> REVISION=<current-revision>
make stack-limiter-fence STACK=trial
make stack-limiter-status STACK=trial
```

The limiter must complete its **904-second recovery wait** before activation, including first initialization. Wait until status reports the recorded deadline has passed, then:

```sh
make stack-limiter-activate STACK=trial
make stack-up STACK=trial
make stack-check STACK=trial
```

Do not bypass publication/recovery waits. `stack-up` never migrates, bootstraps, activates keys, or recovers limiter state. A started container is not proof that sign-in is available. Sign in at `https://darkhorse.localhost:9443`. The console is served by Rust from the image's static assets. This topology disables outbound email and object storage, so workflows requiring those services need their separately qualified integration.

## TLS and secret files

Setup creates a private 30-day CA and separate seven-day server certificates for the canonical hostname, `postgres`, `cache`, and `limiter`. The CA key stays host-side and is never mounted into running services. This lifetime is for disposable qualification, with no automatic certificate renewal. Repeated setup preserves certificates. It does not extend their expiry.

Clients must resolve the canonical hostname to the loopback address and trust the matching public CA. `stack-check` does both within its own request without changing system trust. For a host diagnostic:

```sh
curl --cacert .local/stacks/trial/secrets/ca.pem \
  --resolve darkhorse.localhost:9443:127.0.0.1 \
  https://darkhorse.localhost:9443/.well-known/openid-configuration
```

Browser access requires explicitly importing that public CA into a dedicated test trust store/profile and removing it when finished. Do not bypass certificate errors. Container clients on the edge network use the same canonical hostname via its network alias, and must receive only the public CA. Internal service names are never additional issuers. The proxy preserves the request hostname **and port** and removes forwarded headers. Rust validates the canonical origin. PostgreSQL and Redis verify their server certificates and DNS names. Neither insecure TLS option is active.

The Rust configuration adapter supports `NAME_FILE` for these settings:

- `DARKHORSE_DATABASE_URL`, `DARKHORSE_LOGIN_LIMIT_KEY`, `DARKHORSE_SIGNING_WRAP_KEY`.
- `DARKHORSE_REDIS_CACHE_URL`, `DARKHORSE_REDIS_LIMITER_URL`, their `*_ADMIN_URL` variants, and `DARKHORSE_REDIS_CACHE_CA_PEM` / `DARKHORSE_REDIS_LIMITER_CA_PEM`.
- `DARKHORSE_EMAIL_KEY`, `DARKHORSE_SMTP_USERNAME`, `DARKHORSE_SMTP_PASSWORD`, `DARKHORSE_OBJECTS_ACCESS_KEY`, and `DARKHORSE_OBJECTS_SECRET_KEY`.

Specify either the direct value or its `_FILE` path. Specifying both fails. Paths must be absolute, control-free and at most 4096 bytes. Files must be regular, not group/other-writable, valid UTF-8, nonempty and at most 32 KiB, with no NUL. One terminal LF or CRLF is removed. Other whitespace is preserved. The setting's existing format and size constraints still apply. Controlled secret-volume symlinks are followed. Errors omit secret values and paths. No process environment is mutated. Secret files are read during configuration. Replacing a mount is not a live reload mechanism.

Stack directories are owner-only (`0700`), manifests and host CA keys are `0600`. Files mounted as Compose secrets are read-only (`0444`) inside those private host directories so the distinct container users can read their explicitly granted mounts. The private parent directory restricts readers: never copy those files into a shared directory. Compose file secrets are host bind mounts, not an encrypted secret manager, and their `uid`/`gid` remapping is unavailable. See [Docker's secrets behavior](https://docs.docker.com/compose/how-tos/use-secrets/) and [service secret options](https://docs.docker.com/reference/compose-file/services/#secrets). Application environment variables contain file paths, not credential values. Production secret-manager delivery and rotation still require qualification.

## Health, outages and shutdown

- `make stack-status STACK=trial` shows service state. API `/health/live` only proves the process responds. It remains live during a database outage. The edge check verifies local HTTPS and upstream liveness.
- `make stack-check STACK=trial` separately verifies canonical discovery over trusted HTTPS, PostgreSQL-backed signing inventory, and the currently active limiter generation. It is a point-in-time operator observation, not a replacement for request-time authorization or continuous monitoring.
- `DARKHORSE_AUTHORIZATION_CACHE_ENABLED` defaults to `false`. When explicitly enabled, Redis may cache only a signed, versioned policy projection; PostgreSQL still supplies the current revision, token state and final authorization inputs on every check. Cache failure falls back to PostgreSQL. The performance benefit and production topology remain unqualified, so keep it disabled until matched measurements support enabling it.
- Limiter restart or lost continuity rejects sign-in. Repair the service, fence, wait the full deadline, then explicitly activate. Persistent AOF alone is not continuity proof. Automatic failover/recovery is unsupported. Existing token checks still follow their own authoritative-state contracts.
- Database failure rejects authorization checks. A healthy liveness endpoint must not be interpreted as permission to continue accepting credentials.
- `make stack-stop STACK=trial` stops ingress and then the API, retaining dependencies. Rust handles termination gracefully. Docker permits 20 seconds for API drain before forced termination. This does not establish uninterrupted service or safe automatic retries for uncertain writes.
- `make stack-down STACK=trial` removes only that stack's containers/networks and preserves named volumes, manifests and secrets. Restarting the limiter requires the recovery procedure again. `make clean` preserves stack state. There is no public volume-deletion target.

## Backup and quarantined restoration

```sh
make stack-stop STACK=trial
make stack-backup STACK=trial
```

Migration, backup and recovery admission require the API, proxy and all account, operator, migrator and recovery jobs to be stopped. Per-stack deployment, account and catalog Make commands acquire a host lock before acting. This prevents two managed commands from passing the stopped-stack check at the same time. `make stack-lock-status STACK=trial` reports the recorded operation, host, process ID and start time; it does not verify process liveness or remove locks. Direct `docker compose` commands bypass this coordination and must not overlap managed Make operations.

An interrupted process can leave a lock behind. First inspect it with `stack-lock-status`, verify on the recorded host that the process is gone, and inspect the selected Compose project with `stack-status` or Docker before removing `.local/stacks/.operation-trial.lock`. Never remove a lock solely because it is old: Docker or an operator action may still be running, and backups or migrations must not overlap writes. Malformed lock files fail closed and require the same review. There is deliberately no automatic expiry or force-unlock command.

Backup writes an owner-only directory containing a custom-format logical PostgreSQL dump, the immutable-image manifest, and secret/certificate material. A `RECOVERY.txt` file is written only after those copies succeed. A directory without it is incomplete. The archive contains password verifiers, credential state and private keys: encrypt it before transferring it and enforce restricted storage/access and retention. Backups are not exported into images or Git.

The managed restore creates a separate database with connections disabled. It restricts database privileges before enabling connections. A dedicated import login loads the archive into that database. Before and after importing the dump, the fixture requires PostgreSQL to deny `CONNECT` to the runtime, operator and migration-owner roles. A stopped server or a failed password check cannot satisfy that assertion. [PostgreSQL database creation](https://www.postgresql.org/docs/18/sql-createdatabase.html) and [database privileges](https://www.postgresql.org/docs/18/ddl-priv.html).

The fixture checks table presence and compares before/after row counts for browser sessions, session audits, authorization codes, access and refresh credentials, consents, relying-party session references and token audits. It requires nonzero session, session-audit, relying-party-reference and token-audit rows.

Logout qualification additionally compares secret-free projections of all seven logout tables, their session/credential/RP bindings, and both ordering sequences. The stopped-source fixture includes credential revocation events produced by the real triggers, account and credential queue roots, pending and completed cursors, original and replacement destinations, and retried and terminal deliveries. Comparison requires exact source ordering, timestamps, destination revisions, queue progress and sequence positions. Each projected category is bounded to 1,024 rows; overflow fails instead of silently truncating the comparison. This bounds the comparison fixture, not the whole archive or production database.

After restoration, the fixture attempts `UPDATE` and `DELETE` against the nonempty credential-event, destination and audit tables as the restoring administrator. It checks that the immutable-history triggers reject each change and rolls back the probes. The API and delivery workers stay offline throughout inspection.

### Enroll the independent recovery administrator

Before taking a backup, designate a recovery administrator through your organization's
independent identity-verification process. The holder of the enrolled Ed25519 key can
authorize quarantine for one deployment and archive, sign a scoped role review
and separately approve each invalidation action. Ordinary administrator passwords
and restored database roles confer no recovery authority. Protect the Docker host and
the external recovery directory (`.local/stacks/<stack>/recovery/`) separately from
the database and its backups.

On the administrator's independently controlled machine, generate a key pair. Store the
private key under that administrator's custody. Transfer only the public key to the
deployment host over an authenticated channel and verify it with the administrator.

```sh
umask 077
openssl genpkey -algorithm ED25519 -out recovery.key
openssl pkey -in recovery.key -pubout -out recovery.pub.pem
```

On the deployment host, enroll that public key while the original deployment is healthy.

```sh
make stack-recovery-enroll STACK=trial RECOVERY_PUBLIC_KEY=/absolute/path/recovery.pub.pem
```

The pin is write-once. If enrollment is interrupted, repeat it with the same public key. Preserve the administrator's identity, their public key,
the deployment UUID and its canonical issuer in independent operational records.
A stack created before recovery controls existed cannot acquire a serving permit
by repeating setup or enrolling a key. Before upgrading a legacy stack, stop it
on its original release and take a verified backup. Preserve its pinned image and
state while planning an offline transition. A legacy stack or a deployment that
has lost its external control directory must stay offline during recovery.

### Enter quarantine before importing an archive

Stop the API and edge and finish outstanding operator jobs. On the deployment host,
select the actual PostgreSQL dump and produce a request for the administrator.

```sh
make stack-stop STACK=trial
make -s stack-recovery-request STACK=trial RECOVERY_ARCHIVE=/absolute/path/database.dump >request.json
```

The administrator checks the action, deployment UUID, HTTPS issuer, operation UUID
and SHA-256 of the archive against independent records. On the administrator's
machine, sign the exact request bytes, including the final newline. Return the
signature to the deployment host. Editing or reformatting the request changes
what the signature authenticates. [OpenSSL signing command](https://docs.openssl.org/3.3/man1/openssl-pkeyutl/).

```sh
openssl pkeyutl -sign -rawin -inkey recovery.key -in request.json -out request.sig
```

On the deployment host, submit the same request and signature with the selected archive.

```sh
make stack-recovery-begin STACK=trial RECOVERY_ARCHIVE=/absolute/path/database.dump \
  RECOVERY_REQUEST=/absolute/path/request.json RECOVERY_SIGNATURE=/absolute/path/request.sig
```

The host hashes the archive again. A network-isolated recovery process verifies the
signature and the deployment binding, takes exclusive control, and atomically replaces
the serving permit with a quarantine receipt. It acknowledges the operation after
syncing the directory. If acknowledgement is lost, retry with the **same request,
signature and archive**. Wait for successful acknowledgement before importing any data. Preserve those files and the original receipt. A fresh
request represents a different operation.

The managed API holds a shared lock for its lifetime. It reads the permit before
binding a listener or starting any delivery workers. Operator workloads use the
same gate. After quarantine, stopping or restarting containers preserves this
decision. A missing or inconsistent control directory also denies startup. Use a
local filesystem with working directory locks, atomic renames and directory sync.
Keep the directory outside archive rotation. Replacing it with an older copy would
roll back the decision. The host administrator and Docker daemon are trusted.

### Restore the signed archive for inspection

After `stack-recovery-begin` acknowledges quarantine, run the following command
from the deployment host with the same signed request and detached signature.

```sh
make stack-recovery-restore STACK=trial RECOVERY_ARCHIVE=/absolute/path/database.dump \
  RECOVERY_REQUEST=/absolute/path/request.json RECOVERY_SIGNATURE=/absolute/path/request.sig
```

The deployment operator authorizes the local import by invoking this command.
The independent signature identifies the only archive admitted to this quarantine.
On success the command prints the new database name. Its name is
`dh_recovery_` followed by the operation UUID without hyphens. The restore
uses an unlinked temporary file on the host to hold the archive while the
read-only verifier checks its digest against the signed quarantine receipt.
PostgreSQL then reads those same bytes. The staging filesystem must have at least twice the compressed archive size free.
Provide separate capacity for the expanded PostgreSQL database, indexes and WAL.
This command accepts archives up to 8 GiB.

The import login can connect over a Unix socket to its namesake database.
The verifier checks the signature without network access. Before creating the
database, the launcher probes the active PostgreSQL authentication rules for
the import login. A stale rule set stops the operation. For an already fenced
stack, `make stack-down STACK=trial` followed by `make stack-infra STACK=trial`
recreates the containers with the release's mounted `deploy/pg_hba.conf` and
preserves the named data volumes. A limiter restart requires its documented
recovery procedure before eventual activation.

For a stack with an enrolled key whose pinned application image predates
`operator recovery verify`, set `RECOVERY_VERIFY_IMAGE` to the immutable
`sha256:…` ID of a trusted, locally installed Darkhorse image that includes the
command. That image runs only the verifier, with read-only access to recovery
control. A stack without its original quarantine receipt cannot use this path.

The PostgreSQL administrator provisions the target and its roles. A separate,
restricted login runs `pg_restore` in one transaction. The restored object owner
has no login and cannot grant connections to the database. Use a dump from a
trusted source. Its SQL executes with the import role's authority. [PostgreSQL archive restoration](https://www.postgresql.org/docs/18/app-pgrestore.html).

After PostgreSQL commits the import, the restricted login captures a bounded
inventory in a read-only transaction. If requested, it captures a scoped role
observation in a separate read-only transaction. Keep other writers out of the
target throughout. After sealing the login, the launcher checks that the cluster identifier and database OID still match
the values read when it reserved the target. It writes an owner-only completion
record named `restore-complete-<operation>.json` in the stack directory,
outside the database backup and the mounted recovery directory. The record
binds both identifiers to the deployment, issuer, operation, archive digest and
exact signed request presented at import. Preserve it alongside the independent
recovery state.

To check the restore after restarting the operator process, bring up the
database infrastructure and keep the application and delivery workers stopped.
Supply the original request and its detached signature.

```sh
make stack-recovery-inspect STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig
```

The command rechecks the signed quarantine receipt, the loaded connection
rules, the database identity, the privileges of the restore roles and target
connections. PostgreSQL may run its ordinary autovacuum worker. Any session
using a restore role prevents verification. Inspection reads the maintenance
catalogs and the protected host record without rereading the archive. Success
identifies the sealed target for review. A physical copy of the entire cluster can preserve both identifiers,
so operators must also establish custody of the host and its storage.

If the restore is interrupted or the final acknowledgement is lost, retain
the operation UUID, database and roles for inspection. On a hard host failure,
check the active PostgreSQL sessions and the login flag of the operation-specific
role from the maintenance database before further recovery work. A database
administrator must match the database and both roles to the original receipt
before sealing an interrupted import. From the trusted maintenance database,
disable the import login, clear its password, revoke its membership in the
operation-specific object-owner role, revoke its `CONNECT` and the owner's
database `CREATE` privilege, then terminate and verify the absence of sessions
for that login. Verify the ordinary application roles still lack `CONNECT`. The application
and its workers remain fenced throughout. Repeating the command
refuses an existing target. The existence of a database alone cannot establish
that the import completed. Keep the original archive and external quarantine
receipt. If inspection finds a valid completion record, it can confirm the
sealed restore even after a lost terminal acknowledgement. An import made with
a launcher that predates completion records has no such evidence. Treat that target as unverified
and retain it for independent review. The API and delivery workers stay offline
after a successful import.

### Inspect the recovery inventory

Before planning credential replacement, check which kinds of records the
backup retained. Use the same stack and original detached proof as for
inspection. Keep the report with the protected recovery evidence.

```sh
make --silent stack-recovery-inventory STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig
```

The command repeats the seal and admission checks above. It reads the counts
captured during import from the protected completion record without connecting
to the restored database. The JSON report contains the schema version, operation
UUID, approved archive SHA-256, SHA-256 of the exact completion file and
`inventory`. Retain the file digest independently to compare subsequent reads.
The original signature covers the archive request. The completion file and
its digest depend on continued control of the host.

The inventory covers 44 tables for accounts, credentials, application grants,
sessions, tokens, signing keys, media and pending logout work. Each count
includes **all retained rows**, including expired, revoked and finished records.
An integer from 0 through 9,999 is exact at capture time. The string `"10000+"`
means at least 10,000. The Compose rehearsal checks this bound against a
fixture with more than 10,000 capabilities. For example, 20 rows in `refresh_tokens` can represent
several generations of one family. These counts cannot establish how many
credentials still work or whether any queued delivery is safe to send.

New restores write version 4 records. Capture requires the supported table
and primary-key layout, including the logout tables through migration 0044.
The inventory excludes audit tables. Successful capture alone cannot establish
that an archive includes the audit tables required for
[session and code invalidation](#invalidate-restored-browser-sessions-and-authorization-codes)
(`0045`), [personal API key invalidation](#invalidate-restored-personal-api-keys)
(`0046`) or [client and resource secret retirement](#retire-restored-secrets-in-quarantine) (`0047`).
An older or incompatible archive can finish importing and still fail capture.
A failure leaves the target quarantined without a completion record. Retain
the target and the original proof for investigation. Existing version 1–3
records support their original inspection and review operations. An inventory
request for those records fails without printing counts.

### Compare restored application roles with a current approval

A backup can contain a role withdrawn yesterday. To review one user's
assignments in one application, capture the account and application status,
platform administrator membership, assignments, role-to-capability mappings
and revision numbers during the initial restore. Use the principal and application UUIDs
from the directory. Add both to the usual restore command.

```sh
make stack-recovery-restore STACK=trial \
  RECOVERY_ARCHIVE="$archive" RECOVERY_REQUEST="$request" RECOVERY_SIGNATURE="$signature" \
  RECOVERY_REVIEW_PRINCIPAL="$principal" RECOVERY_REVIEW_APPLICATION="$application"
```

The import login reads the selected assignments in a read-only transaction
before it closes. A successful import and seal bind this observation to the
protected completion record. A missing principal or application, an unsupported
schema, a missing application binding, more than 128 assignments or more than
256 role-to-capability pairs prevents a scoped completion. An empty
role set is valid for an existing principal and application. The current
command captures one principal and application per restore. The rehearsal
uses a separate application with two roles and 257 role–capability pairs to
verify overflow handling. The import can finish while snapshot capture fails.
The database then stays quarantined with no completion record. Inspection and
review must fail, and repeating the operation cannot overwrite the target. The original
unscoped format (version 1) supports inspection only. A role-only completion (version 2)
still accepts the original `darkhorse.recovery.review-roles.v1` decision without
status fields or capability pairs. Scoped completions in versions 3 and 4 require
a v2 approval. A role-only decision cannot downgrade a full observation.

Have the independent recovery administrator determine the **current status and
complete grants** for this pair from the organization's entitlement records. A role
retained in the archive is insufficient evidence of current approval. The
administrator signs a UTF-8 JSON document containing these fields.

| Field                                                 | Value                                                                                                                                                                |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`                                              | `darkhorse.recovery.review-roles.v2`                                                                                                                                 |
| `deployment`, `issuer`, `operation`, `archive_sha256` | Exact values from the admitted recovery request                                                                                                                      |
| `principal_id`, `application_id`                      | The two selected UUIDs                                                                                                                                               |
| `approved_role_ids`                                   | Complete list of approved role UUIDs, up to 128 distinct entries. Use `[]` to approve none.                                                                          |
| `principal_active`, `application_active`              | Boolean decisions for the account and application, including disabled states                                                                                         |
| `platform_administrator`                              | Boolean describing the principal’s independent platform membership. An application role does not grant this membership.                                              |
| `approved_role_capabilities`                          | Complete array of up to 256 distinct objects with `role_id` and `capability_id` UUIDs. Every role must also appear in `approved_role_ids`. Use `[]` for no mappings. |
| `issued_at`, `expires_at`                             | Integer Unix seconds. The issue time must have arrived, the expiry must be in the future, and the signed interval may span at most 24 hours.                         |

For example, if the administrator retained the billing role but removed its
refund capability, keep the role in `approved_role_ids` and omit the refund
pair. A comparison of role IDs alone would miss this reduction. Include the
full snapshot of assignments and mappings even for a disabled account so the
review can detect privileges that would become available upon reactivation.

Use canonical lowercase, non-nil UUIDs. The signed v2 document may occupy up to
64 KiB. The complete verifier input, including the protected snapshot and JSON
escaping, must fit in 128 KiB. Use the enrolled Ed25519 key offline to sign the exact file bytes, including
any final newline. Keep the private key outside the deployment. For example,
on the signer's machine:

```sh
openssl pkeyutl -sign -rawin -inkey "$recovery_private_key" \
  -in role-approval.json -out role-approval.sig
```

Return the approval and raw detached signature to the operator. With the
deployment still quarantined, run:

```sh
make --silent stack-recovery-review-roles STACK=trial \
  RECOVERY_REQUEST="$request" RECOVERY_SIGNATURE="$signature" \
  RECOVERY_ROLE_APPROVAL=role-approval.json RECOVERY_ROLE_SIGNATURE=role-approval.sig
```

The JSON report lists roles present in both sets (`matching_role_ids`),
assignments present only at restore (`restored_only_role_ids`), and approvals
missing from that restore (`approved_only_role_ids`). It includes the observed
principal and policy revisions and the SHA-256 digest of the exact approval
bytes. The managed command establishes the source of the snapshot before
running the comparison. Treat the report as private entitlement information.
If approvals overlap, the administrator must confirm which decision is current.
Failure to obtain or verify a current approval leaves the scope unresolved.

The v2 report also shows each status twice, prefixed by `restored_` and
`approved_`. The three `role_capabilities` arrays use the same matching,
restored-only and approved-only grouping as the role IDs. The pairing matters
when two roles grant the same capability. The command can succeed and report
`authority_matches: false`. That result requires investigation. A true result
means all compared facts agree, including when both sides say the account is
disabled. It grants no permission to reopen service.

The comparison covers identifiers and membership at import time. Review
capability meanings, resource and scope bindings, application owners, callback
addresses and credential ceilings separately. The command changes no grants
and leaves the API and delivery workers offline.

### Invalidate restored access tokens and refresh families

Run the five invalidation actions one at a time in any order. Tokens,
[sessions and codes](#invalidate-restored-browser-sessions-and-authorization-codes),
[personal API keys](#invalidate-restored-personal-api-keys),
[client secrets](#invalidate-restored-client-secrets) and
[resource introspection secrets](#invalidate-restored-resource-introspection-secrets)
each require their own signed approval and record their own progress.

Keep the API and workers stopped. This operation irreversibly revokes every
unrevoked opaque access token and refresh family in the **quarantine database**,
including expired rows. It preserves the source database, archive, earlier
audit events, refresh members, expiry times and logout history. It does not
replace credentials, release deliveries or restore a serving permit.

Use an independently trusted archive with the supported Percona PostgreSQL 18
schema. The checks on tables, keys, triggers and functions detect drift in the
write path. They cannot establish the origin or safety of an arbitrary SQL dump.
Maintain exclusive custody of the deployment host, PostgreSQL socket and
Docker daemon throughout recovery.

1. Run [inventory inspection](#inspect-the-recovery-inventory). Compare its
   operation and archive digest with the original recovery request and retain
   the completion digest independently. The counts describe import time.
2. Have the enrolled recovery administrator review the affected deployment and
   approve **both** token classes. Use a new JSON object containing exactly
   the fields below. Use the deployment UUID, issuer, operation UUID and archive
   digest from the verified request. Use the completion digest from inspection.
   Replace all placeholders and choose current integer Unix times in seconds.
   The validity interval includes issuance, excludes expiry and lasts at most
   24 hours.
3. Sign the exact UTF-8 bytes using the enrolled Ed25519 private key offline.
   Keep the private key off the deployment host. Deliver the approval file
   and its detached raw 64-byte signature through the trusted recovery channel.

```json
{
  "action": "darkhorse.recovery.invalidate-tokens.v1",
  "deployment": "<deployment UUID>",
  "issuer": "https://identity.example.org",
  "operation": "<operation UUID>",
  "archive_sha256": "<64 lowercase hex characters>",
  "completion_sha256": "<64 lowercase hex characters>",
  "issued_at": 1800000000,
  "expires_at": 1800003600
}
```

With the original request and signature still available, run one batch.

```sh
make --silent stack-recovery-invalidate-tokens STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig \
  RECOVERY_INVALIDATION_APPROVAL=/trusted/recovery/invalidation.json \
  RECOVERY_INVALIDATION_SIGNATURE=/trusted/recovery/invalidation.sig
```

The command checks the original quarantine receipt and the new signature on
each invocation. The stack lock serializes operations. The PostgreSQL
administrator connects only to the maintenance database. It temporarily grants
the operation-specific local login access to the quarantine database and
membership in the restricted object-owner role. No application role receives
access. PostgreSQL checks the approval window before opening the login and
again inside the write transaction.

Each invocation revokes up to 100 families and 100 access tokens under the
security-state lock. Every transition and its corresponding audit event commit
together. The command closes the login, removes its grants and verifies the
original database seal before reporting a result.

| Result                      | Operator action                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`                   | Repeat the command. A fresh approval for the same restore can renew an expired window.                                                                                                            |
| `complete`                  | Retain the receipt. Only these two classes are complete. A retry returns the recorded result after verifying the seal and authorization.                                                          |
| Failure or missing response | Keep service offline. Check the stack lock and running processes. Retry with valid proof once no competing operation remains. A committed row cannot generate a second revocation audit on retry. |

The private stack directory contains an append-only journal named
`token-invalidation-<operation>-<completion_sha256>`. Restore creates the
empty directory before publishing its completion record. The first approval
creates a `started-<approval_sha256>` directory. A successful final seal adds
a nested `complete-<approval_sha256>` directory. Preserve these directories
alongside the protected completion record. Never create missing markers by
hand. A restore made before journal support requires a fresh quarantined
restore to use this command.

A hard interruption can leave the restricted socket login open. Ordinary
inspection then fails. Confirm the previous operator and its database sessions
have ended. Follow the stack lock procedure before retrying. Only an exact
interrupted writer configuration with a pending journal and fresh valid proof
can resume. The command first reseals that login. Unexpected grants, changed
database identity or missing evidence require independent investigation.
A host or cluster rollback can also roll back local evidence. Maintain external
custody of recovery records and keep service closed if continuity is uncertain.

### Invalidate restored browser sessions and authorization codes

Keep the API and delivery workers offline. This action irreversibly revokes
browser sessions and marks authorization codes consumed in the **quarantine database**,
including expired rows. It preserves authorization requests, consents,
access token and refresh family records, personal keys and existing logout work.
It sends no logout notifications and cannot clear cookies held by relying parties.

Use a fresh managed restore of a trusted, matching Percona PostgreSQL 18 archive
that includes migration `0045`. Restore creates a separate journal for this
action before publishing the completion record. An older restore without the
journal or an archive without the audit table cannot use this command. Preserve
the existing evidence. Never create missing markers or patch a sealed target.

1. Run [inventory inspection](#inspect-the-recovery-inventory). Verify the
   operation and archive digest against the original signed request. Retain the
   completion digest independently. The inventory remains an import-time snapshot.
2. Have the enrolled recovery administrator approve **both** browser sessions
   and authorization codes. Prepare a new JSON file with exactly the fields
   below. Copy the deployment, issuer, operation and archive digest from the
   verified request and the completion digest from inspection. Replace the
   example times with current integer Unix seconds. The validity window includes
   issuance, excludes expiry and lasts at most 24 hours.
3. Sign the exact UTF-8 bytes offline with the enrolled Ed25519 private key.
   Deliver the file and the raw 64-byte detached signature over the trusted
   recovery channel. Each approval authorizes only its named action.

```json
{
  "action": "darkhorse.recovery.invalidate-sessions-codes.v1",
  "deployment": "<deployment UUID>",
  "issuer": "https://identity.example.org",
  "operation": "<operation UUID>",
  "archive_sha256": "<64 lowercase hex characters>",
  "completion_sha256": "<64 lowercase hex characters>",
  "issued_at": 1800000000,
  "expires_at": 1800003600
}
```

Run one batch with the original quarantine proof and the new approval.

```sh
make --silent stack-recovery-invalidate-sessions-codes STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig \
  RECOVERY_INVALIDATION_APPROVAL=/trusted/recovery/sessions-codes.json \
  RECOVERY_INVALIDATION_SIGNATURE=/trusted/recovery/sessions-codes.sig
```

The launcher verifies the receipt, restore identity and approval under the
stack lock. It uses the same temporary restricted login and database clock
checks as [token invalidation](#invalidate-restored-access-tokens-and-refresh-families).
Under the security-state lock, one transaction selects up to 100 unrevoked
sessions and 100 unconsumed codes in digest order. It sets `revoked` on the
selected sessions and `consumed` on the selected codes. These limits bound
writes. Finding the remaining rows can require scanning more than 100 records.
Each nonempty batch must append and verify one
`recovery_invalidation_audit` row with the operation UUID, completion and
approval digests, both change counts and database time. An audit failure rolls
back both updates. The command closes the login and verifies the seal before
reporting a result.

Check the JSON result's `action`, `operation` and `completion_sha256` against
the signed approval. If `status` is `pending`, repeat the same command with a
current approval. If `status` is `complete`, retain the receipt for these two
classes. Each other action has its own receipt.
Preserve the private stack journal
`session-code-invalidation-<operation>-<completion_sha256>`, its
`sessions-started-<approval_sha256>` directory and the nested
`sessions-complete-<approval_sha256>` directory once present. The two marker
digests can differ if the administrator renews the approval.

If the reply is lost, a batch may have committed. Check the stack lock and
active processes before retrying this same action. An interrupted writer can
resume only with the expected grants, a pending journal and valid proof.
Renew an expired approval for the same restore. A retry skips rows already
changed and adds no audit entry when no work remains. Keep the deployment
offline if the seal or journal cannot be verified.

### Invalidate restored personal API keys

Keep the API and delivery workers offline. This action irreversibly revokes
all remaining personal API keys in the **quarantine database**, including
expired keys and keys issued without an expiry. It leaves the source database
and archive untouched. It neither issues replacements nor restores service.

Use a fresh managed restore of a trusted, matching Percona PostgreSQL 18 archive
that includes [migration 0046](../crates/adapters/migrations/0046_recovery_personal_key_audit.sql).
Restore creates a private journal for this action before publishing the
completion record. If the journal or audit table is missing, preserve the
target and evidence for review. Never create markers by hand or modify a
sealed restore.

1. Run [inventory inspection](#inspect-the-recovery-inventory). Match the
   operation and archive digest to the signed quarantine request. Retain the
   completion digest independently. Inventory and any scoped role snapshot
   continue to describe the original import.
2. Ask the enrolled recovery administrator to approve personal key revocation
   in a new JSON file with exactly the fields below. Use the deployment,
   issuer, operation and archive digest from the verified request and the
   completion digest from inspection. Replace the example times with current
   integer Unix seconds. The validity window includes issuance, excludes
   expiry and lasts at most 24 hours.
3. Sign the exact UTF-8 bytes offline with the enrolled Ed25519 private key.
   Transfer the file and its detached raw 64-byte signature over the trusted
   recovery channel. Token and session approvals cannot authorize this action.

```json
{
  "action": "darkhorse.recovery.invalidate-personal-keys.v1",
  "deployment": "<deployment UUID>",
  "issuer": "https://identity.example.org",
  "operation": "<operation UUID>",
  "archive_sha256": "<64 lowercase hex characters>",
  "completion_sha256": "<64 lowercase hex characters>",
  "issued_at": 1800000000,
  "expires_at": 1800003600
}
```

Run one batch with the original quarantine proof and the new approval.

```sh
make --silent stack-recovery-invalidate-personal-keys STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig \
  RECOVERY_INVALIDATION_APPROVAL=/trusted/recovery/personal-keys.json \
  RECOVERY_INVALIDATION_SIGNATURE=/trusted/recovery/personal-keys.sig
```

The launcher checks the receipt, restore identity and signed approval under
the stack lock. It uses the same temporary restricted login, database clock
checks and final seal verification as [token invalidation](#invalidate-restored-access-tokens-and-refresh-families).
The transaction rejects inconsistent credential and key records or an open
invitation that names a personal key as its issuer credential. Investigate
these conditions offline.

Under the security-state lock, one batch sets `credentials.revoked` on up to
100 unrevoked credentials of kind `personal_key`. Checking the restored data
can require scanning more rows. Each nonempty batch advances the shared policy
revision once through the existing credential trigger. The same transaction
must append and verify one `recovery_personal_key_audit` row containing the
operation UUID, completion and approval digests, count and database time.
Audit failure rolls back the revocations and revision change. Key metadata,
verifiers, grants and user audit history remain intact. Passwords, sessions,
tokens, invitations and delivery queues remain unchanged.

Check the JSON report's `action`, `operation` and `completion_sha256` against
the approval. If `status` is `pending`, repeat the command with a current
approval for the same restore. If `status` is `complete`, retain the receipt
for personal keys only.

Preserve the stack journal `personal-key-invalidation-<operation>-<completion_sha256>`,
its `keys-started-<approval_sha256>` directory and the nested
`keys-complete-<approval_sha256>` directory once present. The digests can
differ if the administrator renews the approval.

After interruption or a lost reply, check the stack lock and active processes
before retrying this action. A batch may have committed. A retry skips revoked
keys. An empty batch adds no audit row and leaves the policy revision unchanged.
An interrupted writer requires the expected grants, a pending journal and
valid proof. Keep service closed if the seal or journal cannot be verified.

### Retire restored secrets in quarantine

Keep the API and delivery workers offline. Client secrets and resource
introspection secrets require **separate signed approvals**. Each action
irreversibly retires every remaining secret of its type in the quarantine
database, including current, overlapping and expired secrets, even for
inactive accounts, applications or registrations. Both actions preserve the
source database and archive. Neither action issues replacements.

Use a fresh managed restore of a trusted, matching Percona PostgreSQL 18
archive with [migration 0047](../crates/adapters/migrations/0047_recovery_secret_audit.sql).
Restore creates two private stack journals before publishing the completion
record. If a journal or the audit table is missing, retain the target and
evidence for review. Never create markers by hand or patch a sealed restore.

1. Run [inventory inspection](#inspect-the-recovery-inventory). Match the
   operation and archive digest against the signed quarantine request. Keep
   the completion digest independently. The inventory and any role snapshot
   continue to describe the original import.
2. For each action, have the enrolled recovery administrator prepare a new
   UTF-8 JSON object with exactly the fields below. Use the action string
   from the corresponding command section. An approval for one type cannot
   authorize the other.
3. Sign each file's exact bytes offline with the enrolled Ed25519 private
   key. Transfer each file and its raw 64-byte detached signature over the
   trusted recovery channel.

| Field                                                 | Value                                                                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`                                              | The exact identifier for [clients](#invalidate-restored-client-secrets) or [resources](#invalidate-restored-resource-introspection-secrets) |
| `deployment`, `issuer`, `operation`, `archive_sha256` | Values from the original verified request                                                                                                   |
| `completion_sha256`                                   | Digest from inventory inspection, in 64 lowercase hex characters                                                                            |
| `issued_at`, `expires_at`                             | Integer Unix seconds. The window includes issuance, excludes expiry and lasts at most 24 hours.                                             |

#### Invalidate restored client secrets

Use `darkhorse.recovery.invalidate-client-secrets.v1` as the signed
`action` in the [approval](#retire-restored-secrets-in-quarantine).
Run one batch with the original quarantine proof and the client approval.

```sh
make --silent stack-recovery-invalidate-client-secrets STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig \
  RECOVERY_INVALIDATION_APPROVAL=/trusted/recovery/clients.json \
  RECOVERY_INVALIDATION_SIGNATURE=/trusted/recovery/clients.sig
```

Each batch sets `retired` on up to 100 rows in `oauth_client_secrets`.
The existing row trigger advances the shared policy revision once per
secret retired. Client registrations and their revisions stay unchanged.
Preserve the stack journal `client-secret-invalidation-<operation>-<completion_sha256>`,
its `clients-started-<approval_sha256>` directory and the nested
`clients-complete-<approval_sha256>` directory once present.

#### Invalidate restored resource introspection secrets

Use `darkhorse.recovery.invalidate-resource-introspection-secrets.v1` as
the signed `action` in the [approval](#retire-restored-secrets-in-quarantine).
Run one batch with the original quarantine proof and the resource approval.

```sh
make --silent stack-recovery-invalidate-resource-introspection-secrets STACK=trial \
  RECOVERY_REQUEST=/trusted/recovery/request.json \
  RECOVERY_SIGNATURE=/trusted/recovery/request.sig \
  RECOVERY_INVALIDATION_APPROVAL=/trusted/recovery/resources.json \
  RECOVERY_INVALIDATION_SIGNATURE=/trusted/recovery/resources.sig
```

Each batch sets `retired` on up to 100 rows in `resource_introspection_secrets`.
The existing statement trigger advances the shared policy revision once per
nonempty batch. Resource registrations and their revisions stay unchanged.
Preserve the stack journal `resource-secret-invalidation-<operation>-<completion_sha256>`,
its `resources-started-<approval_sha256>` directory and the nested
`resources-complete-<approval_sha256>` directory once present.

#### Check a secret retirement batch

Both commands use the stack lock, temporary restricted login and database
clock checks described for [token invalidation](#invalidate-restored-access-tokens-and-refresh-families).
The security-state lock covers selection, retirement and audit. Checking
the restored data can require scanning more than 100 rows. Existing triggers
reject a transition if the recorded overlap expires more than five minutes
after the current database time. Investigate the archive and clock offline
if this happens. Keep the original expiry times and triggers intact.

Each nonempty transaction must append and verify one `recovery_secret_audit`
row with the operation UUID, completion and approval digests, counts for
both secret types and database time. The other type's count must be zero.
An audit failure rolls back the retirements and policy revision changes.
Both actions preserve verifiers, timestamps, prior audits, grants, tokens,
sessions, personal keys and delivery queues.

After verifying the database seal, the launcher returns a JSON report.
Match `action`, `operation` and `completion_sha256` against the approval.
If `status` is `pending`, repeat that command with a current approval. If
`status` is `complete`, retain the receipt for that secret type only. A renewed
approval for the same action and restore can give the start and completion
markers different approval digests.

After interruption or a lost reply, check the stack lock, processes and
database sessions before retrying. The lock labels are `invalidate-client-secrets`
and `invalidate-resource-secrets`. A batch may have committed. Retry the same
action with current proof. Retries skip retired rows. With no rows left, the
command skips the update, leaves the policy revision unchanged and writes no
audit row.

The two actions share a temporary database login. If both journals are
pending, either action with its own valid approval can close an interrupted
login with the expected grants. The launcher verifies closure before it opens
a fresh login and processes only the approved secret type. The other journal
remains pending. Keep service offline if the seal or journal is uncertain.

### Returning to service

**Restored databases must remain quarantined even after all five invalidation actions complete.** A backup can predate a disabled account, a revoked client secret or a removed role. Restoring intact rows alone cannot establish who should have access today. Keep the original backup and its audit history intact.

Darkhorse’s recovery design requires forced reauthentication and credential replacement. Reopening a deployment will require the following steps.

1. Use the enrolled independent recovery authority to enter quarantine before importing the archive. Keep the API, operator workflows and outbound notification workers offline during reconciliation.
2. Reconcile account status, administrator eligibility, application and resource ownership, grants, callback URLs and logout destinations against independent current records. Keep unverified accounts and integrations disabled.
3. Complete all five invalidation actions. Separately invalidate restored authorization requests, password verifiers and outstanding invitations or recovery links. Re-enroll verified users and integrations with fresh credentials. Coordinate session invalidation with relying parties that maintain their own cookies.
4. Reconcile signing keys and their publication windows, rotate affected deployment credentials, and re-establish the limiter with its full recovery wait. Verify external objects and review queued notifications against current destinations before enabling delivery.
5. Prove that a crash or retry at each stage leaves service closed, that pre-recovery credentials are denied, and that newly approved credentials receive only reconciled access. Record the recovery decision and its evidence outside the restored snapshot.

Reconciliation beyond the scoped role comparison, credential replacement and the reopening procedure remain open in [#33](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/33). `stack-backup` produces the archive for inspection. Never restore over a serving database.

## Rotation, migrations and upgrades

Signing rotation uses the existing stage → publication wait → activation → retirement lifecycle. Use `stack-signing-status`, `stack-signing-generate`, `stack-signing-activate` and `stack-signing-retire` with observed revisions and key IDs. Retirement preserves the verification window. See the [signing contract](provider.md) for overlap and emergency-compromise limitations.

There is no automatic upgrade, credential rotation, CA renewal, down-migration, or image rollback command in this increment. Schema migration is explicit with HTTP serving stopped. It applies embedded checksummed migrations and then reviewed runtime/operator grants. Never edit an applied migration or replace live database credentials merely by rewriting a file. Future upgrades must preserve the canonical issuer and compatible identity material, qualify old/new schema compatibility, restore into quarantine to verify backups, and document irreversible transitions. A previous image is not automatically compatible with a newer schema, and an old database snapshot is not a safe authorization rollback.

### Existing stack role transition

New stacks use manifest version 2. Version 1 stacks are refused with their files
and data preserved. Setup does not generate replacement credentials or fall back
to the old shared owner credential. Initialization SQL runs only on empty database
volumes, so restarting PostgreSQL will not create the new role on an existing one.

For a retained qualification stack, use a reviewed offline maintenance window:

1. With the previous checkout, stop HTTP serving, finish all operator processes,
   exclude other writers and create a protected backup. Keep the recorded issuer,
   database volume, image identities, keys and existing credentials.
2. Using trusted database-administrator access, create `darkhorse_operator` with
   LOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS,
   no memberships or owned objects. Set an independent random 32-byte hexadecimal
   password through protected input, never command arguments or logs. Grant only
   CONNECT to the application database before the reviewed policy is applied.
3. Provision matching read-only `operator-password` and `operator-db` files in the
   existing owner-only secrets directory. The URL uses `darkhorse_operator` at
   `postgres:5432/darkhorse`. TLS verification remains mandatory. Preserve every
   existing secret. Review permissions and test this login over verified TLS.
4. Apply `deploy/grant-runtime.sql` using the schema owner or database administrator
   with writers stopped. Review failures. Never substitute the owner URL
   for operator access. Confirm both nonowner roles and their denials as described
   in [database authority](database-authority.md).
5. Review the new Compose configuration and change only the private manifest's
   version to 2 once provisioning is complete. Recreate operator containers so
   old owner mounts are gone. Verify operator status and runtime readiness before
   resuming. Owner credentials now belong only to explicit migration/maintenance.

A changed manifest is not evidence that database provisioning succeeded. An
interrupted transition stays offline until grants and secret delivery are checked.
This is a manual transition for the qualification topology, not an automatic
production upgrade or secret-rotation procedure. Do not delete retained volumes
or re-bootstrap identity as an upgrade shortcut.

## Verification and remaining qualification

```sh
make ci
make test-postgres
make docker-build
make docker-smoke
make test-compose
```

`test-compose` uses its own randomly named stack, generated users/credentials and port, then removes only its disposable containers, volumes and files. It verifies internal DNS and trusted TLS from host/container clients. Rejects an untrusted CA and wrong hostname. Checks separate runtime/operator/migration secret mounts and denied nonowner migrations. Performs real PKCE authorization, independent ID-token signature validation, opaque introspection and UserInfo. Exercises cache loss, limiter restart/recovery, database loss, application restart and durable state. And restores a dump into quarantine. Recovery/publication tests use explicit clock fixtures in their disposable database after checking premature activation fails. They do not establish a 904-second elapsed-wall-clock soak. Service-free unit tests cover configuration source selection and deployment policy. Real file-boundary failures run in `test-postgres`.

These checks do not yet qualify sustained capacity, memory exhaustion, direct Docker command coordination, production certificates, internet exposure, complete CLI security, secret rotation, upgrade/rollback, SMTP/object-service recovery or restoration to service. Managed Make operations serialize per stack, but this local lock is not a distributed lock or production orchestration primitive. Track the remaining criteria in #19 and its linked issues. The unchanged 100% authored-line coverage target remains separately tracked in [#2](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/2). Passing deployment smoke tests does not meet that target.

## Authenticated administration launchers

Use `stack-account-exec` for a running API and `stack-account-run` for a one-shot
account command, with HTTP running or stopped. See the [container account
runbook](container-accounts.md) for protected input, explicit confirmation, exit
status, dependency requirements and interrupted-operation reconciliation.

`stack-catalog-exec` and `stack-catalog-run` list applications or clients through
the same runtime workloads, protected-input transport and resource limits. See the
[catalog selectors and examples](operator-catalog.md#make-launchers). The disposable
suite exercises both public targets, including denial after administrator demotion
and restored catalog audit records.
