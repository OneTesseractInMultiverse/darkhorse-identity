.DEFAULT_GOAL := help
SHELL := /bin/bash
.DELETE_ON_ERROR:

PNPM ?= pnpm
NODE ?= node
CADDY ?= caddy
TEST_FILTER ?=
MUTATION_JOBS ?= 2
IMAGE ?= darkhorse:local
SOURCE_REF ?= HEAD
PYTHON ?= python3
DARKHORSE_BUILD_VERSION ?= $(shell git rev-parse --verify HEAD 2>/dev/null || printf 'darkhorse-source')
WEB := $(PNPM) --filter @darkhorse/console

.PHONY: help doctor deps-install deps-check fmt fmt-check lint typecheck architecture-check workflow-policy-check check ci test test-unit test-unit-rust test-unit-web test-tooling test-example test-component test-unit-watch build build-api build-web dev-setup dev dev-api dev-web proxy-up https-setup https-check https-trust https-untrust clean
.PHONY: coverage-unit coverage-rust coverage-web coverage-postgres
.PHONY: test-authorization test-property test-mutation
.PHONY: db-setup db-up db-down db-migrate bootstrap test-postgres docker-build docker-smoke
.PHONY: redis-setup redis-up redis-down redis-status test-redis test-redis-introspection docker-redis-smoke
.PHONY: redis-acl-update limiter-fence limiter-activate limiter-status
.PHONY: test-limiting test-mutation-limiting test-mutation-recovery coverage-core coverage-integration
.PHONY: test-development-process migration-inventory-check
.PHONY: login-setup dev-login browser-install test-browser test-browser-focused
.PHONY: test-registration test-refresh test-sessions test-catalog test-personal-keys
.PHONY: api-inventory-generate api-inventory-check api-classification-generate api-classification-check api-spec-check api-reference-bundle api-docs-budget-check

test-personal-keys: ## Test: isolated personal-key policy, transport, and console behavior
	cargo test --workspace --lib --locked --offline personal_keys
	$(WEB) test:unit personal-keys KeysPanel KeyEditor

test-sessions: ## Test: isolated self-service session policy, transport and UI contracts
	cargo test --workspace --lib --locked --offline sessions
	$(WEB) test:unit sessions
	$(WEB) test:unit SessionsPanel

test-refresh: ## Test: isolated refresh policy, credential material and HTTP contracts
	cargo test --workspace --lib --locked --offline refresh

test-catalog: ## Test: isolated catalog policy, service, transport and console contracts
	cargo test --workspace --lib --locked --offline admin_catalog
	$(WEB) test:unit catalog CatalogPanel

test-registration: ## Test: isolated application/client registration policies and transport
	cargo test --workspace --lib --locked --offline registration

browser-install: ## Test: install the pinned Chromium browser for integration tests
	$(PNPM) exec playwright install chromium

test-browser: build-web ## Test: disposable PostgreSQL/Redis and verified HTTPS login, SSO and token checks
	DARKHORSE_TEST_BROWSER=true $(NODE) scripts/redis-test.mjs

test-browser-focused: build-web ## Test: browser flows only; skip separate Redis integration suites
	DARKHORSE_TEST_BROWSER=true DARKHORSE_TEST_SKIP_REDIS_INTEGRATION=true $(NODE) scripts/redis-test.mjs

help: ## Help: list implemented targets; no setup required
	@awk 'BEGIN { FS = ":.*## " } /^[a-zA-Z_-]+:.*## / { printf "  %-23s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf '\nVariables: PNPM=pnpm NODE=node CADDY=caddy IMAGE=darkhorse:local DARKHORSE_BUILD_VERSION=<immutable-build-id> TEST_FILTER=<test-name> MUTATION_JOBS=2\n'
	@printf 'Compose: STACK=local STACK_ORIGIN=https://darkhorse.localhost:9443; see docs/compose.md\n'
	@printf 'Examples: make deps-install; make check; make https-setup; make dev\n'
	@printf 'Tests need Rust + Node + pnpm. HTTPS development also needs Caddy 2.11.4.\n'

doctor: ## Setup: read-only toolchain and optional development diagnostics
	@rustc --version
	@cargo --version
	@$(NODE) --version
	@$(PNPM) --version
	@"$(CADDY)" version || printf 'Optional: install Caddy 2.11.4 for HTTPS development.\n'
	@docker --version 2>/dev/null || printf 'Optional: Docker is needed for PostgreSQL integration and image commands.\n'

deps-install: ## Setup: fetch locked dependencies (network required)
	cargo fetch --locked
	$(PNPM) install --frozen-lockfile

deps-check: ## Check: verify lockfiles using installed dependencies
	cargo metadata --locked --offline --no-deps --format-version 1 > /dev/null
	$(PNPM) install --frozen-lockfile --offline --ignore-scripts

