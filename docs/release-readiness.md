# Release qualification

Darkhorse has no qualified production release. [Issue #21](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/21)
tracks the integrated release criteria. A working console, test count, benchmark,
or container build is evidence for its measured scope only.

## Reproducible source checks

Install the pinned toolchains and locked dependencies as described in
[development](development.md), then run:

```sh
make ci
make test-release-tools
make source-package-check
make audit-tools
make audit-dependencies
```

`make ci` runs service-free format, lint, type, architecture and unit checks, plus
Rust release and static frontend builds. `test-release-tools` separately exercises
real Git archives and subprocess failures in a disposable directory. Neither
requires identity credentials, services, a browser, or local planning files.

`source-package-check` examines the committed `HEAD` tree and its actual Git tar
export. It rejects private/generated directories, credential-shaped file names,
links/submodules, unsafe paths, missing required source, and inventory changes
caused by export rules. `SOURCE_REF=<commit-or-tree>` checks another explicit Git
object, including `SOURCE_REF=$(git write-tree)` for a reviewed staged tree before
commit. The output records the object ID and archive digest. Uncommitted files
are not part of that evidence. This is an inventory check, not content secret
scanning, a build from the exported archive, or license approval. Source containing
embedded credentials still requires review and dedicated release scanning.

`audit-tools` explicitly installs cargo-audit 0.22.2. `audit-dependencies` uses that
version and pnpm 11.19.0, contacts the official RustSec Git repository and npm
registry, and checks the complete lockfiles including development dependencies
and platform-specific packages. Vulnerabilities and informational/yanked warnings
block the command. No target filter, ignore list, severity exclusion, automatic
fix, or registry-error bypass is configured. Failed tools, unexpected report
formats, inconsistent counts, and incomplete scans cannot produce a passing
result. Advisory data changes over time: rerun immediately before release.

The private `.local/security/report.json` records the revision, tracked-change
flag, input hashes, auditor versions, timestamps, RustSec database revision, and
findings. A modified working tree is not qualification of the recorded commit.
Network/tool failures may produce only an explicit incomplete/error record.
Inspect the findings and create focused remediation issues. Do not add ignores
merely to make the gate pass. See the dated [dependency review](dependencies.md#release-advisory-review).
These scanners do not review licenses, container OS packages, source secrets,
compiler provenance, deployment configuration, or independent protocol security.

The phone-validator replacement in [#28](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/28)
removed the obsolete `atomic-polyfill` chain. The **2026-09-23 UTC** full-lockfile
scan passed for 351 Rust and 336 JavaScript packages with no suppressed findings.
See the [dependency decision](dependencies.md#phone-validator-replacement) and
the issue's exact revision/hosted evidence. This clears that dated advisory
finding. It does not qualify the open release gates below.

The [November dependency qualification record](measurements/dependency-qualification-2026-11-11.json)
ties the scoped minimatch 11.0.5 remediation to exact source/lock hashes and the
unchanged bundle comparison. Its frontend qualification passed frozen installation,
types, lint of the same 176 files, 268 tests and static output. The complete
production JavaScript remains 227,848 gzip bytes against the 228,109-byte limit;
the API documentation route remains 61,468 against 81,920. These measurements do
not establish application latency, coverage completeness or release readiness.

The completed **2026-11-11 UTC** strict local audit checked 353 Rust and 357
JavaScript packages with the pinned auditors. Its remaining findings are
`deepmerge 4.3.1` and `libsqlite3-sys 0.37.0`; both scanners exited 1. Local
`make ci`, the complete PostgreSQL suite and `make test-browser-focused` passed
for the integrated changes. These functional results do not clear the audit.
Deepmerge has no published fix at the dated review. The patched SQLite binding
is published, but SQLx 0.9.0 excludes it. SQLx's official unpublished source admits
the fix; adopting a coherent source family needs separate migration, TLS, pooling
and PostgreSQL qualification. See the [dependency review](dependencies.md#remaining-upstream-blockers)
for the release/source distinction and the minimatch override removal conditions.
Keep [#47](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/47)
open until the strict audit and applicable integration/hosted criteria pass.

The **2026-11-13 UTC** refresh removes the newly reported rustix advisory through
a compatible lockfile update to 1.1.6. The subsequent strict scan still reports
only the two blockers above. The actual Rust discovery/JWKS browser scenario also
passed locally, including unknown-key refresh at the retrieval boundary and
targeted logout after supported signing-key activation. These results do not
establish independent-client conformance or make the dependency gate pass.

The **2026-11-18** checkpoint superseded those earlier dependency findings. SvelteKit
3.1.1, adapter-static 4.0.1 and lettre 0.11.24 address the new framework and SMTP
advisories; upstream withdrew the deepmerge advisory. The strict JavaScript scan
passed. Rust was still blocked by libsqlite3-sys and the newly reported unmaintained
chrono/humantime dependencies of object_store. No audit exceptions were added.
See the [November 18 evidence](measurements/dependency-qualification-2026-11-18.json)
for exact inputs and remaining findings. Functional checks do not clear this gate.

The **2026-11-19** transition resolves the remaining Rust findings: released
SQLx 0.9.1 admits the explicitly locked libsqlite3-sys 0.40.0, and the media
adapter replaces object_store with official AWS signing and the existing HTTP
client. Chrono and humantime are absent from the resolved graph. The strict local
scan passes for all 351 Rust and 357 JavaScript dependencies, including optional
and platform-specific lock entries, without ignores or warning suppression.
The [new qualification record](measurements/dependency-qualification-2026-11-19.json)
contains provenance, compatibility checks and the bounded performance comparison.
[Issue #47](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/47)
records hosted verification of the committed change. This clears no unrelated
coverage, protocol-conformance, deployment or production-capacity gate.

## Hosted checks

The **2026-11-10 UTC** [hosted run](https://github.com/OneTesseractInMultiverse/darkhorse-identity/actions/runs/42915211680)
passed source, PostgreSQL, Redis/native and HTTPS
browser/delivery verification, but dependency qualification failed on new
transitive findings. [Issue #47](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/47)
records remediation. That run predates the scoped minimatch change and does not
qualify it. The local dependency evidence is separate from hosted verification
of the final changes. The strict dependency gate remains blocked; functional
passes do not clear it. See the [current advisory findings](dependencies.md#november-2026-findings).

[CI](../.github/workflows/ci.yaml) runs on pushes to `main`, pull requests targeting
`main`, and manual dispatch. **Source verification** runs the source checks above
plus POSIX CLI and account-launcher process tests. It runs the real restricted-role
PostgreSQL suite through `make test-db-authority`. That job uses Python 3 and Docker
on the hosted runner. Advisory scanning runs separately. **Dependency qualification** runs the
strict live advisory gate independently and retains its summary for 14 days.
A known advisory warning remains a failed qualification check until resolved.
Another passing job does not clear it.

**PostgreSQL boundary verification** and **Redis and native security verification**
run the complete `make test-postgres` and `make test-redis` suites in separate
bounded jobs. Their [execution and evidence contract](hosted-boundary-tests.md)
covers exact-owner cleanup, test counts, intentional worker handling and redacted
reports. They preserve the service-free isolated test contract.

`make workflow-policy-check` examines the committed workflow source and rejects
privileged pull-request triggers, repository write permissions, secret references,
persisted checkout credentials, mutable action tags, unbounded job or suite time,
dependency caches, and artifact paths outside the two redacted report files.
Source-defined tooling tests exercise those rejection cases. This guards the
workflow's declared policy; it does not replace a failing-check exercise in a
disposable pull request or verify repository-level fork and branch-protection
settings.

The workflow uses read-only repository permission, immutable official action
commit references, no persisted checkout credentials, no dependency caches,
and no repository secrets. Untrusted pull requests never use `pull_request_target`.
The workflow does not publish packages, container images or releases. Artifact
uploads contain only dependency and boundary summaries, not local configuration,
credentials or service logs. [GitHub's workflow security guidance](https://docs.github.com/en/actions/reference/security/secure-use).

Branch protection, fork-policy behavior and an independent approval process must
be verified separately. Adding a workflow does not configure those settings.
Select required checks only after observing their actual behavior and resolving
their blockers. CI includes the complete PostgreSQL and Redis/native suites. Browser and deployment
suites still require separate evidence. Coverage qualification and independent review
remain separate. Their evidence is still required at the
affected boundary and before a production release.

## Decisions before release

The [implementation inventory](implementation-status.md) describes the code
reviewed on December 28, 2026. The following contracts distinguish requirements
from development defaults. A passing local exercise establishes only the tested
behavior. Each outstanding choice belongs to an issue that can record its
decision and acceptance evidence.

### Required behavior

- One deployment serves one organization. Confidential clients use the
  [authorization code flow](provider.md) with exact registered redirects, S256
  PKCE and `client_secret_basic` over TLS. Access and refresh tokens stay opaque.
  [ID tokens](provider.md) and [Logout Tokens](backchannel-logout.md) are signed
  protocol messages. An application authenticates a person with the former
  and processes a session termination with the latter. Neither grants API access.
- New checks after a committed access reduction must see the reduction. A cache
  may accelerate policy computation only within this [freshness contract](architecture.md#consistency-assumptions).
  The [worked examples](architecture.md#worked-authorization-examples) specify
  outcomes for shared roles, permission changes, reactivation and refresh replay.
- If failover cannot preserve an acknowledged revocation, keep service offline.
  Fence the old primary and establish an authoritative history before accepting
  requests. Restoring a backup requires independent administrator authority,
  forced reauthentication and replacement of credentials before reopening.
  A successful [quarantine comparison](architecture.md#managed-compose-recovery)
  is insufficient for cutover.

### Development defaults and remaining decisions

| Area                           | Current behavior                                                                                                                                                        | Decision or evidence required                                                                                                                                                       | Owner                                                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Enrollment and elevated access | One-time bootstrap, administrator invitations, password sign-in and fresh operator proof                                                                                | Select production step-up and emergency recovery. Require proof for the intended operation and test loss of the final administrator's credential.                                   | [#5][signin], [#13][lifecycle], [#22][passkeys], [#23][operator]                                   |
| Identity and delegation        | Owners are contacts. Only explicit assignments grant access. Personal keys may be narrower and the deployment can prohibit new nonexpiring keys.                        | Decide whether the first release needs independent workload identities. Define delegated administration separately from ownership.                                                  | [#16][catalog], [#17][keys], [#25][accounts], [#26][commands]                                      |
| Provider                       | Session-bound refresh is opt-in. A lost refresh response requires a new authorization flow. Only registered participating applications receive session-specific logout. | Qualify exact redirect handling, key overlap, replay, negative cases and logout with independent clients. Evaluate expiry and recovery triggers before expanding discovery.         | [#6][registration], [#7][discovery], [#8][exchange], [#9][checks], [#12][rotation], [#14][logout]  |
| Profile data                   | Required first and last names, optional contact details, a 2,000-character bio limit and private S3-compatible media. UserInfo exposes only approved claims.            | Select supported storage deployments and qualify erasure and restoration before expanding disclosure.                                                                               | [#18][media]                                                                                       |
| Recovery and operations        | A primary database supplies authority. Redis limiter uncertainty denies attempts. Managed Compose restores are quarantined.                                             | Define recovery time and data loss objectives, test old-primary fencing and limiter recovery, and decide audit retention and queue disposition.                                     | [#3][database], [#4][limiter], [#19][compose], [#20][cluster], [#27][runbooks], [#33][retention]   |
| Capacity                       | Work and pools have per-process limits. Computation caching defaults to off.                                                                                            | Agree on arrival rates, concurrency, latency percentiles, error budgets and fleet connection limits. Compare cached and uncached runs under the same revocation and overload tests. | [#11][cache], [#32][contention]                                                                    |
| Release governance             | Repository checks run on the source. Translation automation covers English and Spanish.                                                                                 | Choose a project license and supported platforms. Verify fork isolation, contributor enforcement, third-party notices and independent accessibility and language reviews.           | [#1][contracts], [#2][foundation], [#15][console], [#21][release], [#34][hosted], [#42][languages] |

## Open release gates

| Gate                                                | Required evidence / remaining work                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release contracts and licensing                     | Resolve [#1](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/1): project license, supported versions/platforms, deployment and administrator assurance contracts. Review all bundled third-party licenses/notices. Public source visibility does not grant an open-source license.                                                                                     |
| Authored-code coverage and contribution enforcement | Complete [#2](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/2). Existing 100% gates remain unchanged and are not satisfied by all unit/integration reports. Include tooling/entrypoints and explain instrumentation/branch limits. Keep observed numbers tied to their revision and suite.                                                                           |
| Protocol and security assurance                     | Run selected OIDC/OAuth conformance and negative interoperability suites against supported deployments. Obtain independent threat-model/security review, and address findings. Application tests do not constitute certification.                                                                                                                                                            |
| Operator and recovery authority                     | Complete applicable [#23–#27](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23) CLI/authority, secret-handling, audit, concurrency, emergency access and recovery criteria. Container access alone must not be treated as qualified authorization.                                                                                                                   |
| Deployment operation and performance                | Complete remaining [Compose #19](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/19) and [Kubernetes #20](https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/20) topology, overload, post-commit revocation, failover, limiter recovery, restore and upgrade evidence. Local fixtures do not establish production capacity or CNI failure behavior. |
| Supply chain and support                            | Resolve dependency findings. Scan final images and source contents, inventory third-party licenses, establish signed/reproducible release artifacts and provenance, publish install/upgrade/recovery/support guidance, and verify the private reporting channel in [SECURITY.md](../SECURITY.md).                                                                                            |

For each release candidate, retain the exact source revision and artifact/image
digests. Command and tool versions. UTC date. Topology, architecture and resource
limits. Sanitized results. Failures/skips. And links to open findings. Record
workload/arrival assumptions for performance and restore points/key handling for
recovery. Review artifact contents before publication. Revalidate affected evidence
after changes. Do not publish a production claim with an unresolved gate.

[contracts]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/1
[foundation]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/2
[database]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/3
[limiter]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/4
[signin]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/5
[registration]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/6
[discovery]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/7
[exchange]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/8
[checks]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/9
[cache]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/11
[rotation]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/12
[lifecycle]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/13
[logout]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/14
[console]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/15
[catalog]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/16
[keys]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/17
[media]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/18
[compose]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/19
[cluster]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/20
[release]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/21
[passkeys]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/22
[operator]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/23
[accounts]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/25
[commands]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/26
[runbooks]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/27
[contention]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/32
[retention]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/33
[hosted]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/34
[languages]: https://github.com/OneTesseractInMultiverse/darkhorse-identity/issues/42
