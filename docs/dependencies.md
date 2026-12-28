# Dependency boundaries

Application lockfiles are committed. Update dependencies in a reviewed change, run the documented checks, and record compatibility/security findings. Dependency installation is separate from offline test execution. No claim of a complete dependency security audit is implied by a successful build.

- **Axum 0.8.9**, Serde, Tokio, and Tower are confined to HTTP/runtime adapters and composition. Transport rejections redact malformed request contents. Request body limits remain explicit at consuming routes.
- **envbind 0.1.0** is pinned at the configuration adapter. Tests use `MapEnvironment`. Complete settings, including library defaults, are validated before listener binding. Process environment access is restricted to the server/operator boundary. Core logic receives explicit inputs. [API documentation](https://docs.rs/envbind/0.1.0/envbind/)
- **restqs 0.2.0** stays in the query adapter, pinned with default features disabled. Administrative directory and catalog routes reuse its allowlisted status and limit parsing. The adapter handles literal search and keyset cursors separately. Query criteria never establish caller authority. Mandatory owner and administrator predicates come from authenticated use cases. The source-defined `DirectoryCriteria` example remains isolated from HTTP publication. See the [compatibility review](#query-parser-update) and [API documentation](https://docs.rs/restqs/0.2.0/restqs/).
- **SQLx 0.9.1** is confined to the PostgreSQL adapter (MIT/Apache-2.0). Selected functionality is PostgreSQL, Tokio, rustls with ring, migrations/macros and UUIDs. Runtime parameterized queries avoid a compile-time database requirement. Only embedded migration macros are used. No query schema is fetched during unit compilation. SQL/client errors map to project-owned redacted failures. [SQLx documentation](https://docs.rs/sqlx/0.9.1/sqlx/)
- **RustCrypto argon2 0.6.0** (MIT/Apache-2.0), **getrandom 0.4**, **zeroize 1**, and **uuid 1.26.1** implement the password/entropy boundary. Argon2 uses allocation, PHC formatting and zeroization features. Hashing parameters and bounded worker admission are explicit. No custom cryptographic primitive is implemented. Exact transitive versions are locked. The selected memory/work profile exceeds the OWASP minimum but still needs workload-specific measurement for future login capacity. [Argon2 API](https://docs.rs/argon2/0.6.0/argon2/), [password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- **Percona Distribution for PostgreSQL**, using Percona Server **18.6.1** based on PostgreSQL **18.6**, supplies the local Compose and integration database image, pinned by multi-platform digest. It uses the PostgreSQL License plus the licenses of bundled components. Preserve their notices. The container includes more than the database server. Rust, Node and Debian image stages are pinned. Image updates require a reviewed digest change and compatibility/smoke checks. See the [container and migration contract](percona.md), [release notes](https://docs.percona.com/postgresql/18/release-notes/release-notes-v18.6.1.html), and [licensing information](https://docs.percona.com/postgresql/18/licensing.html).
- **Caddy 2.11.4** supplies the pinned Alpine proxy image for [Compose qualification](compose.md). The derived image removes the executable's privileged-port capability. TLS keys and trust material arrive through explicit secret mounts. Its [host matcher](https://caddyserver.com/docs/caddyfile/matchers#host) and [fallback handler](https://caddyserver.com/docs/caddyfile/directives/handle) reject requests for other hostnames. The proxy contains no identity policy or application session logic.
- **SvelteKit**, **Svelte**, **Tailwind CSS**, and **shadcn-svelte** provide the static TypeScript UI. Exact resolved versions are in `pnpm-lock.yaml`. The button and utility source were installed using shadcn-svelte CLI 1.6.1. Styling uses local system fonts, with no remote font requirement.

## December security updates

The December 28 audit of `7ab1b1c` reported eight Rust advisories, three yanked
packages and five JavaScript advisories. [Issue #51](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/51)
tracks the resolutions. The server uses lettre 0.11.27, serde_json 1.0.157 and
the serde, serde_core and serde_derive 1.0.230 family. SMTP still uses the
existing Rustls transport with the same feature selection.

The console toolchain resolves Vite 8.4.6, minimatch 11.0.10, semver 7.8.6,
parse5 8.1.1 and postcss-selector-parser 7.2.1. The three scoped minimatch
overrides retain the original parent restrictions. Remove each as its parent
resolves a patched version with the minimum release age and audit checks in
effect. Development servers should stay bound to loopback. The packaged UI
consists of static assets.

## SvelteKit 3 migration

The **2026-10-26** console toolchain uses SvelteKit **3.1.0**, Svelte **5.57.2**,
`@sveltejs/adapter-static` **4.0.0**, Vite **8.3.5**, the Svelte Vite plugin
**7.3.0**, and TypeScript **6.0.3**. Node **24.19.0** and pnpm **11.19.0** remain
pinned. Installation retains the one-day minimum release age; the lockfile records
the qualified versions. These versions satisfy the requirements in the
[upstream migration guide](https://svelte.dev/docs/kit/migrating-to-sveltekit-3).

Source and component-generator aliases use the package's `#lib` imports with
explicit module extensions. Type checking extends `$app/tsconfig`, includes both
source and parallel tests, and inherits its no-emit mode. Vite performs compilation;
the obsolete TypeScript import-rewriting option was removed. Browser-environment
imports use `$app/env`, and documentation downloads use the asset-path helper.
The asset-budget and browser checks locate route modules in the new
`generated/build/client-optimized` directory and reject missing manifest entries.

Configuration remains in `vite.config.ts`. The static adapter, prerendered routes
and hash-based content-security policy remain enabled. Deployment-version polling
is explicitly disabled to preserve the previous request behavior. The architecture
check also rejects SvelteKit 3's expanded server/remote filename conventions.
Rust continues to own authentication, cookies, authorization and all server behavior.

The upgrade resolves
[GHSA-pfhg-q3qv-9q6r](https://github.com/sveltejs/kit/security/advisories/GHSA-pfhg-q3qv-9q6r)
and [GHSA-27mw-82g8-phjj](https://github.com/sveltejs/kit/security/advisories/GHSA-27mw-82g8-phjj).
The historical `cookie 0.7.2` override is removed: SvelteKit now declares and locks
`cookie 2.0.1`. No advisory ignores or scan exclusions were introduced. A passing
full-lockfile scan is dated evidence, not a guarantee against future advisories.

The framework's larger client runtime initially exceeded the existing total asset
budget. The internal translation encoding now stores validated messages in contract
order, eliminating redundant numeric indices while retaining complete runtime
validation. Source catalogs remain readable and unchanged. The
[matched build comparison](measurements/sveltekit-3-2026-10-26.json) records the
framework-only and final sizes; both asset ceilings are unchanged. The build retains default
minification and automatic chunk splitting. API documentation remains lazy.
These are asset measurements, not application latency or throughput benchmarks.

Upgrade through the normal locked dependency installation, then run `make ci`,
`make test-browser-focused` and `make audit-dependencies`. Publish generated HTML
and hashed assets together. This frontend migration requires no database change.
Rollback means restoring the previous complete source/lockfile/build artifact,
including its translation decoder; do not mix generated assets from different
versions. The previous SvelteKit release reintroduces the recorded advisories and
cannot satisfy dependency qualification. Prefer a forward repair for release use.

## Query parser update

Reviewed on **2026-09-26 UTC**: Darkhorse upgrades to published **restqs 0.2.0**,
using the upstream release tag [`v0.2.0`](https://github.com/OneTesseractInMultiverse/restqs/tree/e1f3cbdd5e7c722c5eb623a4faaba6a16703fbdc).
The tag resolves to commit `e1f3cbdd5e7c722c5eb623a4faaba6a16703fbdc`, which
GitHub marks as signature-verified. Cargo verifies the downloaded crate archive
against the registry checksum recorded in `Cargo.lock`. The crate remains MIT-licensed,
declares Rust 1.85, has no package
dependencies or build script, and retains empty default features. Darkhorse's
workspace toolchain is newer. [Release notes](https://github.com/OneTesseractInMultiverse/restqs/releases/tag/v0.2.0)
and the [migration guide](https://github.com/OneTesseractInMultiverse/restqs/blob/v0.2.0/docs/migration-0.2.md)
document this breaking release.

The query catalog now contains logical public fields only; physical column
identifiers no longer belong in the parser configuration. Darkhorse makes that
change for its sole `status` filter. The optional SQLx generation feature remains
disabled. Darkhorse continues to own parameterized SQL, literal search, keyset
cursors, authorization predicates and fixed HTTP failures. Client input cannot
choose a storage column or establish authority. The catalog still admits only
`status`; the adapter rejects all other public filter/control names and duplicate
decoded keys before parser execution, with raw query and decoded value limits.

The 0.2 release also rejects duplicate query controls, non-finite float values,
ordered list comparisons, duplicate catalog fields and invalid regex flags. The
administrative adapter does not expose float fields, regex, arbitrary sort or
projection controls, so those parser capabilities remain unavailable. Duplicate
controls remain rejected at Darkhorse's own boundary, preserving its fixed error
mapping independently of upstream error details. Existing directory/catalog
tests cover accepted status and pagination values, literal search/cursor handling,
duplicate and unknown parameters, size limits, and fixed failures. No authorization
or SQL policy moved into the library.

This is a compatibility/security maintenance update, not a performance feature.
The parser remains on the management request path and retains identical query
budgets. A local release-mode comparison that constructed the same catalog and
parser per request measured medians of 358.7 ns/op for 0.1.1 versus 351.2 ns/op
for 0.2.0 on an accepted status/limit/skip query, and 322.5 versus 298.1 ns/op
on a rejected status query. Each result is the median of seven 500,000-request
rounds after warmup, with execution order alternated. Issue #45 records the Rust
version and full limitations: this narrow parser-only measurement excludes HTTP,
database work, contention and production traffic, and does not establish an
application throughput improvement.

### Historical 0.1.1 compatibility notes

The 0.1.1 parser added enforcement of `max_value_bytes` for pagination values
after percent decoding. Darkhorse already configured a 32-byte limit, but 0.1.0 accepted longer
zero-padded values when their numeric result remained in range. Source-defined
regressions demonstrate that 32-byte values remain valid and 33-byte values fail,
both literally and percent-encoded. Administrative directory and catalog routes
return their fixed HTTP 400 errors without calling application services. The
2,048-byte raw query limit, page size range of 1–100, allowlisted status filters,
canonical nonzero cursors, and separate 100-character literal search limit remain.
Search text containing operator characters is still literal text.

The 0.1.1 release also changed operator recognition, date validation, regex restrictions
and null SQL translation. Darkhorse exposes no date, regex, sort, projection or
arbitrary-field query interface, and consumes no generated SQL. Tests preserve
those rejections and accepted status/search/cursor behavior. Although upstream
improves error display redaction, error fields and debug formatting can retain
input. Darkhorse continues to discard parser errors at the adapter boundary and
uses project-owned failures and fixed transport messages. Do not log raw library
errors or query strings. This source and compatibility review supplements the
[complete-lockfile advisory check](#release-advisory-review); it does not establish
an independent security audit or a performance improvement.

## Redis infrastructure

Redis Open Source **8.10.1** is pinned by digest for independent cache and limiter instances. **redis-rs 1.7.0** (BSD-3-Clause) is pinned with default features disabled. Active features are `tokio-rustls-comp` and `tls-rustls-webpki-roots`, and `script`. `percent-encoding` performs explicit credential comparison during configuration validation. Framework types stay in adapters. See [Redis infrastructure](redis.md) for actual setup, connection budgets and enforcement and recovery behavior. This feature review and successful testing are not a complete dependency advisory audit. [Redis client API](https://docs.rs/redis/1.7.0/redis/)

Redis 8 offers RSALv2, SSPLv1 and AGPLv3 licensing options. The project license/release decision remains separate and unresolved. Preserve applicable third-party notices when packaging the server. [Redis licenses](https://redis.io/legal/licenses/)

Cache and limiter use separate instances/configuration, identities, memory policies, deadlines, and recovery behavior. PostgreSQL remains authoritative. New authorization checks after a revocation commit must observe authoritative state before reusing versioned computation. Cache absence/corruption must be a miss. Limiter uncertainty must reject affected attempts. Unit commands never provision Redis. Connection diagnostics do not grant admission. The shared limiter validates PostgreSQL authority before and after an atomic Redis charge. The optional [computation cache](authorization.md) stores policy projections for resource introspection. It defaults to disabled pending comparative performance evidence.

## Browser authentication

RustCrypto **sha2 0.11.0** and **hmac 0.13.0** provide session digests and keyed
login budget identifiers inside adapters. They were already transitive Rust
dependencies. Direct versions are now explicit. No custom digest/MAC primitive is
implemented. **Playwright 1.63.0** is a root development dependency for disposable
Chromium integration. Browser downloads are explicit through `make browser-install`.
Unit tests require no browser installation. These additions do not constitute a
complete advisory or license audit. See [authentication](authentication.md).

## Signing keys

**aws-lc-rs 1.18.1** (ISC/Apache-2.0. Locked **aws-lc-sys 0.45.0**) supplies RSA-3072
key generation/PKCS#8 import, RS256 and AES-256-GCM. It stays inside adapters.
Default features are disabled. Allocation, non-FIPS, prebuilt NASM and ring-compatible
public-key component access are explicit. This build does not claim FIPS certification.
The native dependency requires a C/C++ build toolchain. MacOS command-line developer
tools and the pinned Rust Docker builder provide it. **base64 0.22.1** supplies
canonical unpadded URL-safe encoding, and **ring 0.17.14** is a direct development
dependency for independent RS256 verification. SHA-256 and OS entropy reuse existing
adapters. [AWS-LC API](https://docs.rs/aws-lc-rs/1.18.1/aws_lc_rs/),
[build requirements](https://aws.github.io/aws-lc-rs/requirements/index.html).

The current lockfile receives the complete advisory scan described below.
Review [maintainer advisories](https://github.com/aws/aws-lc-rs/security/advisories)
and rerun the scan for each update or release. A passing scan does not establish
an independent cryptographic audit or license review.

## Email delivery

**Lettre 0.11.27** (MIT) stays in the SMTP adapter. Defaults are disabled. The
selected features are `builder`, `smtp-transport`, `tokio1-rustls`, `ring`, and
`webpki-roots`. There is no sendmail, tracing, connection pool or Boring TLS
backend. SMTP uses implicit TLS with certificate and hostname validation. An
optional explicit private CA adds a trust anchor. SHA-256, HMAC, OS entropy and
zeroization reuse existing dependencies. [Pinned API](https://docs.rs/lettre/0.11.27/lettre/).

The three published Lettre RustSec advisories were reviewed on 2026-09-19.
The pinned version is outside their affected ranges: the Boring TLS hostname
issue is fixed from 0.11.22 (and does not affect rustls). The older SMTP-body and
sendmail-injection issues were fixed before 0.11. This targeted review is not a
complete transitive advisory or license audit. [Lettre advisories](https://rustsec.org/packages/lettre.html).

**rustls-pki-types 1.15.1** (MIT/Apache-2.0. Already present transitively) is now an explicit adapter dependency for strict single-certificate PEM parsing. Empty or multi-certificate custom trust inputs are rejected before TLS configuration.

## Profile and image dependencies

- `isocountry` 0.3.2 (MIT) supplies the compiled ISO country list. `rlibphonenumber` 2.2.12 (Apache-2.0, libphonenumber 9.0.39 metadata) validates canonical international contact numbers. [Country API](https://docs.rs/isocountry/0.3.2/isocountry/), [phone API](https://docs.rs/rlibphonenumber/2.2.12/rlibphonenumber/). See the [replacement review](#phone-validator-replacement).
- `image` 0.25.10 (MIT/Apache-2.0), default features disabled, activates only PNG and JPEG decoding/encoding. Width/height limits are strict. Allocation limits are best effort. [Decoder limits](https://docs.rs/image/0.25.10/image/struct.Limits.html).
- Official AWS `aws-sigv4` 1.6.6 and `aws-credential-types` 1.3.1 (Apache-2.0) supply S3 HTTP signing and explicit static credentials inside the media adapter. Defaults are disabled; only HTTP signing and HTTP 1.x request types are selected. Existing `reqwest` 0.13.5 supplies rustls/ring HTTP transport, including streaming and HTTP/2 support. `futures-util` provides bounded stream consumption. No custom cryptographic primitive or ambient credential-provider chain is implemented. Exact transitive dependencies are locked. [Signing API](https://docs.rs/aws-sigv4/1.6.6/aws_sigv4/http_request/index.html).
- RustFS 1.0.0 (Apache-2.0) is the pinned local/disposable S3-compatible service. It is not the required production provider. [Upstream release](https://github.com/rustfs/rustfs/releases/tag/1.0.0).

## Local Kubernetes verifier

[kind 0.33.0](https://github.com/kubernetes-sigs/kind/releases/tag/v0.33.0) is an optional host-only integration-test dependency. Verify its official release checksum before installation. The harness pins `kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed` and uses explicit private kubeconfig/context arguments. The [pinned kindnet source](https://github.com/kubernetes-sigs/kind/blob/v0.33.0/images/kindnetd/cmd/kindnetd/main.go) activates a network-policy controller with fail-open evaluation errors. Normal-path enforcement in this local fixture does not qualify production CNI failure behavior. Kubernetes API validation was exercised with kubectl 1.36.1. See [Kubernetes qualification](kubernetes.md) for topology and limits.

## CLI interface dependency

Clap **4.6.7** (MIT OR Apache-2.0) is pinned in the adapter layer with defaults
disabled and only `derive`, `std`, `help` and `usage` active. Color, suggestions,
environment-backed arguments and rich error context are disabled. The CLI drops
raw parser errors and emits fixed diagnostics. The new locked packages are
`clap`, `clap_builder` and `clap_derive` 4.6.7, `clap_lex` 1.1.1, and `anstyle`
1.0.14. All use MIT OR Apache-2.0. Their declared Rust minimums (1.85 for Clap and
1.66 for anstyle) are below the pinned 1.97.1 toolchain. This review uses package
metadata and the [maintained upstream API](https://docs.rs/clap/4.6.7/clap/).

The [current advisory review](#release-advisory-review) covers the complete lockfile.
Package metadata and tests do not replace an independent security audit.
The terminal adapter replaces rpassword/rtoolbox with **nix 0.31.3** (MIT,
Rust minimum 1.69), using only `term`, `process`, `signal` and `fs` with defaults
disabled. Its added build dependency is `cfg_aliases` 0.2.2 (MIT). `libc`, `bitflags`
and `cfg-if` retain their existing locked versions. Safe APIs provide terminal
settings, descriptor metadata and foreground-group checks. The project adds no
unsafe code. See the [nix terminal API](https://docs.rs/nix/0.31.3/nix/sys/termios/).

Existing Tokio 1.53.1 supplies nonblocking descriptor readiness and catchable
signal streams. Its signal handlers persist for the process, so they are installed
only for interactive bootstrap and account commands, through each operation. No signal
registration is added to help, parsing, protected-stdin operations or ordinary
server startup. See [descriptor readiness](https://docs.rs/tokio/1.53.1/tokio/io/unix/struct.AsyncFd.html)
and [signal lifetime](https://docs.rs/tokio/1.53.1/tokio/signal/unix/struct.Signal.html).
Terminal restoration and abort/device-loss boundaries are explicit in
[the CLI guide](cli.md). The phone-validator replacement removed the historical
unmaintained-package finding.

## Release advisory review

### December 2, 2026 Rust pinning macros

The Rust workspace locks `pin-project-lite` 0.2.19. Tokio, Hyper, Axum and
other dependencies use these macros when compiling asynchronous code. Upstream
yanked the previously locked 0.2.17. Version 0.2.19 rejects incompatible macro
options and invalid drop implementations that the earlier parser accepted.
These checks protect the lifetime guarantees callers rely on for pinned
values. The replacement has the same Rust 1.37 minimum and requires no new
dependencies. [Upstream release notes](https://github.com/taiki-e/pin-project-lite/releases/tag/v0.2.19)
and [qualification issue](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/50).

### December 1, 2026 console lint dependencies

ESLint now resolves `cross-spawn` 7.1.2 within its declared range. The three
existing overrides for ESLint, its configuration array and the TypeScript
parser now select `minimatch` 11.0.8. These dependencies run during console linting.
Both releases satisfy the workspace's 24-hour minimum release age. A frozen
offline install and console lint passed, and the strict pnpm audit reported zero
findings across 357 dependencies. The qualification issue links the four upstream
advisories and the hosted results. [Issue 49](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/49).

### November 24, 2026 URL dependency update

The Rust workspace now locks `url` 2.5.9, the first release that fixes the
reported stack overflow in origin calculation. It requires `form_urlencoded`
1.2.3. Only those two version and checksum pairs changed in the lockfile.
Both published crate archives matched their registry checksums. The strict
audit on November 24 checked 351 Rust and 357 JavaScript packages and reported
zero findings. Darkhorse uses origin calculation for issuer, HTTP and logout
destination checks. [RustSec advisory](https://rustsec.org/advisories/RUSTSEC-2026-0592.html)
and [qualification issue](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/48).

### November 19, 2026 Rust dependency transition

The released SQLx **0.9.1** family admits the patched SQLite binding. The lockfile
explicitly resolves **libsqlite3-sys 0.40.0**; the broader upstream range alone
would still permit affected versions. SQLite remains outside the enabled
PostgreSQL runtime and inside the complete lockfile audit. No unsupported patch,
source fork, advisory ignore or warning exception is used.

The object-storage adapter replaces `object_store` with official AWS HTTP signing
and the existing HTTP transport. This removes its mandatory `chrono` and
`humantime` dependencies, for which no patched versions exist. The application
port, object keys, storage fingerprint, image limits and immutable cache remain.
The adapter signs the exact path-style request using explicit credentials and a
precomputed payload digest, keeping image bytes out of optional SDK trace formatting;
it disables redirects, retries, proxy discovery and automatic
decompression. GET validates the declared size before bounded consumption and
checks the final length and digest before caching. PUT, DELETE and failed GET
responses are not collected. See [media behavior](profiles-and-media.md#storage-configuration).

SQLx changes active PostgreSQL connection, pool and prepared-statement behavior.
Configuration rejects nonempty inherited `PGHOSTADDR` so it cannot replace the
explicit database host. TLS still requires certificate and hostname validation;
its connector is now cached, so replacing certificate files requires a process
restart. Existing transaction, authority and migration checks remain applicable.
The dedicated regressions exercise prepared-plan invalidation outside a transaction
and explicit failure/rollback inside one, plus trusted TLS, rejected peers and
fresh-pool reconnection. No transaction replay is added to Darkhorse.

The [qualification record](measurements/dependency-qualification-2026-11-19.json)
records exact dependency inputs, published-crate provenance, strict audit results,
compatibility checks and the bounded performance comparison. It supersedes the
dated dependency findings below. Release readiness still depends on the other
open qualification gates; a passing advisory scan is not an independent audit.

### November 18, 2026 update (historical)

The console now resolves SvelteKit **3.1.1** and adapter-static **4.0.1**. These
compatible patches address [GHSA-mw6w-2fmv-pvw3](https://github.com/advisories/GHSA-mw6w-2fmv-pvw3)
and [GHSA-jf9x-2fg2-hx4w](https://github.com/advisories/GHSA-jf9x-2fg2-hx4w).
Their dependency and peer requirements are unchanged. The minimum release age,
toolchain, static deployment model, asset ceilings and audit policy remain intact.
The previously reported deepmerge advisory was withdrawn by upstream; the new
strict JavaScript scan passes without an override or advisory exception.

The Rust SMTP adapter now pins **lettre 0.11.24**, with its required
**email-encoding 0.4.3** dependency. The Lettre patch addresses
[RUSTSEC-2026-0560](https://rustsec.org/advisories/RUSTSEC-2026-0560.html)
through [RUSTSEC-2026-0565](https://rustsec.org/advisories/RUSTSEC-2026-0565.html).
Both published crates require Rust 1.85, below the pinned compiler version.
SMTP continues to require implicit TLS, hostname verification and bounded requests;
message construction keeps validated addresses and encoded string bodies. Those
application constraints do not exempt the dependency from the full-lockfile scan.
Unrelated Windows dependency resolutions are preserved.

That dated Rust scan failed for SQLx's optional **libsqlite3-sys 0.37.0**
and the newly published unmaintained-package findings for **chrono 0.4.45**
([RUSTSEC-2026-0543](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)) and
**humantime 2.4.0**
([RUSTSEC-2026-0542](https://rustsec.org/advisories/RUSTSEC-2026-0542.html)).
The latter dependencies enter through object_store 0.14.2 and have no patched
versions in the advisory database. They require a reviewed upstream dependency
transition, not an audit ignore. The
[dated record](measurements/dependency-qualification-2026-11-18.json) includes
exact inputs and scan results from that checkpoint.

Earlier dated findings below are historical checkpoints, not the current audit
result. Restore a complete source/lockfile/build artifact for rollback; returning
to the previous package versions reintroduces the recorded advisories.

### November 2026 findings

The initial **2026-11-10 UTC** [hosted scan](https://github.com/OneTesseractInMultiverse/darkhorse-identity/actions/runs/42908245816)
reported `libsqlite3-sys` 0.37.0
([RUSTSEC-2026-0459](https://rustsec.org/advisories/RUSTSEC-2026-0459.html)),
`deepmerge` 4.3.1
([GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4)), and
`minimatch` 10.2.6
([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)).
That report covered 353 Rust and 356 JavaScript packages. SQLx retains the optional
SQLite crate in the lockfile despite Darkhorse's PostgreSQL-only enabled Rust
graph. The JavaScript findings enter through the Svelte build plugin and lint
tooling. Those boundaries do not exempt packages from the full-lockfile gate.
Node's built-in SQLite used in test tooling is separately supplied by the pinned
Node binary; the Rust crate advisory is not a scan of that binary.

#### Scoped minimatch remediation

The qualified resolution is **minimatch 11.0.5**, which fixes
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), with
**@isaacs/nonrecursive-glob-match 1.1.0** as its only added dependency. The existing
`brace-expansion 5.0.12` is unchanged. The workspace overrides only these inspected
parent edges:

```yaml
"@eslint/config-array@0.23.5>minimatch": 11.0.5
"@typescript-eslint/typescript-estree@8.70.0>minimatch": 11.0.5
"eslint@10.10.0>minimatch": 11.0.5
```

Official registry metadata checked on **2026-11-10 UTC** still had ESLint 10.14.0,
config-array 0.23.5 and TypeScript-estree 8.72.2 declaring minimatch 10 ranges.
Updating those parents alone would not remediate the finding. Minimatch 11.0.5
was published Nov 5, as was its new matcher dependency; both meet the unchanged
one-day minimum release age. The newer Nov 10 minimatch 11.0.6 and 11.0.7 releases
were ineligible at qualification time. Both selected packages use BlueOak-1.0.0;
their distributed notices remain applicable. [Minimatch registry](https://registry.npmjs.org/minimatch),
[matcher registry](https://registry.npmjs.org/@isaacs%2Fnonrecursive-glob-match).

The [v11 API changes](https://raw.githubusercontent.com/isaacs/minimatch/v11.0.5/changelog.md)
remove RegExp/AST and internal matching APIs. The inspected parents use only the
retained named `minimatch` function, `Minimatch` constructor, `.pattern` and
complete/partial `.match()` methods. None reads the changed `.set` entries.
CommonJS and ESM loading work with pinned Node 24.19.0. A comparison of 42,930
matching results found only twelve documented partial-matching corrections for
the synthetic `.` path; all real child-path results were unchanged. ESLint's walk
visits child entries, while configuration ignores use complete matching. The
same 176 files and effective rule/parser configurations passed lint before and
after. A bounded amplification probe confirms the patched `RangeError` guard.
This is qualification of these callers, not a claim of universal v10/v11 equivalence.

Frozen installation, strict types, 268 frontend tests and static builds passed.
The before/after production JavaScript digest is identical: 47 files, **227,848
gzip bytes** under the unchanged **228,109-byte** ceiling. The API documentation
route remains **61,468 gzip bytes** under **81,920**. Rust authority, transactions,
static SvelteKit output and deployed JavaScript are unchanged; no application
latency or capacity improvement is claimed. The [qualification record](measurements/dependency-qualification-2026-11-11.json)
contains source/lock hashes, commands, matcher comparison inputs, bundle digests
and dated scan results.

Review each override when its exact parent version changes. Remove it when the
maintained parent declares a patched minimatch range and the resulting locked
graph, caller compatibility and full audit pass. Do not widen the override
silently or treat a new parent version as qualified by this evidence.

The completed **2026-11-11 UTC** strict scan used cargo-audit 0.22.2 and pnpm
11.19.0 against these locked inputs. It checked 353 Rust and 357 JavaScript
packages and found only the SQLite and deepmerge advisories below; minimatch
was absent from the findings. Both scanners exited 1, so qualification remains
blocked. The RustSec database revision was
`28d73fc95e5972af3403225a217def57dcaba3c4`. The final local source, PostgreSQL
and HTTPS browser checks passed; those results do not clear the advisory gate.

#### Rustix build-dependency correction

On **2026-11-13 UTC**, the lockfile updates rustix from **1.1.5 to 1.1.6** to
address [RUSTSEC-2026-0486](https://rustsec.org/advisories/RUSTSEC-2026-0486.html).
The published patch corrects extended-attribute calls that could mark unwritten
bytes initialized for a zero-length buffer. It is accepted by tempfile's existing
version requirement. The enabled dependency chain is tempfile → prost-build →
rlibphonenumber, used when building the bundled phone metadata. No workspace
manifest or feature changes, advisory exceptions, or unrelated Windows dependency
updates are included.

Locked offline resolution and the actual local HTTPS browser gate passed with
the patched version. The strict scan checked 353 Rust and 357 JavaScript packages;
rustix is absent from its findings. The two existing SQLite and deepmerge findings
remain, and both scanners still exit 1. Updating this build dependency does not
clear the release gate or establish application performance improvements. The
[dated qualification record](measurements/dependency-qualification-2026-11-13.json)
records exact audit inputs, tool versions and remaining findings.

#### Remaining upstream blockers

The **2026-11-10 UTC** package review found no published patched deepmerge:
the latest registry release is 4.3.1, and Svelte Vite plugin 7.3.1 still declares
`deepmerge ^4.3.1`. The locked plugin remains 7.3.0. npm's audit response names
`>=4.3.2` as a patched range, but 4.3.2 is not published; that range is not an
installable fix. The plugin merges build configuration with array-replacement
semantics, so replacing the merge library requires explicit compatibility evidence.
[Deepmerge registry](https://registry.npmjs.org/deepmerge),
[plugin registry](https://registry.npmjs.org/@sveltejs%2Fvite-plugin-svelte).

Patched `libsqlite3-sys` **0.39.0 and 0.39.1 are published**. The released
SQLx 0.9.0 family is the constraint: its SQLite driver requires
`>=0.30.1, <0.38.0`, excluding the advisory's patched `>=0.39.0` range. The facade
pins its driver/core/macro family to `=0.9.0`. A precise 0.39.1 resolver dry run
fails that bound. The host's enabled PostgreSQL feature graph has no active
SQLite path; the complete lockfile still includes it and remains in the audit.
[Published driver manifest](https://docs.rs/crate/sqlx-sqlite/0.9.0/source/Cargo.toml),
[official registry entry](https://github.com/rust-lang/crates.io-index/blob/master/sq/lx/sqlx-sqlite).

An official source fix exists in [SQLx PR #4502](https://github.com/transact-rs/sqlx/pull/4502),
merged Nov 8 at [`10462fa4`](https://github.com/transact-rs/sqlx/commit/10462fa4414c6c7f1ed1d39bb31678e3b726878c).
It admits 0.39.x, but is not in the published 0.9.0 metadata. A dry run patching
only the driver to that revision resolves 0.39.1 while adding a second
`sqlx-core` source identity; those core types are not interchangeable. A coherent
Git-source family update avoids that split but also changes pooling, TLS,
PostgreSQL execution and migrations relative to the published crates. It is an
available source-level alternative requiring separate review and boundary
qualification, not a qualified drop-in release. No Git override was installed.

[Issue #47](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/47)
remains open for these blockers, integration evidence and hosted requalification.
No ignore, severity exclusion, warning suppression or scan narrowing is introduced.
Earlier dated passing scans below remain historical evidence, not current
release clearance.

### Earlier findings

The first complete-lockfile scan on **2026-09-21** found `cookie 0.6.0` through
SvelteKit 2.70.3. The historical scoped workspace override `@sveltejs/kit>cookie: 0.7.2`
retained the parse/serialize API and fixed
[GHSA-pxg6-pf52-xh8x](https://github.com/advisories/GHSA-pxg6-pf52-xh8x).
Rust owns Darkhorse's production sessions/cookies. This JavaScript dependency
belongs to build/development tooling. It still receives security maintenance.
The SvelteKit 3 migration above removes this override in favor of its patched declared dependency.
The post-update pnpm 11.19.0 scan reported no JavaScript advisories. This is dated
evidence, not a permanent claim. [Upstream release](https://github.com/jshttp/cookie/releases/tag/v0.7.2).

The historical 2026-09-21 cargo-audit **0.22.2** scan reported one
unmaintained-package warning and no Rust vulnerability advisory:
[RUSTSEC-2023-0089](https://rustsec.org/advisories/RUSTSEC-2023-0089.html),
`atomic-polyfill 1.0.3`, pulled into the lockfile by
`phonenumber → postcard → heapless`. The `cargo tree --target all --invert
atomic-polyfill` graph exposes that chain. Inverse graphs for
`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, and
`aarch64-apple-darwin` contain no active dependency. Heapless selects it for
embedded targets. This limits the observed runtime exposure but does not turn a
full-lockfile warning into a passing release check. That scan remained blocked,
with no ignore or target filter. [Issue #28](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/28)
records the replacement below and revision-specific verification evidence.

Run `make audit-tools` explicitly to install the pinned auditor, and
`make audit-dependencies` for fresh evidence. The committed `.cargo/audit.toml`
keeps all informational warnings, rejects stale database use and sets no ignores.
The wrapper validates report shape/counts, captures scanner exit status and
projects only public dependency findings into the report. See
[release qualification](release-readiness.md) for report scope and remaining
image/license/provenance checks. [cargo-audit source](https://github.com/rustsec/rustsec/tree/cargo-audit/v0.22.2/cargo-audit).

Hosted checks pin `actions/checkout` 7.0.1, `actions/setup-node` 7.0.0 and
`actions/upload-artifact` 7.0.1 to verified upstream commit references. Updates
require reviewing upstream provenance and permissions. A tag comment is not a
substitute for the immutable reference.

### October 2026 transitive dependency update

The **2026-10-13 UTC** hosted scan blocked on six `devalue` advisories, one
`source-map-js` advisory, and the yanked `yoke-derive 0.8.3` release. The lockfiles
now select compatible patch releases within the existing dependency ranges:

| Package         | Previous | Replacement | Reason                                                                                                                                                                                                                                            |
| --------------- | -------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `devalue`       | 5.9.2    | 5.9.4       | Includes the serialization, parsing, and resource-amplification fixes in [5.9.3](https://github.com/sveltejs/devalue/releases/tag/v5.9.3), plus the tree-shaking annotations in [5.9.4](https://github.com/sveltejs/devalue/releases/tag/v5.9.4). |
| `source-map-js` | 1.2.1    | 1.2.2       | Fixes excessive work from indexed source-map offsets; see [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q).                                                                                                               |
| `yoke-derive`   | 0.8.3    | 0.8.4       | Replaces the yanked release after an upstream minimum-Rust-version regression; see [ICU4X #8506](https://github.com/unicode-org/icu4x/issues/8506).                                                                                               |

Svelte/SvelteKit bring in `devalue`; frontend build/test tooling brings in
`source-map-js`. The ICU dependency graph brings in the `yoke-derive` procedural
macro. The reviewed macro source change replaces a newer string constructor with
string repetition. Their licenses remain MIT, BSD-3-Clause, and Unicode-3.0,
respectively. No package, dependency override, audit exception, or direct dependency
was added.

The updated full-lockfile scan with cargo-audit 0.22.2 and pnpm 11.19.0 passed for
353 Rust and 362 JavaScript packages with zero findings. The RustSec database
revision was `6aed84668c23d7f535077a9fe918bf1fa0f6a5bc`. These results are dated
dependency evidence; production capacity and exploitability in Darkhorse require
their own evidence. [Issue #21](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/21)
records the implementation revision and validation results.

### Phone validator replacement

Reviewed on **2026-09-23 UTC**: the published `phonenumber` 0.3.10 and its
upstream development branch still activate postcard's default heapless dependency.
Postcard 1.1.3 has no published fix for that chain. Darkhorse now pins the maintained
registry release **rlibphonenumber 2.2.12**, published 2026-09-10 from upstream
[`483eae4`](https://github.com/vloldik/rlibphonenumber/tree/483eae4c391cd9508ed73466dfdea836a0f55144).
This replaces the validator in the adapter without a vendored fork or advisory
exception. The new library is younger and less widely adopted. This review and
passing tests do not establish an independent security audit.

Defaults are disabled. Explicit `builtin_metadata`, `global_static`, `regex`,
and `protox` features embed metadata, share the initialized validator and compile
the bundled protobuf definitions with Rust. Installation fetches locked packages.
Builds/tests need no system `protoc`, remote metadata, or runtime files. The
crate's Rust minimum is 1.88, below the pinned toolchain. Parse/validate/format
and build paths were reviewed. Core types, database phone columns and HTTP
error redaction remain project-owned. Inputs reach the parser only after the
domain's ASCII-digit and 15-digit bounds. The library's trace messages contain
phone data. Darkhorse installs no `log` logger or tracing bridge. Any future
logging integration must exclude those dependency messages before activation.

The metadata version moves from 9.0.33 to 9.0.39. A comparison using 4,403 unique
bounded numbers from the old bundled examples plus shortened, appended-zero,
zero-filled and changed-final-digit variants found 63 validation differences.
All 63 agreed with the independently maintained Python `phonenumbers` 9.0.39
reference. This is compatibility sampling, not exhaustive conformance. Committed
source-only regressions cover representative differences, canonical leading
zeros, shared and international service codes, absent fields, invalid prefixes,
extensions, incorrect calling-code splits and fixed HTTP failures. The dropdown
preserves all 207 previous calling codes and adds `800`, `808`, `870`, `878`,
`881`, `882`, `883`, and `888`. Historical contacts remain readable without
applying new numbering rules. New input is always validated before persistence.

The full lockfile removes `atomic-polyfill`, `heapless`, and `postcard`. Rust
package count increases from 327 to 351, largely from protobuf/Unicode build
tooling. The direct replacement and its macro crate are Apache-2.0. Added
packages declare MIT, Apache-2.0, MIT/Unlicense alternatives or Zlib, with optional
LLVM-exception alternatives on rustix/linux-raw-sys. Preserve applicable code
and bundled-data notices. The complete release license inventory and project
license decision remain separate work. No independent dependency audit or
performance improvement is claimed.

The **2026-09-23 UTC** full-lockfile check with cargo-audit 0.22.2 and pnpm
11.19.0 passed for 351 Rust and 336 JavaScript packages, with no vulnerability,
informational or yanked-package findings. The RustSec database revision was
`f7dc4b2860b29978f400fda0aab31cc4dbd21134`. Complete target graphs for `all`,
`x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, and
`aarch64-apple-darwin` contain no `atomic-polyfill`. The scanner still checks the
entire lockfile. Rerun the command for current evidence and consult #28 for the
exact committed revision and hosted result. All other release gates remain.

## OIDC language-tag parsing

`language-tags` **0.3.2** is pinned only in the infrastructure adapter. The lockfile
adds that package without new transitive dependencies. Its declared license is
MIT OR Apache-2.0; the packaged MIT notice is reproduced in
[third-party notices](third-party-notices.md).

The [upstream parser](https://docs.rs/language-tags/0.3.2/language_tags/struct.LanguageTag.html#method.parse)
checks language-tag syntax and exposes the primary language. Darkhorse bounds
input before parsing, validates every list entry and maps only `en` and `es`. It
does not require registry validation, so a syntactically acceptable language
unknown to the bundled registry can remain an unsupported presentation hint.
There is no registry download, locale package, runtime file or network lookup.
This dependency controls presentation only; it never participates in credential
verification or authority decisions.