fmt: ## Style: format Rust, frontend, scripts, and public documentation
	cargo fmt --all
	$(WEB) exec prettier --write . ../../scripts ../../docs ../../examples ../../deploy/*.yaml ../../deploy/kubernetes/*.json ../../.github ../../README.md ../../CONTRIBUTING.md ../../SECURITY.md ../../package.json ../../pnpm-workspace.yaml

fmt-check: ## Style: verify formatting without edits
	cargo fmt --all -- --check
	$(WEB) exec prettier --check . ../../scripts ../../docs ../../examples ../../deploy/*.yaml ../../deploy/kubernetes/*.json ../../.github ../../README.md ../../CONTRIBUTING.md ../../SECURITY.md ../../package.json ../../pnpm-workspace.yaml

lint: ## Check: Rust Clippy and frontend ESLint
	cargo clippy --workspace --all-targets --all-features --locked --offline -- -D warnings
	$(WEB) lint

typecheck: ## Check: strict TypeScript and Svelte diagnostics
	$(WEB) check

architecture-check: ## Check: inward crate dependencies and static frontend boundaries
	$(NODE) scripts/architecture-check.mjs

workflow-policy-check: ## Check: hosted CI permissions, credentials, timeouts, actions and artifacts
	$(NODE) scripts/ci-workflow-policy-check.mjs

migration-inventory-check: ## Check: compare the published schema inventory with embedded SQL migrations
	$(NODE) scripts/migration-inventory-check.mjs

test-development-process: ## Test: occupied ports and owned process cleanup preserve unrelated listeners
	$(NODE) scripts/development-process-safety-test.mjs

check: fmt-check lint typecheck architecture-check workflow-policy-check migration-inventory-check i18n-check api-inventory-check api-classification-check api-spec-check test-development-process test-unit ## Check: complete fast verification; no services or certificate setup

ci: check build ## Check: fast verification plus release/static builds

test: test-unit ## Test: alias for isolated unit suites

test-unit: test-unit-rust test-unit-web test-tooling test-example ## Test: all isolated tests; no services, settings, or browser install

test-unit-rust: ## Test: Rust in-memory unit modules; optional TEST_FILTER
	cargo test --workspace --lib --locked --offline $(TEST_FILTER)

test-authorization: ## Test: pure authorization contracts and exhaustive set properties
	cargo test -p darkhorse-domain --lib --locked --offline authorization::

test-property: ## Test: deterministic exhaustive authorization properties
	cargo test -p darkhorse-domain --lib --locked --offline authorization::properties::

test-limiting: ## Test: pure attempt budgets and fail-closed admission contracts
	cargo test -p darkhorse-domain -p darkhorse-application --lib --locked --offline limiting::
	cargo test -p darkhorse-domain --lib --locked --offline limiter_recovery::

test-mutation-recovery: ## Test: durable fencing/time mutations; requires cargo-mutants 27.1.0
	cargo mutants --no-config -p darkhorse-domain --file 'crates/domain/src/limiter_recovery.rs' --cargo-arg=--locked --cargo-arg=--offline --cargo-test-arg=--lib --jobs $(MUTATION_JOBS) --timeout 30 --output target/mutation-recovery

test-mutation-limiting: ## Test: attempt-budget mutations; requires cargo-mutants 27.1.0
	cargo mutants --no-config -p darkhorse-domain --file 'crates/domain/src/limiting.rs' --cargo-arg=--locked --cargo-arg=--offline --cargo-test-arg=--lib --jobs $(MUTATION_JOBS) --timeout 30 --output target/mutation-limiting

test-mutation: ## Test: authorization mutations; requires cargo-mutants 27.1.0
	cargo mutants --no-config -p darkhorse-domain --file 'crates/domain/src/authorization/*.rs' --cargo-arg=--locked --cargo-arg=--offline --cargo-test-arg=--lib --jobs $(MUTATION_JOBS) --timeout 30 --output target/mutation

test-unit-web: ## Test: frontend computations and component interactions in memory
	$(WEB) test:unit $(TEST_FILTER)

test-tooling: ## Test: architecture and process-supervision contracts with fakes
	$(NODE) --test scripts/tests/unit/*.test.mjs

test-example: ## Test: confidential OIDC client example in memory
	$(PNPM) --filter @darkhorse/confidential-client-example test:unit

api-inventory-generate: ## API reference: regenerate the source-derived Axum route inventory
	mkdir -p docs/api
	@set -eu; tmp=$$(mktemp docs/api/.route-registration-v1.json.XXXXXX); trap 'rm -f "$$tmp"' EXIT; cargo run --locked --offline -p darkhorse-reference > "$$tmp"; mv "$$tmp" docs/api/route-registration-v1.json

api-inventory-check: ## API reference: fail if Rust route registrations drift from the reviewed inventory
	@set -o pipefail; cargo run --locked --offline -p darkhorse-reference | cmp -s - docs/api/route-registration-v1.json || { printf 'API route inventory is stale; run make api-inventory-generate and review the diff.\n' >&2; exit 1; }

api-classification-generate: ## API reference: regenerate reviewed caller-surface classifications
	mkdir -p docs/api
	@set -eu; tmp=$$(mktemp docs/api/.route-classification-v1.json.XXXXXX); trap 'rm -f "$$tmp"' EXIT; cargo run --locked --offline -p darkhorse-reference -- --classified > "$$tmp"; mv "$$tmp" docs/api/route-classification-v1.json

api-classification-check: ## API reference: fail when a source route is unclassified or classification is stale
	@set -o pipefail; cargo run --locked --offline -p darkhorse-reference -- --classified | cmp -s - docs/api/route-classification-v1.json || { printf 'API route classification is stale; run make api-classification-generate and review the diff.\n' >&2; exit 1; }

api-spec-check: ## API reference: validate version, route parity, and local OpenAPI references
	$(NODE) scripts/api-spec-check.mjs
	$(NODE) scripts/api-reference-bundle.mjs check

api-docs-budget-check: ## Performance: enforce the built API documentation route asset budget
	$(NODE) scripts/api-docs-budget-check.mjs

api-reference-bundle: ## API reference: validate and bundle public specifications with the static console
	$(NODE) scripts/api-reference-bundle.mjs generate

.PHONY: test-ci-boundary test-ci-boundary-tools cleanup-ci-boundary

test-ci-boundary: ## CI: run a full boundary suite with bounded evidence (BOUNDARY_SUITE=postgres, redis or browser)
	$(NODE) scripts/ci-boundary.mjs "$(BOUNDARY_SUITE)"

cleanup-ci-boundary: ## CI: verify cleanup for the exact recorded boundary owner
	$(NODE) scripts/ci-boundary.mjs cleanup "$(BOUNDARY_SUITE)"

test-ci-boundary-tools: ## Test: real process failures, interruption and owned Docker cleanup
	$(NODE) scripts/ci-boundary-test.mjs

.PHONY: audit-tools audit-dependencies source-package-check test-release-tools
audit-tools: ## Security: explicitly install pinned cargo-audit (network required)
	cargo install cargo-audit --version 0.22.2 --locked

audit-dependencies: ## Security: strict Rust/JavaScript advisory checks and dated evidence (network required)
	$(NODE) scripts/security-audit.mjs

source-package-check: ## Release: inspect SOURCE_REF Git tree/archive for excluded state and missing source
	$(NODE) scripts/source-package.mjs "$(SOURCE_REF)"

test-release-tools: ## Test: real Git exports and subprocess failures in a disposable fixture
	$(NODE) scripts/release-tools-test.mjs

.PHONY: cli-help cli-version test-cli
cli-help: ## Operator: discover the local command groups without loading settings
	cargo run --locked --offline -p darkhorse-server -- operator --help

cli-version: ## Operator: print the binary version without loading settings
	cargo run --locked --offline -p darkhorse-server -- --version

test-cli: ## Test: real CLI processes and POSIX terminal/pipe boundaries; requires Python 3
	cargo build --locked --offline -p darkhorse-server
	$(NODE) scripts/cli-test.mjs
	$(PYTHON) scripts/cli-terminal-test.py

test-component: test-unit-web ## Test: self-contained UI component suite

test-unit-watch: ## Test: watch frontend unit/component tests; optional TEST_FILTER
	$(WEB) test:watch $(TEST_FILTER)

coverage-unit: coverage-rust coverage-web ## Coverage: report Rust library and frontend unit scopes separately

coverage-rust: ## Coverage: Rust libraries; requires cargo-llvm-cov 0.9.1 + llvm-tools-preview
	cargo llvm-cov --workspace --lib --locked --offline --summary-only --fail-under-lines 100

coverage-web: ## Coverage: frontend computations/components; see documented denominator
	$(WEB) coverage

coverage-postgres: ## Coverage: combine Rust unit, real PostgreSQL and CLI execution; requires Docker
	NODE="$(NODE)" bash scripts/coverage-postgres.sh

coverage-core: ## Coverage: framework-free domain/application only; not overall coverage
	cargo llvm-cov -p darkhorse-domain -p darkhorse-application --lib --locked --offline --summary-only --fail-under-lines 100

coverage-integration: ## Coverage: Rust unit + PostgreSQL + Redis + operator CLI; requires Docker
	NODE="$(NODE)" bash scripts/coverage-integration.sh

build: build-api build-web ## Build: Rust release binary and static console

build-api: ## Build: release Rust server (no network after dependency installation)
	cargo build --release --locked --offline -p darkhorse-server

build-web: i18n-check api-reference-bundle ## Build: static SvelteKit console, with no runtime Node server
	$(WEB) build
	$(NODE) scripts/api-docs-budget-check.mjs
	$(NODE) scripts/javascript-bundle-check.mjs

db-setup: ## Database: generate owner-only local credentials; preserve existing files
	$(NODE) scripts/database.mjs setup

db-up: ## Database: start project-local PostgreSQL with loopback-only access
	$(NODE) scripts/database.mjs up

db-down: ## Database: stop this workspace's database; preserve its volume and credentials
	$(NODE) scripts/database.mjs down

db-migrate: ## Database: explicitly apply embedded migrations to the local database
	$(NODE) scripts/database.mjs run migrate

bootstrap: ## Database: interactively create the one-time local administrator
	$(NODE) scripts/database.mjs run bootstrap

test-postgres: ## Test: PostgreSQL, operator CLI and HTTPS logout receivers; requires Docker, Node and OpenSSL
	$(NODE) scripts/postgres-test.mjs

.PHONY: test-db-authority test-operator-accounts

test-operator-accounts: test-postgres test-redis test-cli ## Test: authenticated account CLI, concurrent revocation, audit and shared login budgets

test-db-authority: ## Test: real restricted database roles, reviewed grants and audit boundaries
	$(NODE) scripts/postgres-test.mjs --authority-only

docker-build: ## Build: pinned multi-stage Rust/static image; requires network on first build
	docker build --build-arg DARKHORSE_BUILD_VERSION="$(DARKHORSE_BUILD_VERSION)" --tag "$(IMAGE)" .

docker-smoke: ## Test: built image, temporary database, bootstrap and HTTP/static behavior
	$(NODE) scripts/postgres-test.mjs --image "$(IMAGE)"

docker-redis-smoke: ## Test: packaged Redis diagnostics against isolated disposable services
	$(NODE) scripts/redis-test.mjs --image "$(IMAGE)"

redis-setup: ## Redis: generate separate local role credentials and protected ACL files
	$(NODE) scripts/redis.mjs setup

redis-up: ## Redis: start isolated cache and limiter services on loopback ports
	$(NODE) scripts/redis.mjs up

redis-down: ## Redis: stop owned services; preserve limiter data and credentials
	$(NODE) scripts/redis.mjs down

redis-status: ## Redis: inspect each connection and memory policy; not an enforcement probe
	$(NODE) scripts/redis.mjs status

redis-acl-update: ## Redis: update local ACL policy while retaining all existing credentials
	$(NODE) scripts/redis.mjs acl-update

limiter-fence: ## Limiter: durably stop admission and begin the mandatory recovery wait
	$(NODE) scripts/redis.mjs limiter-fence

limiter-activate: ## Limiter: initialize a waited generation using protected operator credentials
	$(NODE) scripts/redis.mjs limiter-activate

limiter-status: ## Limiter: inspect durable generation, recovery wait and counter state
	$(NODE) scripts/redis.mjs limiter-status

test-redis: ## Test: disposable Redis processes and Rust infrastructure diagnostics
	$(NODE) scripts/redis-test.mjs

test-redis-introspection: ## Test: PostgreSQL introspection remains correct through Redis cache outage and recovery
	$(NODE) scripts/redis-test.mjs --introspection

dev-setup: https-setup ## Develop: prepare local CA without changing host trust

login-setup: ## Develop: generate a private local login limiter key; preserve an existing key
	$(NODE) scripts/login.mjs setup

dev-login: api-reference-bundle ## Develop: full HTTPS password portal using prepared local database/Redis/key
	CADDY="$(CADDY)" $(NODE) scripts/login.mjs dev

dev: api-reference-bundle ## Develop: Rust reload, frontend HMR, and HTTPS proxy; Ctrl-C stops owned processes
	CADDY="$(CADDY)" $(NODE) scripts/dev.mjs all

dev-api: ## Develop: Rust with reload on source changes; loopback port 3001
	$(NODE) scripts/dev.mjs api

dev-web: api-reference-bundle ## Develop: frontend asset/HMR server; loopback port 5173
	$(WEB) dev

proxy-up: ## HTTPS: foreground Caddy proxy; Ctrl-C stops it
	CADDY="$(CADDY)" $(NODE) scripts/dev.mjs proxy

https-setup: ## HTTPS: validate proxy and prepare project CA; does not install trust
	CADDY="$(CADDY)" $(NODE) scripts/dev.mjs setup

https-check: ## HTTPS: verify project CA, localhost hostname, and Rust health route
	$(NODE) scripts/dev.mjs check

https-trust: ## HTTPS: explicitly trust this project's CA in the macOS user keychain
	bash scripts/trust.sh trust

https-untrust: ## HTTPS: explicitly remove this project's CA trust from macOS
	bash scripts/trust.sh untrust

clean: ## Clean: delete only reproducible outputs; preserve dependencies and local CA
	cargo clean
	rm -rf apps/console/.svelte-kit apps/console/build apps/console/coverage coverage

.PHONY: provider-setup dev-provider signing-status signing-generate signing-import signing-activate signing-retire test-provider

provider-setup: ## Provider: generate owner-only local wrapping key; preserve existing key
	$(NODE) scripts/provider.mjs setup

dev-provider: ## Provider: HTTPS login and pending authorization using prepared local services
	CADDY="$(CADDY)" $(NODE) scripts/provider.mjs dev

signing-status: ## Provider: inspect public signing-key metadata and current revision
	$(NODE) scripts/provider.mjs run signing-status

signing-generate: ## Provider: generate and stage RSA-3072 key; requires REVISION
	$(NODE) scripts/provider.mjs run signing-generate "$(REVISION)"

signing-import: ## Provider: stage PKCS#8 DER from stdin; requires REVISION
	$(NODE) scripts/provider.mjs run signing-import --stdin "$(REVISION)"

signing-activate: ## Provider: activate a prepublished key; requires KID and REVISION
	$(NODE) scripts/provider.mjs run signing-activate "$(KID)" "$(REVISION)"

signing-retire: ## Provider: retire staged/expired retiring key; requires KID and REVISION
	$(NODE) scripts/provider.mjs run signing-retire "$(KID)" "$(REVISION)"

test-provider: ## Test: isolated authorization, signing, code exchange and identity-check contracts
	cargo test --workspace --lib --locked --offline oidc
	cargo test --workspace --lib --locked --offline signing
	cargo test --workspace --lib --locked --offline provider_http
	cargo test --workspace --lib --locked --offline tokens
	cargo test --workspace --lib --locked --offline token_http

.PHONY: test-logout test-logout-receiver
.PHONY: test-logout-https
test-logout-https: ## Test: disposable HTTPS logout delivery, TLS, SSRF, retries and timeouts; requires OpenSSL
	$(NODE) scripts/logout-https-test.mjs

test-logout: ## Test: Logout Token claims, signing failures and independent reference validation
	cargo test --workspace --lib --locked --offline logout
	$(NODE) --test scripts/tests/unit/reference-*.test.mjs scripts/tests/unit/logout-jwks*.test.mjs

test-logout-receiver: ## Test: receiver/JWKS validation, HTTPS rotation/outage, atomic sessions and replay; Node/OpenSSL, no Docker
	$(NODE) --test scripts/tests/unit/reference-*.test.mjs scripts/tests/unit/logout-jwks*.test.mjs scripts/tests/integration/reference-logout-store.test.mjs scripts/tests/integration/reference-jwks*.test.mjs scripts/tests/integration/logout-jwks*.test.mjs

.PHONY: test-resource-introspection

test-resource-introspection: ## Test: isolated resource credential lifecycle, transport and projections
	cargo test --workspace --lib --locked --offline resource_servers
	cargo test --workspace --lib --locked --offline token_http

BENCH_PROFILE ?= smoke
BENCH_POOL_SIZE ?= 5
BENCH_AUTHORIZATION_CACHE_ENABLED ?= false
.PHONY: benchmark benchmark-baseline

benchmark: build-web ## Performance: release HTTPS SSO/introspection baseline; disposable Docker services
	BENCH_PROFILE="$(BENCH_PROFILE)" BENCH_POOL_SIZE="$(BENCH_POOL_SIZE)" BENCH_AUTHORIZATION_CACHE_ENABLED="$(BENCH_AUTHORIZATION_CACHE_ENABLED)" $(NODE) scripts/redis-test.mjs --benchmark

benchmark-baseline: ## Performance: larger bounded baseline with eight resource clients
	$(MAKE) benchmark BENCH_PROFILE=baseline

.PHONY: benchmark-arrivals benchmark-arrivals-baseline

benchmark-arrivals: ## Performance: short paced arrivals with bounded concurrency and missed-arrival reporting
	$(MAKE) benchmark BENCH_PROFILE=arrival-smoke

benchmark-arrivals-baseline: ## Performance: sustained paced arrivals and concurrent security changes
	$(MAKE) benchmark BENCH_PROFILE=arrival-baseline

.PHONY: benchmark-profile benchmark-profile-baseline

benchmark-profile: ## Performance: paced smoke with opt-in Rust stage/pool and PostgreSQL statement/WAL profiling
	$(MAKE) benchmark BENCH_PROFILE=profile-smoke

benchmark-profile-baseline: ## Performance: paced baseline with opt-in stage and SQL profiling
	$(MAKE) benchmark BENCH_PROFILE=profile-baseline

.PHONY: benchmark-cache-comparison

benchmark-cache-comparison: build-web ## Performance: matched, alternating authorization-cache bypass and Redis runs
	@set -eu; for enabled in false true true false; do \
		echo "Running matched authorization-computation benchmark with Redis cache=$$enabled"; \
		DARKHORSE_TEST_SKIP_REDIS_INTEGRATION=true BENCH_PROFILE=profile-baseline BENCH_POOL_SIZE="$(BENCH_POOL_SIZE)" BENCH_AUTHORIZATION_CACHE_ENABLED="$$enabled" $(NODE) scripts/redis-test.mjs --benchmark; \
	done

.PHONY: benchmark-admission-comparison

benchmark-admission-comparison: build-web ## Performance: matched shared-introspection admission runs at one and two local Redis-update lanes
	@set -eu; for lanes in 1 2 2 1; do \
		echo "Running matched introspection admission benchmark with $$lanes global update lane(s)"; \
		DARKHORSE_INTROSPECTION_GLOBAL_UPDATE_LANES="$$lanes" BENCH_PROFILE=arrival-baseline BENCH_POOL_SIZE="$(BENCH_POOL_SIZE)" $(NODE) scripts/redis-test.mjs --benchmark; \
	done

.PHONY: benchmark-lifecycle-baseline

benchmark-lifecycle-baseline: ## Performance: restricted-role arrival profile overlapping bounded request cleanup with auth load
	$(MAKE) benchmark BENCH_PROFILE=lifecycle-baseline

BENCH_POOL_PROFILE ?= arrival-smoke
.PHONY: benchmark-pools benchmark-pools-baseline

benchmark-pools: build-web ## Performance: sequential pool sizes 2/5/10/16, repeated in reverse order
	@set -eu; for pool in 2 5 10 16 16 10 5 2; do \
		BENCH_PROFILE="$(BENCH_POOL_PROFILE)" BENCH_POOL_SIZE="$$pool" $(NODE) scripts/redis-test.mjs --benchmark; \
	done

benchmark-pools-baseline: ## Performance: eight complete paced baseline runs with controlled pool sizes
	$(MAKE) benchmark-pools BENCH_POOL_PROFILE=arrival-baseline

.PHONY: email-setup dev-email test-email

email-setup: ## Email: generate owner-only local verification key; preserve existing key
	$(NODE) scripts/email.mjs setup

dev-email: ## Email: HTTPS login and email verification using configured implicit-TLS SMTP
	CADDY="$(CADDY)" $(NODE) scripts/email.mjs dev

test-email: ## Test: isolated email proof, queue orchestration, HTTP and UI contracts
	cargo test --workspace --lib --locked --offline email_verification
	$(WEB) test:unit email

.PHONY: test-invitations
test-invitations: ## Test: isolated invitation policy, transport and acceptance UI
	cargo test --workspace --lib --locked --offline invitation
	$(WEB) test:unit invitation
	$(WEB) test:unit InvitationPanel

.PHONY: test-directory
test-directory: ## Test: isolated administrator directory policy, HTTP and component contracts
	cargo test --workspace --lib --locked --offline admin_directory
	$(WEB) test:unit admin

.PHONY: test-profiles test-media
test-profiles: ## Test: isolated profile policy, metadata, transport and forms
	cargo test --workspace --lib --locked --offline profiles
	$(WEB) test:unit profiles ProfilePanel

test-media: test-browser ## Test: real S3 image adapter and HTTPS profile/branding workflows

.PHONY: objects-setup objects-up objects-down dev-media
objects-setup: ## Images: create owner-only local storage credentials; preserve existing files
	$(NODE) scripts/objects.mjs setup

objects-up: ## Images: start private local S3 storage and provision its bucket
	$(NODE) scripts/objects.mjs up

objects-down: ## Images: stop this workspace's object service; preserve its data
	$(NODE) scripts/objects.mjs down

dev-media: ## Develop: HTTPS password portal with prepared local S3 image storage
	CADDY="$(CADDY)" $(NODE) scripts/objects.mjs dev

STACK ?= local
STACK_ORIGIN ?= https://darkhorse.localhost:9443
.PHONY: stack-setup stack-infra stack-migrate stack-bootstrap stack-up stack-stop stack-down stack-status stack-lock-status stack-check stack-backup stack-signing-status stack-signing-generate stack-signing-activate stack-limiter-status stack-limiter-fence stack-limiter-activate test-compose
stack-setup: stack-edge-build ## Compose: prepare an isolated stack and short-lived local TLS certificates
	$(NODE) scripts/deployment.mjs setup "$(STACK)" "$(STACK_ORIGIN)" "$(IMAGE)"
stack-infra: ## Compose: start owned PostgreSQL and separate TLS Redis services
	$(NODE) scripts/deployment.mjs infra "$(STACK)"
stack-migrate: ## Compose: apply schema and runtime/operator grants while the application is stopped
	$(NODE) scripts/deployment.mjs migrate "$(STACK)"
stack-bootstrap: ## Compose: interactively create the one-time administrator in an operator container
	$(NODE) scripts/deployment.mjs operator "$(STACK)" bootstrap
stack-up: ## Compose: start the packaged HTTPS identity service without migrating or recovering state
	$(NODE) scripts/deployment.mjs up "$(STACK)"
stack-stop: ## Compose: stop HTTP serving while preserving infrastructure and data
	$(NODE) scripts/deployment.mjs stop "$(STACK)"
stack-down: ## Compose: stop/remove this stack's containers and networks; preserve volumes/secrets
	$(NODE) scripts/deployment.mjs down "$(STACK)"
stack-status: ## Compose: list owned service state
	$(NODE) scripts/deployment.mjs status "$(STACK)"
stack-lock-status: ## Compose: inspect a managed operation lock; never removes it
	$(NODE) scripts/deployment.mjs lock-status "$(STACK)"
stack-check: ## Compose: verify canonical HTTPS, signing and current shared attempt enforcement
	$(NODE) scripts/deployment.mjs check "$(STACK)"
stack-backup: ## Compose: back up a stopped stack's database and identity material; no automatic restore
	$(NODE) scripts/deployment.mjs backup "$(STACK)"
# Preserve literal path bytes when Make exports environment or command-line values.
override RECOVERY_PUBLIC_KEY := $(value RECOVERY_PUBLIC_KEY)
override RECOVERY_ARCHIVE := $(value RECOVERY_ARCHIVE)
override RECOVERY_REQUEST := $(value RECOVERY_REQUEST)
override RECOVERY_SIGNATURE := $(value RECOVERY_SIGNATURE)
override RECOVERY_VERIFY_IMAGE := $(value RECOVERY_VERIFY_IMAGE)
override RECOVERY_REVIEW_PRINCIPAL := $(value RECOVERY_REVIEW_PRINCIPAL)
override RECOVERY_REVIEW_APPLICATION := $(value RECOVERY_REVIEW_APPLICATION)
override RECOVERY_ROLE_APPROVAL := $(value RECOVERY_ROLE_APPROVAL)
override RECOVERY_ROLE_SIGNATURE := $(value RECOVERY_ROLE_SIGNATURE)
export RECOVERY_REVIEW_PRINCIPAL RECOVERY_REVIEW_APPLICATION RECOVERY_ROLE_APPROVAL RECOVERY_ROLE_SIGNATURE
export RECOVERY_PUBLIC_KEY RECOVERY_ARCHIVE RECOVERY_REQUEST RECOVERY_SIGNATURE RECOVERY_VERIFY_IMAGE
.PHONY: stack-recovery-enroll stack-recovery-request stack-recovery-begin stack-recovery-restore stack-recovery-inspect
stack-recovery-enroll: ## Compose: enroll the independent administrator's Ed25519 PUBLIC KEY PEM (RECOVERY_PUBLIC_KEY)
	@$(NODE) scripts/deployment.mjs recovery-enroll
stack-recovery-request: ## Compose: print the exact offline signing request for RECOVERY_ARCHIVE
	@$(NODE) scripts/deployment.mjs recovery-request
stack-recovery-begin: ## Compose: begin quarantine with RECOVERY_ARCHIVE, RECOVERY_REQUEST and RECOVERY_SIGNATURE
	@$(NODE) scripts/deployment.mjs recovery-begin
stack-recovery-restore: ## Compose: restore the admitted archive into a new quarantined database
	@$(NODE) scripts/deployment.mjs recovery-restore
stack-recovery-inspect: ## Compose: verify a sealed restore with its original RECOVERY_REQUEST and RECOVERY_SIGNATURE
	@$(NODE) scripts/deployment.mjs recovery-inspect
.PHONY: stack-recovery-inventory stack-recovery-review-roles stack-recovery-invalidate-tokens stack-recovery-invalidate-sessions-codes stack-recovery-invalidate-personal-keys
.PHONY: stack-recovery-invalidate-client-secrets stack-recovery-invalidate-resource-introspection-secrets
stack-recovery-invalidate-client-secrets: ## Compose: retire quarantined OAuth client secrets with separate signed approval
	@$(NODE) scripts/deployment.mjs recovery-invalidate-client-secrets
stack-recovery-invalidate-resource-introspection-secrets: ## Compose: retire quarantined resource introspection secrets with separate signed approval
	@$(NODE) scripts/deployment.mjs recovery-invalidate-resource-introspection-secrets

stack-recovery-invalidate-personal-keys: ## Compose: revoke quarantined personal API keys with separate signed approval
	@$(NODE) scripts/deployment.mjs recovery-invalidate-personal-keys

stack-recovery-invalidate-sessions-codes: ## Compose: invalidate quarantined browser sessions and authorization codes with separate signed approval
	@$(NODE) scripts/deployment.mjs recovery-invalidate-sessions-codes

stack-recovery-invalidate-tokens: ## Compose: revoke a bounded batch of quarantined tokens with separate signed approval
	@$(NODE) scripts/deployment.mjs recovery-invalidate-tokens
stack-recovery-inventory: ## Compose: verify and print bounded restore counts with RECOVERY_REQUEST and RECOVERY_SIGNATURE
	@$(NODE) scripts/deployment.mjs recovery-inventory
stack-recovery-review-roles: ## Compose: compare captured role assignments with a signed independent approval
	@$(NODE) scripts/deployment.mjs recovery-review-roles
stack-signing-status: ## Compose: inspect signing inventory using an explicit operator container
	$(NODE) scripts/deployment.mjs operator "$(STACK)" signing-status
stack-signing-generate: ## Compose: stage a signing key; requires REVISION, preserves publication wait
	$(NODE) scripts/deployment.mjs operator "$(STACK)" signing-generate "$(REVISION)"
stack-signing-activate: ## Compose: activate a prepublished signing key; requires KID and REVISION
	$(NODE) scripts/deployment.mjs operator "$(STACK)" signing-activate "$(KID)" "$(REVISION)"
stack-signing-retire: ## Compose: retire an eligible signing key; requires KID and REVISION
	$(NODE) scripts/deployment.mjs operator "$(STACK)" signing-retire "$(KID)" "$(REVISION)"
stack-limiter-status: ## Compose: inspect durable limiter state
	$(NODE) scripts/deployment.mjs operator "$(STACK)" limiter-status
stack-limiter-fence: ## Compose: begin explicit limiter recovery and its mandatory wait
	$(NODE) scripts/deployment.mjs operator "$(STACK)" limiter-fence
stack-limiter-activate: ## Compose: activate a waited generation with protected recovery credentials
	$(NODE) scripts/deployment.mjs operator "$(STACK)" limiter-activate
test-compose: stack-edge-build ## Test: isolated packaged HTTPS stack, SSO, roles, outages and quarantined restore
	DARKHORSE_TEST_IMAGE="$(IMAGE)" $(NODE) scripts/deployment-test.mjs

.PHONY: stack-edge-build stack-signing-retire benchmark-compose-operator-details benchmark-compose-operator-details-baseline benchmark-compose-operator-details-profile
stack-edge-build: ## Compose: build the pinned proxy image without privileged port capabilities
	docker build --provenance=false --file deploy/edge.Dockerfile --tag darkhorse-edge:local deploy

benchmark-compose-operator-details: docker-build stack-edge-build ## Performance: packaged Compose runtime reads during verified HTTPS introspection
	DARKHORSE_TEST_IMAGE="$(IMAGE)" DARKHORSE_TEST_COMPOSE_PERFORMANCE_ONLY=true $(NODE) scripts/deployment-test.mjs

benchmark-compose-operator-details-baseline: docker-build stack-edge-build ## Performance: 200/s packaged Compose runtime-role comparison
	DARKHORSE_TEST_IMAGE="$(IMAGE)" DARKHORSE_TEST_COMPOSE_PERFORMANCE_ONLY=true DARKHORSE_TEST_COMPOSE_PERFORMANCE_PROFILE=baseline $(NODE) scripts/deployment-test.mjs

benchmark-compose-operator-details-profile: stack-edge-build ## Performance: attribute 200/s Compose database-stage timing with benchmark-only instrumentation
	@set -e; trap 'docker image rm darkhorse:benchmark-profile >/dev/null 2>&1 || true' EXIT; \
	docker build --build-arg DARKHORSE_BUILD_VERSION="$(DARKHORSE_BUILD_VERSION)" --build-arg DARKHORSE_BENCHMARK_PROFILING=true --tag darkhorse:benchmark-profile .; \
	DARKHORSE_TEST_IMAGE=darkhorse:benchmark-profile DARKHORSE_TEST_COMPOSE_PERFORMANCE_ONLY=true DARKHORSE_TEST_COMPOSE_PERFORMANCE_PROFILE=baseline DARKHORSE_TEST_COMPOSE_CAPTURE_PROFILE=true $(NODE) scripts/deployment-test.mjs

KUBE_CONFIG ?=
KUBE_ACCESS ?=
KUBE_CONTEXT ?=
KIND ?= kind
JOB_COMMAND ?=
JOB_NAME ?=
.PHONY: kube-render kube-backend-render kube-budgets kube-prepare kube-validate kube-apply kube-status kube-job-render test-kubernetes
kube-render: ## Kubernetes: render nonsecret manifests from an explicit KUBE_CONFIG
	@$(NODE) scripts/kubernetes.mjs render "$(KUBE_CONFIG)"
kube-backend-render: ## Kubernetes: render backend ingress policies for separate operator review/application
	@$(NODE) scripts/kubernetes.mjs backend-render "$(KUBE_CONFIG)"
kube-budgets: ## Kubernetes: report conservative namespace connection budgets
	@$(NODE) scripts/kubernetes.mjs budgets "$(KUBE_CONFIG)"
kube-prepare: ## Kubernetes: prepare namespace/policies; requires KUBE_ACCESS and KUBE_CONTEXT
	$(NODE) scripts/kubernetes.mjs prepare "$(KUBE_CONFIG)" "$(KUBE_ACCESS)" "$(KUBE_CONTEXT)"
kube-validate: ## Kubernetes: server-side dry-run in an explicitly prepared namespace/context
	$(NODE) scripts/kubernetes.mjs validate "$(KUBE_CONFIG)" "$(KUBE_ACCESS)" "$(KUBE_CONTEXT)"
kube-apply: ## Kubernetes: validate/apply the selected workload; never initializes identity state
	$(NODE) scripts/kubernetes.mjs apply "$(KUBE_CONFIG)" "$(KUBE_ACCESS)" "$(KUBE_CONTEXT)"
kube-status: ## Kubernetes: inspect the explicitly selected namespace
	$(NODE) scripts/kubernetes.mjs status "$(KUBE_CONFIG)" "$(KUBE_ACCESS)" "$(KUBE_CONTEXT)"
kube-job-render: ## Kubernetes: render one supported operator Job; requires JOB_COMMAND and JOB_NAME
	@$(NODE) scripts/kubernetes.mjs job "$(KUBE_CONFIG)" "$(JOB_COMMAND)" "$(JOB_NAME)"
test-kubernetes: stack-edge-build ## Test: owned local kind cluster, two replicas, TLS, isolation and failure behavior
	KIND="$(KIND)" DARKHORSE_TEST_IMAGE="$(IMAGE)" $(NODE) scripts/kubernetes-test.mjs

# Administration launchers receive nonsecret selectors through the environment; secret
# input is inherited directly on stdin and never interpolated into a shell line.
# Preserve nonsecret selectors literally; defaults and validation belong to the launcher.
override ACCOUNT_OPERATION := $(value ACCOUNT_OPERATION)
override ACCOUNT_ID := $(value ACCOUNT_ID)
override ACCOUNT_REVISION := $(value ACCOUNT_REVISION)
override ACCOUNT_CONFIRM := $(value ACCOUNT_CONFIRM)
override ACCOUNT_SEARCH := $(value ACCOUNT_SEARCH)
override ACCOUNT_STATUS := $(value ACCOUNT_STATUS)
override ACCOUNT_AFTER := $(value ACCOUNT_AFTER)
override ACCOUNT_LIMIT := $(value ACCOUNT_LIMIT)
override ACCOUNT_POD := $(value ACCOUNT_POD)
override CATALOG_ALL_DEFINITIONS := $(value CATALOG_ALL_DEFINITIONS)
export CATALOG_ALL_DEFINITIONS
override CATALOG_TARGET := $(value CATALOG_TARGET)
override CATALOG_OPERATION := $(value CATALOG_OPERATION)
override CATALOG_APPLICATION_ID := $(value CATALOG_APPLICATION_ID)
override CATALOG_TARGET_ID := $(value CATALOG_TARGET_ID)
override CATALOG_RESOURCE_ID := $(value CATALOG_RESOURCE_ID)
override CATALOG_CLIENT_ID := $(value CATALOG_CLIENT_ID)
override CATALOG_SECRET_ID := $(value CATALOG_SECRET_ID)
override CATALOG_OVERLAP_SECONDS := $(value CATALOG_OVERLAP_SECONDS)
override CATALOG_SECRET_STDOUT := $(value CATALOG_SECRET_STDOUT)
override CATALOG_SEARCH := $(value CATALOG_SEARCH)
override CATALOG_STATUS := $(value CATALOG_STATUS)
override CATALOG_AFTER := $(value CATALOG_AFTER)
override CATALOG_LIMIT := $(value CATALOG_LIMIT)
override CATALOG_CONFIRM := $(value CATALOG_CONFIRM)
override CATALOG_REVISION := $(value CATALOG_REVISION)
override CATALOG_NAME := $(value CATALOG_NAME)
override CATALOG_OWNER_ID := $(value CATALOG_OWNER_ID)
export ACCOUNT_SEARCH ACCOUNT_STATUS ACCOUNT_AFTER ACCOUNT_LIMIT
export ACCOUNT_OPERATION ACCOUNT_ID ACCOUNT_REVISION ACCOUNT_CONFIRM ACCOUNT_POD
export CATALOG_TARGET CATALOG_OPERATION CATALOG_APPLICATION_ID CATALOG_TARGET_ID CATALOG_RESOURCE_ID CATALOG_CLIENT_ID CATALOG_SECRET_ID CATALOG_OVERLAP_SECONDS CATALOG_SECRET_STDOUT
export CATALOG_SEARCH CATALOG_STATUS CATALOG_AFTER CATALOG_LIMIT CATALOG_CONFIRM CATALOG_REVISION
export CATALOG_NAME CATALOG_OWNER_ID
export STACK KUBE_CONFIG KUBE_ACCESS KUBE_CONTEXT
.PHONY: stack-account-exec stack-account-run kube-account-exec kube-account-run test-account-launcher
.PHONY: stack-catalog-exec stack-catalog-run kube-catalog-exec kube-catalog-run test-catalog-launcher
stack-catalog-exec: ## Catalog: protected-stdin catalog administration in the running Compose api
	@$(NODE) scripts/catalog.mjs compose-exec
stack-catalog-run: ## Catalog: protected-stdin catalog administration while Compose HTTP is stopped
	@$(NODE) scripts/catalog.mjs compose-run
kube-catalog-exec: ## Catalog: protected-stdin catalog administration in explicit ACCOUNT_POD/api
	@$(NODE) scripts/catalog.mjs kube-exec
kube-catalog-run: ## Catalog: protected-stdin catalog administration in a one-shot Kubernetes Pod
	@$(NODE) scripts/catalog.mjs kube-run
test-catalog-launcher: test-account-launcher ## Test: catalog/account launcher input, status, deadlines and cleanup
stack-account-exec: ## Account: protected-stdin administration in the running Compose api container
	@$(NODE) scripts/account.mjs compose-exec
stack-account-run: ## Account: protected-stdin one-shot administration while Compose HTTP is stopped
	@$(NODE) scripts/account.mjs compose-run
kube-account-exec: ## Account: protected-stdin administration in explicit ACCOUNT_POD/api; requires KUBE_CONFIG/KUBE_ACCESS/KUBE_CONTEXT
	@$(NODE) scripts/account.mjs kube-exec
kube-account-run: ## Account: protected-stdin one-shot Pod while Kubernetes HTTP is stopped; requires KUBE_CONFIG/KUBE_ACCESS/KUBE_CONTEXT
	@$(NODE) scripts/account.mjs kube-run
test-account-launcher: ## Test: account/catalog launcher subprocess stdin, status, deadlines and cleanup
	$(NODE) scripts/account-launcher-test.mjs
	$(NODE) scripts/kubernetes-account-launcher-test.mjs

OPERATION_ID ?=
export OPERATION_ID
.PHONY: limiter-inspect stack-limiter-inspect
limiter-inspect: ## Limiter: inspect an activation record by OPERATION_ID using PostgreSQL only
	$(NODE) scripts/redis.mjs limiter-inspect

stack-limiter-inspect: ## Compose: inspect a durable activation record by OPERATION_ID
	$(NODE) scripts/deployment.mjs limiter-inspect

.PHONY: signing-inspect stack-signing-inspect
signing-inspect: ## Provider: inspect a signing operation by OPERATION_ID using PostgreSQL only
	$(NODE) scripts/provider.mjs inspect

stack-signing-inspect: ## Compose: inspect a durable signing operation by OPERATION_ID
	$(NODE) scripts/deployment.mjs signing-inspect

.PHONY: db-migration-inspect stack-migration-inspect
db-migration-inspect: ## Database: inspect a migration operation by OPERATION_ID without applying changes
	$(NODE) scripts/database.mjs inspect

stack-migration-inspect: ## Compose: inspect migration evidence through the dedicated owner workload
	$(NODE) scripts/deployment.mjs migration-inspect

.PHONY: benchmark-operators benchmark-operators-baseline benchmark-operator-details benchmark-operator-details-baseline test-benchmark-tools
benchmark-operator-details: ## Performance: account/application/client details using runtime database grants
	$(MAKE) benchmark BENCH_PROFILE=operator-detail-smoke

benchmark-operator-details-baseline: ## Performance: longer restricted-role detail and introspection comparison
	$(MAKE) benchmark BENCH_PROFILE=operator-detail-baseline

benchmark-operators: ## Performance: native CLI bursts alongside paced HTTPS introspection
	$(MAKE) benchmark BENCH_PROFILE=operator-smoke

benchmark-operators-baseline: ## Performance: longer CLI interference comparison and live revocation
	$(MAKE) benchmark BENCH_PROFILE=operator-baseline

test-benchmark-tools: ## Test: bounded benchmark subprocess input, deadlines, interruption and output
	$(NODE) scripts/benchmark-tools-test.mjs

.PHONY: i18n-check javascript-bundle-check test-i18n
i18n-check: ## Localization: validate production catalog keys, ICU arguments, plurals and safe text
	$(NODE) scripts/i18n-check.mjs

javascript-bundle-check: ## Performance: enforce the measured total production JavaScript gzip ceiling
	$(NODE) scripts/javascript-bundle-check.mjs

test-i18n: ## Localization: isolated locale, formatter, storage and sign-in interactions
	$(WEB) test:unit i18n LoginPanel

.PHONY: benchmark-i18n
override I18N_BASELINE := $(value I18N_BASELINE)
export I18N_BASELINE
benchmark-i18n: ## Performance: compare static UI bytes and Chromium cold/warm renders; requires I18N_BASELINE directory
	$(NODE) scripts/i18n-measure.mjs

.PHONY: benchmark-email
benchmark-email: ## Measure: fixed English/Spanish plaintext rendering; no SMTP or capacity claim
	cargo run --release --locked --offline -p darkhorse-adapters --example email-render-benchmark
