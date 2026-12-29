use super::tokens::{ISSUER, input, setup};
use super::*;
use darkhorse_adapters::{
    resource_servers::OsResourceEntropy,
    tokens::material::{self, Purpose},
};
use darkhorse_application::{
    resource_servers::*,
    tokens::{CodeStore, TokenStore},
};
use darkhorse_domain::identity::*;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio::sync::Notify;

#[cfg(feature = "redis-tests")]
mod paused_fill;

#[derive(Default)]
struct MemoryComputationCache {
    entries: Mutex<HashMap<(u128, [u8; 32]), ComputationCacheEntry>>,
    lookups: AtomicUsize,
    hits: AtomicUsize,
    stores: AtomicUsize,
}
struct TestCacheLease;
impl ComputationCacheLease for TestCacheLease {}
impl AuthorizationComputationCache for MemoryComputationCache {
    fn lookup(
        &self,
        key: ComputationCacheKey,
    ) -> ComputationCacheFuture<'_, ComputationCacheLookup> {
        Box::pin(async move {
            self.lookups.fetch_add(1, Ordering::Relaxed);
            let index = (key.resource.as_u128(), key.token_digest);
            match self.entries.lock().unwrap().get(&index).cloned() {
                Some(entry) => {
                    self.hits.fetch_add(1, Ordering::Relaxed);
                    ComputationCacheLookup::new(Some(entry), None)
                }
                None => ComputationCacheLookup::new(None, Some(Box::new(TestCacheLease))),
            }
        })
    }
    fn store(
        &self,
        key: ComputationCacheKey,
        entry: ComputationCacheEntry,
    ) -> ComputationCacheFuture<'_, ()> {
        Box::pin(async move {
            self.entries
                .lock()
                .unwrap()
                .insert((key.resource.as_u128(), key.token_digest), entry);
            self.stores.fetch_add(1, Ordering::Relaxed);
        })
    }
}
fn target() -> Target {
    Target {
        application: ApplicationId::from_u128(0x10).unwrap(),
        resource: ResourceId::from_u128(0x30).unwrap(),
    }
}
#[tokio::test]
async fn only_the_resource_credential_sees_current_capabilities_within_the_token_ceiling() {
    let (db, signer) = setup().await;
    super::resource_tokens::policy(&db).await;
    let registry = Service {
        store: db.store.clone(),
        entropy: OsResourceEntropy,
    };
    let registered = registry
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Register,
            },
        )
        .await
        .unwrap();
    let verifier =
        darkhorse_adapters::resource_servers::secret_digest(&registered.secret.unwrap()).unwrap();
    super::resource_tokens::approve(&db, [3; 32]).await;
    let code = db
        .store
        .issue(
            [3; 32],
            Some([1; 32]),
            material::generate(Purpose::Code).unwrap(),
        )
        .await
        .unwrap();
    let token = db
        .store
        .redeem(input(&code), material::pair().unwrap(), ISSUER, &signer)
        .await
        .unwrap();
    let digest = material::digest(&token.access, Purpose::Access).unwrap();
    let probe = || Probe {
        resource: target().resource,
        secret: verifier,
        token: Some(digest),
    };
    let active = db
        .store
        .introspect_resource(probe(), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(active.capabilities.len(), 2);
    sqlx::query(
        "DELETE FROM role_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let narrowed = db
        .store
        .introspect_resource(probe(), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        narrowed.capabilities,
        std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()])
    );
    sqlx::query("DELETE FROM principal_roles")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(
        db.store
            .introspect_resource(probe(), ISSUER)
            .await
            .unwrap()
            .is_none()
    );
    db.store.close().await;
}

#[tokio::test]
async fn cached_policy_rechecks_primary_revision_and_preserves_the_issuance_ceiling() {
    let (db, signer) = setup().await;
    super::resource_tokens::policy(&db).await;
    let registered = registry(&db)
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Register,
            },
        )
        .await
        .unwrap();
    let secret = registered.secret.unwrap();
    super::resource_tokens::approve(&db, [3; 32]).await;
    sqlx::query(
        "DELETE FROM role_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let code = db
        .store
        .issue(
            [3; 32],
            Some([1; 32]),
            material::generate(Purpose::Code).unwrap(),
        )
        .await
        .unwrap();
    sqlx::query("INSERT INTO role_capabilities VALUES('00000000-0000-0000-0000-000000000080','00000000-0000-0000-0000-000000000071')")
        .execute(&db.pool)
        .await
        .unwrap();
    let token = db
        .store
        .redeem(input(&code), material::pair().unwrap(), ISSUER, &signer)
        .await
        .unwrap();
    let digest = material::digest(&token.access, Purpose::Access).unwrap();
    let cache = Arc::new(MemoryComputationCache::default());
    let store = db.store.clone().with_computation_cache(cache.clone());
    let check = || probe(&secret, Some(digest));
    let read = std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()]);

    for _ in 0..2 {
        assert_eq!(
            store
                .introspect_resource(check(), ISSUER)
                .await
                .unwrap()
                .unwrap()
                .capabilities,
            read
        );
    }
    assert_eq!(cache.stores.load(Ordering::Relaxed), 1);

    sqlx::query(
        "DELETE FROM role_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        store
            .introspect_resource(check(), ISSUER)
            .await
            .unwrap()
            .unwrap()
            .capabilities,
        read
    );
    sqlx::query("INSERT INTO role_capabilities VALUES('00000000-0000-0000-0000-000000000080','00000000-0000-0000-0000-000000000071')")
        .execute(&db.pool)
        .await
        .unwrap();
    for _ in 0..2 {
        assert_eq!(
            store
                .introspect_resource(check(), ISSUER)
                .await
                .unwrap()
                .unwrap()
                .capabilities,
            read
        );
    }
    assert_eq!(cache.lookups.load(Ordering::Relaxed), 5);
    assert_eq!(cache.stores.load(Ordering::Relaxed), 3);

    // A matching key, revision and context do not make an unreadable payload
    // usable. Replace it from primary state, even without a miss lease.
    let index = (target().resource.as_u128(), digest);
    cache
        .entries
        .lock()
        .unwrap()
        .get_mut(&index)
        .unwrap()
        .payload = b"malformed".to_vec();
    for _ in 0..2 {
        assert_eq!(
            store
                .introspect_resource(check(), ISSUER)
                .await
                .unwrap()
                .unwrap()
                .capabilities,
            read
        );
    }
    assert_eq!(cache.stores.load(Ordering::Relaxed), 4);
    db.store.close().await;
}

#[derive(Default)]
struct RacingComputationCache {
    entries: Mutex<HashMap<(u128, [u8; 32]), ComputationCacheEntry>>,
    stores: AtomicUsize,
    first_store_started: Notify,
    release_first_store: Notify,
}

impl AuthorizationComputationCache for RacingComputationCache {
    fn lookup(
        &self,
        key: ComputationCacheKey,
    ) -> ComputationCacheFuture<'_, ComputationCacheLookup> {
        Box::pin(async move {
            let index = (key.resource.as_u128(), key.token_digest);
            match self.entries.lock().unwrap().get(&index).cloned() {
                Some(entry) => ComputationCacheLookup::new(Some(entry), None),
                None => ComputationCacheLookup::new(None, Some(Box::new(TestCacheLease))),
            }
        })
    }

    fn store(
        &self,
        key: ComputationCacheKey,
        entry: ComputationCacheEntry,
    ) -> ComputationCacheFuture<'_, ()> {
        Box::pin(async move {
            if self.stores.fetch_add(1, Ordering::Relaxed) == 0 {
                self.first_store_started.notify_one();
                self.release_first_store.notified().await;
            }
            self.entries
                .lock()
                .unwrap()
                .insert((key.resource.as_u128(), key.token_digest), entry);
        })
    }
}

#[tokio::test]
async fn late_old_cache_fill_cannot_restore_a_permission_after_a_newer_fill() {
    let (db, secret, digest) = fixture().await;
    let cache = Arc::new(RacingComputationCache::default());
    let store = db.store.clone().with_computation_cache(cache.clone());
    let older_probe = probe(&secret, Some(digest));
    let first_store_started = cache.first_store_started.notified();
    let older = {
        let store = store.clone();
        tokio::spawn(async move { store.introspect_resource(older_probe, ISSUER).await })
    };
    first_store_started.await;

    sqlx::query(
        "DELETE FROM role_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let current = store
        .introspect_resource(probe(&secret, Some(digest)), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        current.capabilities,
        std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()])
    );
    assert_eq!(cache.stores.load(Ordering::Relaxed), 2);

    cache.release_first_store.notify_one();
    let stale_result = older.await.unwrap().unwrap().unwrap();
    assert_eq!(stale_result.capabilities.len(), 2);

    let rechecked = store
        .introspect_resource(probe(&secret, Some(digest)), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rechecked.capabilities,
        std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()])
    );
    assert_eq!(cache.stores.load(Ordering::Relaxed), 3);
    db.store.close().await;
}

#[cfg(feature = "redis-tests")]
#[tokio::test]
async fn redis_cache_outage_keeps_postgres_introspection_authoritative() {
    use darkhorse_application::tokens::{ManagedToken, Management, TokenManagementStore};

    let container = fixture_cache_container();
    let (db, secret, digest) = fixture().await;
    let settings =
        darkhorse_adapters::redis_configuration::load(envbind::MapEnvironment::from_pairs([
            (
                "DARKHORSE_REDIS_CACHE_URL",
                std::env::var("DARKHORSE_REDIS_CACHE_URL").unwrap(),
            ),
            (
                "DARKHORSE_REDIS_LIMITER_URL",
                std::env::var("DARKHORSE_REDIS_LIMITER_URL").unwrap(),
            ),
            ("DARKHORSE_REDIS_INSECURE", "true".to_owned()),
        ]))
        .unwrap();
    let cache = Arc::new(
        darkhorse_adapters::redis_computation_cache::RedisComputationCache::from_settings(
            &settings,
            &[0x29; 32],
        )
        .unwrap(),
    );
    let store = db.store.clone().with_computation_cache(cache.clone());
    let check = || probe(&secret, Some(digest));
    let capabilities = async || {
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            store.introspect_resource(check(), ISSUER),
        )
        .await
        .expect("introspection timed out")
        .unwrap()
        .expect("active resource token")
        .capabilities
    };
    let full = std::collections::BTreeSet::from([
        CapabilityId::from_u128(0x70).unwrap(),
        CapabilityId::from_u128(0x71).unwrap(),
    ]);

    assert_eq!(
        paused_fill::warm_cache(&db.pool, cache.clone(), check())
            .await
            .capabilities,
        full
    );
    assert_eq!(cache.outcomes().stored, 1);
    assert_eq!(capabilities().await, full);
    assert_eq!(cache.outcomes().hit, 1);

    redis_container(&container, "pause");
    assert_eq!(capabilities().await, full);

    sqlx::query(
        "DELETE FROM role_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let read_only = std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()]);
    assert_eq!(capabilities().await, read_only);
    let unavailable = cache.outcomes();
    assert_eq!(unavailable.unavailable, 2);
    assert_eq!(unavailable.stored, 1);
    assert_eq!(unavailable.store_failed, 0);

    redis_container(&container, "unpause");
    assert_eq!(capabilities().await, read_only);
    assert!(cache.outcomes().stored >= 2);

    // Model the missing key after eviction. Change both role and scope so the
    // correct answer differs from either of the previously cached projections.
    let before_eviction = cache.outcomes();
    remove_fixture_projection(digest).await;
    sqlx::raw_sql(
        "INSERT INTO role_capabilities(role_id, capability_id)
         VALUES ('00000000-0000-0000-0000-000000000080', '00000000-0000-0000-0000-000000000071');
         DELETE FROM scope_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000070';",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let write_only = std::collections::BTreeSet::from([CapabilityId::from_u128(0x71).unwrap()]);
    for _ in 0..2 {
        assert_eq!(capabilities().await, write_only);
    }
    let refilled = cache.outcomes();
    assert_eq!(refilled.miss, before_eviction.miss + 1);
    assert_eq!(refilled.stored, before_eviction.stored + 1);
    assert_eq!(refilled.hit, before_eviction.hit + 1);

    // Leave the write-only projection warm while changing primary authority.
    sqlx::query(
        "UPDATE scope_capabilities SET capability_id='00000000-0000-0000-0000-000000000070'
         WHERE capability_id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    restart_fixture_cache(&container, settings).await;

    // Keep the original pool. Its first request may encounter a closed socket.
    // That request must use the primary without storing or retrying in Redis.
    let mut expected = refilled;
    assert_eq!(capabilities().await, read_only);
    if cache.outcomes().unavailable != expected.unavailable {
        expected.unavailable += 1;
        assert_eq!(cache.outcomes(), expected);
        assert_eq!(capabilities().await, read_only);
    }
    expected.miss += 1;
    expected.stored += 1;
    assert_eq!(cache.outcomes(), expected);
    assert_eq!(capabilities().await, read_only);
    expected.hit += 1;
    assert_eq!(cache.outcomes(), expected);

    // Revoking this credential leaves the refilled policy projection current.
    // A verified Redis hit still requires a fresh primary token check.
    let state = || {
        sqlx::query_as::<_, (i64, bool, i64)>(
            "SELECT s.policy_revision, t.revoked,
                    (SELECT count(*) FROM token_audit WHERE event='access_revoked')
             FROM security_state s CROSS JOIN access_tokens t WHERE s.singleton AND t.digest=$1",
        )
        .bind(digest.as_slice())
        .fetch_one(&db.pool)
    };
    let (revision, revoked, audits) = state().await.unwrap();
    assert!(!revoked);
    db.store
        .revoke(
            Management {
                client: super::oidc::request().client,
                secret: [9; 32],
                token: Some(ManagedToken::Access(digest)),
            },
            ISSUER,
        )
        .await
        .unwrap();
    for _ in 0..2 {
        assert!(
            store
                .introspect_resource(check(), ISSUER)
                .await
                .unwrap()
                .is_none()
        );
    }
    let denied = cache.outcomes();
    assert_eq!(denied.hit, expected.hit + 2);
    assert_eq!(denied.stored, expected.stored);
    remove_fixture_projection(digest).await;
    assert!(
        store
            .introspect_resource(check(), ISSUER)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(cache.outcomes().miss, denied.miss + 1);
    assert_eq!(cache.outcomes().stored, denied.stored);
    assert_eq!(state().await.unwrap(), (revision, true, audits + 1));
    db.store.close().await;
}

// The adapter's runtime ACL cannot delete keys. Use the disposable fixture's
// operator only for the single entry belonging to this freshly issued token.
#[cfg(feature = "redis-tests")]
async fn remove_fixture_projection(digest: [u8; 32]) {
    use std::fmt::Write;
    let mut key = format!(
        "darkhorse:authorization:v1:{}:",
        Uuid::from_u128(target().resource.as_u128())
    );
    for byte in digest {
        write!(key, "{byte:02x}").unwrap();
    }
    let admin = std::env::var("DARKHORSE_REDIS_CACHE_ADMIN_URL").unwrap();
    let removed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let mut connection = redis::Client::open(admin)
            .unwrap()
            .get_multiplexed_async_connection()
            .await
            .unwrap();
        redis::cmd("DEL")
            .arg(key)
            .query_async::<u64>(&mut connection)
            .await
            .unwrap()
    })
    .await
    .expect("fixture cache removal timed out");
    assert_eq!(removed, 1, "expected the fixture's warm projection");
}

#[cfg(feature = "redis-tests")]
fn fixture_cache_container() -> String {
    let name = std::env::var("DARKHORSE_TEST_REDIS_CACHE_CONTAINER").unwrap();
    let run = name
        .strip_prefix("darkhorse-redis-test-")
        .and_then(|suffix| suffix.strip_suffix("-cache"))
        .expect("expected the disposable cache container");
    assert!(run.len() == 16 && run.bytes().all(|byte| byte.is_ascii_hexdigit()));

    // Both clients must target this run's published loopback port.
    let port = std::process::Command::new("docker")
        .args(["port", &name, "6379/tcp"])
        .output()
        .unwrap();
    assert!(port.status.success());
    let address = std::str::from_utf8(&port.stdout).unwrap().trim();
    for variable in [
        "DARKHORSE_REDIS_CACHE_URL",
        "DARKHORSE_REDIS_CACHE_ADMIN_URL",
    ] {
        let url = url::Url::parse(&std::env::var(variable).unwrap()).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        assert_eq!(address, format!("127.0.0.1:{}", url.port().unwrap()));
    }
    name
}

#[cfg(feature = "redis-tests")]
fn redis_container(name: &str, operation: &str) {
    let status = std::process::Command::new("docker")
        .args([operation, name])
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(feature = "redis-tests")]
async fn restart_fixture_cache(
    name: &str,
    settings: darkhorse_adapters::redis_configuration::RedisSettings,
) {
    use darkhorse_adapters::redis_infrastructure::RedisInfrastructure;
    use std::time::Duration;

    // Probe readiness independently so the application pool keeps its old socket.
    let diagnostics = RedisInfrastructure::new(settings).unwrap();
    let previous = diagnostics.inspect().await.cache.unwrap();
    redis_container(name, "restart");
    let restarted = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(identity) = diagnostics.inspect().await.cache {
                break identity;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("restarted fixture cache did not become ready");
    assert_ne!(restarted.run_id, previous.run_id);
}

fn registry(db: &Database) -> Service<PostgresStore, OsResourceEntropy> {
    Service {
        store: db.store.clone(),
        entropy: OsResourceEntropy,
    }
}
async fn fixture() -> (Database, String, [u8; 32]) {
    let (db, signer) = setup().await;
    super::resource_tokens::policy(&db).await;
    let registered = registry(&db)
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Register,
            },
        )
        .await
        .unwrap();
    super::resource_tokens::approve(&db, [3; 32]).await;
    let code = db
        .store
        .issue(
            [3; 32],
            Some([1; 32]),
            material::generate(Purpose::Code).unwrap(),
        )
        .await
        .unwrap();
    let token = db
        .store
        .redeem(input(&code), material::pair().unwrap(), ISSUER, &signer)
        .await
        .unwrap();
    (
        db,
        registered.secret.unwrap(),
        material::digest(&token.access, Purpose::Access).unwrap(),
    )
}
fn probe(secret: &str, token: Option<[u8; 32]>) -> Probe {
    Probe {
        resource: target().resource,
        secret: darkhorse_adapters::resource_servers::secret_digest(secret).unwrap(),
        token,
    }
}
#[tokio::test]
async fn registration_rotation_disabling_and_reenabling_preserve_secret_retirement() {
    use darkhorse_domain::{registration::RegistrationError, tokens::Error};
    let (db, first, token) = fixture().await;
    let registry = registry(&db);
    assert!(matches!(
        registry
            .write(
                [1; 32],
                Command {
                    target: target(),
                    change: Change::Register
                }
            )
            .await,
        Err(RegistrationError::Conflict)
    ));
    let changed = registry
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Rotate {
                    revision: 0,
                    overlap_seconds: 300,
                },
            },
        )
        .await
        .unwrap();
    assert_eq!(changed.record.revision, 1);
    assert_eq!(changed.record.secrets.len(), 2);
    let second = changed.secret.unwrap();
    for secret in [&first, &second] {
        assert!(
            db.store
                .introspect_resource(probe(secret, Some(token)), ISSUER)
                .await
                .unwrap()
                .is_some()
        );
    }
    for (revision, overlap, expected) in [
        (0, 0, RegistrationError::Conflict),
        (1, 301, RegistrationError::Invalid),
    ] {
        assert!(
            matches!(registry.write([1;32],Command {target:target(),change:Change::Rotate {revision,overlap_seconds:overlap}}).await,Err(e) if e==expected)
        );
    }
    let disabled = registry
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::SetActive {
                    revision: 1,
                    active: false,
                },
            },
        )
        .await
        .unwrap();
    assert!(!disabled.record.active);
    assert!(disabled.secret.is_none());
    assert!(disabled.record.secrets.is_empty());
    for secret in [&first, &second] {
        assert!(matches!(
            db.store
                .introspect_resource(probe(secret, Some(token)), ISSUER)
                .await,
            Err(Error::InvalidClient)
        ));
    }
    assert!(matches!(
        registry
            .write(
                [1; 32],
                Command {
                    target: target(),
                    change: Change::SetActive {
                        revision: 2,
                        active: true
                    }
                }
            )
            .await,
        Err(RegistrationError::Invalid)
    ));
    let third = registry
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Rotate {
                    revision: 2,
                    overlap_seconds: 0,
                },
            },
        )
        .await
        .unwrap()
        .secret
        .unwrap();
    registry
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::SetActive {
                    revision: 3,
                    active: true,
                },
            },
        )
        .await
        .unwrap();
    assert!(
        db.store
            .introspect_resource(probe(&third, Some(token)), ISSUER)
            .await
            .unwrap()
            .is_some()
    );
    for secret in [&first, &second] {
        assert!(matches!(
            db.store
                .introspect_resource(probe(secret, Some(token)), ISSUER)
                .await,
            Err(Error::InvalidClient)
        ));
    }
    assert_eq!(registry.read([1; 32], target()).await.unwrap().revision, 4);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM resource_registration_audit")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        5
    );
    db.store.close().await;
}
#[tokio::test]
async fn every_committed_authority_reduction_is_checked_without_read_audit_writes() {
    use darkhorse_domain::tokens::Error;
    for (statement, authentication_invalid) in [
        ("DELETE FROM principal_roles", false),
        ("DELETE FROM role_capabilities", false),
        (
            "DELETE FROM scope_capabilities; DELETE FROM resource_capabilities",
            false,
        ),
        ("DELETE FROM scope_capabilities", false),
        ("DELETE FROM client_scopes", false),
        (
            "DELETE FROM client_scopes; DELETE FROM client_resources",
            false,
        ),
        ("UPDATE capabilities SET retired=true", false),
        ("UPDATE access_tokens SET revoked=true", false),
        ("UPDATE browser_sessions SET revoked=true", false),
        (
            "UPDATE principals SET credential_epoch=credential_epoch+1,revision=revision+1",
            false,
        ),
        ("DELETE FROM oauth_consents", false),
        (
            "UPDATE oauth_clients SET active=false,revision=revision+1",
            false,
        ),
        (
            "UPDATE applications SET active=false,revision=revision+1",
            true,
        ),
        (
            "UPDATE resource_introspection SET active=false,revision=revision+1",
            true,
        ),
        (
            "UPDATE resource_introspection_secrets SET retired=true",
            true,
        ),
    ] {
        let (db, secret, token) = fixture().await;
        let cache = Arc::new(MemoryComputationCache::default());
        let cached = db.store.clone().with_computation_cache(cache.clone());
        let audit:i64=sqlx::query_scalar("SELECT (SELECT count(*) FROM token_audit)+(SELECT count(*) FROM resource_registration_audit)").fetch_one(&db.pool).await.unwrap();
        for store in [&db.store, &cached] {
            for _ in 0..3 {
                assert!(
                    store
                        .introspect_resource(probe(&secret, Some(token)), ISSUER)
                        .await
                        .unwrap()
                        .is_some(),
                    "before {statement}"
                );
            }
        }
        assert_eq!(cache.stores.load(Ordering::Relaxed), 1, "{statement}");
        assert_eq!(cache.hits.load(Ordering::Relaxed), 2, "{statement}");
        sqlx::raw_sql(statement).execute(&db.pool).await.unwrap();
        for store in [&db.store, &cached] {
            for _ in 0..3 {
                let result = store
                    .introspect_resource(probe(&secret, Some(token)), ISSUER)
                    .await;
                if authentication_invalid {
                    assert!(matches!(result, Err(Error::InvalidClient)), "{statement}");
                } else {
                    assert!(result.unwrap().is_none(), "{statement}");
                }
            }
        }
        assert_eq!(cache.hits.load(Ordering::Relaxed), 5, "{statement}");
        assert_eq!(sqlx::query_scalar::<_,i64>("SELECT (SELECT count(*) FROM token_audit)+(SELECT count(*) FROM resource_registration_audit)").fetch_one(&db.pool).await.unwrap(),audit);
        db.store.close().await;
    }
}
#[tokio::test]
async fn retired_capabilities_shrink_access_and_later_additions_cannot_expand_the_ceiling() {
    let (db, secret, token) = fixture().await;
    sqlx::query(
        "UPDATE capabilities SET retired=true WHERE id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let current = db
        .store
        .introspect_resource(probe(&secret, Some(token)), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        current.capabilities,
        std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()])
    );
    sqlx::raw_sql("INSERT INTO capabilities(id,permission_key,meaning) VALUES('00000000-0000-0000-0000-000000000072','extra','new permission'); INSERT INTO capability_applications VALUES('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000072'); INSERT INTO role_capabilities VALUES('00000000-0000-0000-0000-000000000080','00000000-0000-0000-0000-000000000072'); INSERT INTO resource_capabilities VALUES('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000030','00000000-0000-0000-0000-000000000072'); INSERT INTO scope_capabilities VALUES('00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000030','00000000-0000-0000-0000-000000000040','00000000-0000-0000-0000-000000000072');").execute(&db.pool).await.unwrap();
    let after = db
        .store
        .introspect_resource(probe(&secret, Some(token)), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after.capabilities, current.capabilities);
    db.store.close().await;
}
#[tokio::test]
async fn foreign_audiences_unknown_tokens_and_wrong_credentials_never_disclose_access() {
    use darkhorse_domain::tokens::Error;
    let (db, secret, token) = fixture().await;
    sqlx::raw_sql("INSERT INTO applications(id,name,owner_id,active) VALUES('00000000-0000-0000-0000-000000000011','Other','00000000-0000-0000-0000-000000000001',true); INSERT INTO protected_resources(id,application_id,name,audience) VALUES('00000000-0000-0000-0000-000000000031','00000000-0000-0000-0000-000000000011','Other API','urn:darkhorse:resource:00000000-0000-0000-0000-000000000031');").execute(&db.pool).await.unwrap();
    let other = Target {
        application: ApplicationId::from_u128(0x11).unwrap(),
        resource: ResourceId::from_u128(0x31).unwrap(),
    };
    let other_secret = registry(&db)
        .write(
            [1; 32],
            Command {
                target: other,
                change: Change::Register,
            },
        )
        .await
        .unwrap()
        .secret
        .unwrap();
    let mut foreign = probe(&other_secret, Some(token));
    foreign.resource = other.resource;
    assert!(
        db.store
            .introspect_resource(foreign, ISSUER)
            .await
            .unwrap()
            .is_none()
    );
    for digest in [None, Some([0; 32])] {
        assert!(
            db.store
                .introspect_resource(probe(&secret, digest), ISSUER)
                .await
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            db.store
                .introspect_resource(probe(&other_secret, digest), ISSUER)
                .await,
            Err(Error::InvalidClient)
        ));
    }
    assert!(
        db.store
            .introspect_resource(probe(&secret, Some(token)), "https://other.example")
            .await
            .unwrap()
            .is_none()
    );
    db.store.close().await;
    assert!(matches!(
        db.store
            .introspect_resource(probe(&secret, Some(token)), ISSUER)
            .await,
        Err(Error::Unavailable)
    ));
}
#[tokio::test]
async fn concurrent_permission_changes_and_resource_rotation_are_observed_after_commit() {
    use darkhorse_domain::tokens::Error;
    for secret_change in [false, true] {
        let (db, secret, token) = fixture().await;
        let mut writer = db.pool.begin().await.unwrap();
        let statement = if secret_change {
            "UPDATE resource_introspection_secrets SET retired=true"
        } else {
            "DELETE FROM role_capabilities WHERE capability_id='00000000-0000-0000-0000-000000000071'"
        };
        sqlx::query(statement).execute(&mut *writer).await.unwrap();
        let store = db.store.clone();
        let input = probe(&secret, Some(token));
        let check = tokio::spawn(async move { store.introspect_resource(input, ISSUER).await });
        let mut waiting = false;
        for _ in 0..100 {
            waiting=sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%security_state%FOR SHARE%')").fetch_one(&db.pool).await.unwrap();
            if waiting {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(waiting);
        writer.commit().await.unwrap();
        let result = check.await.unwrap();
        if secret_change {
            assert!(matches!(result, Err(Error::InvalidClient)));
        } else {
            assert_eq!(result.unwrap().unwrap().capabilities.len(), 1);
        }
        db.store.close().await;
    }
}
#[tokio::test]
async fn failed_registration_audit_rolls_back_and_concurrent_rotation_has_one_winner() {
    use darkhorse_domain::registration::RegistrationError;
    let (db, secret, token) = fixture().await;
    let registry = registry(&db);
    sqlx::raw_sql("CREATE FUNCTION reject_resource_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$; CREATE TRIGGER reject_resource_audit BEFORE INSERT ON resource_registration_audit FOR EACH ROW EXECUTE FUNCTION reject_resource_audit();").execute(&db.pool).await.unwrap();
    let rotate = Command {
        target: target(),
        change: Change::Rotate {
            revision: 0,
            overlap_seconds: 0,
        },
    };
    assert!(matches!(
        registry.write([1; 32], rotate).await,
        Err(RegistrationError::Unavailable)
    ));
    assert!(
        db.store
            .introspect_resource(probe(&secret, Some(token)), ISSUER)
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(registry.read([1; 32], target()).await.unwrap().revision, 0);
    sqlx::query("DROP TRIGGER reject_resource_audit ON resource_registration_audit")
        .execute(&db.pool)
        .await
        .unwrap();
    let (a, b) = tokio::join!(
        registry.write([1; 32], rotate),
        registry.write([1; 32], rotate)
    );
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
    let (good, bad) = if a.is_ok() { (a, b) } else { (b, a) };
    assert!(matches!(bad, Err(RegistrationError::Conflict)));
    let current = good.unwrap().secret.unwrap();
    assert!(
        db.store
            .introspect_resource(probe(&current, Some(token)), ISSUER)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        db.store
            .introspect_resource(probe(&secret, Some(token)), ISSUER)
            .await
            .is_err()
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM resource_registration_audit")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        2
    );
    db.store.close().await;
}

#[tokio::test]
async fn resource_registration_rechecks_live_administrator_session_and_target() {
    use darkhorse_domain::registration::RegistrationError as E;
    let (db, _) = setup().await;
    super::resource_tokens::policy(&db).await;
    registry(&db)
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Register,
            },
        )
        .await
        .unwrap();
    let command = Command {
        target: target(),
        change: Change::Rotate {
            revision: 0,
            overlap_seconds: 0,
        },
    };
    assert!(matches!(
        registry(&db).write([0; 32], command).await,
        Err(E::Unauthorized)
    ));
    let other = Target {
        application: ApplicationId::from_u128(0x11).unwrap(),
        ..target()
    };
    assert!(matches!(
        registry(&db)
            .write(
                [1; 32],
                Command {
                    target: other,
                    ..command
                }
            )
            .await,
        Err(E::NotFound)
    ));
    assert!(matches!(
        registry(&db).read([1; 32], other).await,
        Err(E::NotFound)
    ));
    let absent = Target {
        resource: ResourceId::from_u128(0x99).unwrap(),
        ..target()
    };
    assert!(matches!(
        registry(&db)
            .write(
                [1; 32],
                Command {
                    target: absent,
                    ..command
                }
            )
            .await,
        Err(E::NotFound)
    ));
    Store::preflight(&db.store, [1; 32], command).await.unwrap();
    super::insert_principal(&db, 2, true).await;
    sqlx::query("DELETE FROM platform_administrators WHERE principal_id='00000000-0000-0000-0000-000000000001'").execute(&db.pool).await.unwrap();
    let verifier = OsResourceEntropy.secret().unwrap().verifier;
    assert!(matches!(
        Store::execute(&db.store, [1; 32], command, Some(verifier)).await,
        Err(E::Forbidden)
    ));
    assert!(matches!(
        registry(&db).read([1; 32], target()).await,
        Err(E::Forbidden)
    ));
    sqlx::query(
        "INSERT INTO platform_administrators VALUES('00000000-0000-0000-0000-000000000001')",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    // Controlled authentication-age fixture in a disposable database.
    sqlx::query("ALTER TABLE browser_sessions DISABLE TRIGGER browser_session_transition")
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE browser_sessions SET created_ms=created_ms-300000,expires_ms=expires_ms-300000 WHERE digest=$1").bind([1u8;32].as_slice()).execute(&db.pool).await.unwrap();
    sqlx::query("ALTER TABLE browser_sessions ENABLE TRIGGER browser_session_transition")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(matches!(
        registry(&db).write([1; 32], command).await,
        Err(E::RecentAuthenticationRequired)
    ));
    assert_eq!(
        registry(&db)
            .read([1; 32], target())
            .await
            .unwrap()
            .revision,
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM resource_registration_audit")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        1
    );
    db.store.close().await;
}
#[tokio::test]
async fn resource_database_guards_prevent_rebinding_resurrection_and_audit_mutation() {
    let (db, _, _) = fixture().await;
    for statement in [
        "UPDATE resource_introspection SET application_id='00000000-0000-0000-0000-000000000011',revision=revision+1",
        "UPDATE resource_introspection SET resource_id='00000000-0000-0000-0000-000000000031',revision=revision+1",
        "UPDATE resource_introspection SET active=false",
        "DELETE FROM resource_introspection",
        "UPDATE resource_introspection_secrets SET verifier=decode(repeat('ee',32),'hex')",
        "UPDATE resource_introspection_secrets SET created_ms=created_ms+1",
        "UPDATE resource_introspection_secrets SET expires_ms=floor(extract(epoch FROM clock_timestamp())*1000)::bigint+400000",
        "DELETE FROM resource_introspection_secrets",
        "UPDATE resource_registration_audit SET revision=revision+1",
        "DELETE FROM resource_registration_audit",
        "UPDATE access_tokens SET credential_id=gen_random_uuid()",
    ] {
        assert!(
            sqlx::query(statement).execute(&db.pool).await.is_err(),
            "{statement}"
        );
    }
    registry(&db)
        .write(
            [1; 32],
            Command {
                target: target(),
                change: Change::Rotate {
                    revision: 0,
                    overlap_seconds: 0,
                },
            },
        )
        .await
        .unwrap();
    for statement in [
        "UPDATE resource_introspection_secrets SET expires_ms=NULL WHERE expires_ms IS NOT NULL",
        "UPDATE resource_introspection_secrets SET expires_ms=expires_ms+1 WHERE expires_ms IS NOT NULL",
    ] {
        assert!(sqlx::query(statement).execute(&db.pool).await.is_err());
    }
    sqlx::query("UPDATE resource_introspection_secrets SET retired=true")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(
        sqlx::query("UPDATE resource_introspection_secrets SET retired=false")
            .execute(&db.pool)
            .await
            .is_err()
    );
    db.store.close().await;
}
#[tokio::test]
async fn missing_authority_and_oversize_graph_fail_unavailable_without_truncated_access() {
    for statement in [
        "ALTER TABLE resource_capabilities RENAME COLUMN capability_id TO unavailable",
        "INSERT INTO capabilities(id,permission_key,meaning) SELECT lpad(to_hex(i),32,'0')::uuid,'extra-'||i,'test' FROM generate_series(1000,1254) AS i; INSERT INTO capability_applications SELECT '00000000-0000-0000-0000-000000000010',id FROM capabilities WHERE permission_key LIKE 'extra-%'; INSERT INTO resource_capabilities SELECT '00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000030',id FROM capabilities WHERE permission_key LIKE 'extra-%';",
        "INSERT INTO roles(id,name) SELECT lpad(to_hex(i),32,'0')::uuid,'extra' FROM generate_series(1000,1063) AS i; INSERT INTO role_applications SELECT '00000000-0000-0000-0000-000000000010',id FROM roles WHERE name='extra'; INSERT INTO principal_roles SELECT '00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000010',id FROM roles WHERE name='extra';",
    ] {
        let (db, secret, token) = fixture().await;
        sqlx::raw_sql(statement).execute(&db.pool).await.unwrap();
        assert!(matches!(
            db.store
                .introspect_resource(probe(&secret, Some(token)), ISSUER)
                .await,
            Err(darkhorse_domain::tokens::Error::Unavailable)
        ));
        db.store.close().await;
    }
}
#[tokio::test]
async fn a_resource_secret_expiring_while_a_token_read_waits_is_rejected() {
    let (db, secret, token) = fixture().await;
    sqlx::query("UPDATE resource_introspection_secrets SET expires_ms=floor(extract(epoch FROM clock_timestamp())*1000)::bigint+1500").execute(&db.pool).await.unwrap();
    let mut blocker = db.pool.begin().await.unwrap();
    sqlx::query("SELECT digest FROM authorization_codes FOR UPDATE")
        .fetch_all(&mut *blocker)
        .await
        .unwrap();
    let store = db.store.clone();
    let input = probe(&secret, Some(token));
    let check = tokio::spawn(async move { store.introspect_resource(input, ISSUER).await });
    let mut waiting = false;
    for _ in 0..100 {
        waiting=sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT * FROM authorization_codes%')").fetch_one(&db.pool).await.unwrap();
        if waiting {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(waiting);
    sqlx::query("SELECT pg_sleep(GREATEST(0,(expires_ms-floor(extract(epoch FROM clock_timestamp())*1000)::bigint)::double precision/1000)+0.02) FROM resource_introspection_secrets").execute(&db.pool).await.unwrap();
    blocker.rollback().await.unwrap();
    assert!(matches!(
        check.await.unwrap(),
        Err(darkhorse_domain::tokens::Error::InvalidClient)
    ));
    db.store.close().await;
}

#[tokio::test]
async fn expired_and_not_yet_valid_resource_tokens_never_authorize() {
    for offset in [-300001_i64, 300001] {
        let (db, secret, token) = fixture().await;
        // Move only the disposable token's clock fixture, then restore the immutable guard.
        sqlx::query("ALTER TABLE access_tokens DISABLE TRIGGER access_transition")
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE access_tokens SET created_ms=created_ms+$1,expires_ms=expires_ms+$1")
            .bind(offset)
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE access_tokens ENABLE TRIGGER access_transition")
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(
            db.store
                .introspect_resource(probe(&secret, Some(token)), ISSUER)
                .await
                .unwrap()
                .is_none()
        );
        db.store.close().await;
    }
}

#[tokio::test]
async fn bounded_projection_decodes_sparse_roles_at_capacity_without_expanding_the_ceiling() {
    let (db, secret, token) = fixture().await;
    sqlx::raw_sql("INSERT INTO capabilities(id,permission_key,meaning) SELECT lpad(to_hex(i),32,'0')::uuid,'bounded-'||i,'test' FROM generate_series(1000,1253) AS i;
        INSERT INTO capability_applications SELECT '00000000-0000-0000-0000-000000000010',id FROM capabilities WHERE permission_key LIKE 'bounded-%';
        INSERT INTO resource_capabilities SELECT '00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000030',id FROM capabilities WHERE permission_key LIKE 'bounded-%';
        INSERT INTO roles(id,name) SELECT lpad(to_hex(i),32,'0')::uuid,'sparse' FROM generate_series(2000,2062) AS i;
        INSERT INTO role_applications SELECT '00000000-0000-0000-0000-000000000010',id FROM roles WHERE name='sparse';
        INSERT INTO principal_roles SELECT '00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000010',id FROM roles WHERE name='sparse';
        INSERT INTO role_capabilities SELECT '00000000-0000-0000-0000-000000000080',id FROM capabilities WHERE permission_key LIKE 'bounded-%';")
        .execute(&db.pool).await.unwrap();
    // 256 live capabilities and 64 roles, including empty and unequal bindings.
    let result = db
        .store
        .introspect_resource(probe(&secret, Some(token)), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        result.capabilities,
        std::collections::BTreeSet::from([
            CapabilityId::from_u128(0x70).unwrap(),
            CapabilityId::from_u128(0x71).unwrap()
        ])
    );
    sqlx::query(
        "UPDATE capabilities SET retired=true WHERE id='00000000-0000-0000-0000-000000000071'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let result = db
        .store
        .introspect_resource(probe(&secret, Some(token)), ISSUER)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        result.capabilities,
        std::collections::BTreeSet::from([CapabilityId::from_u128(0x70).unwrap()])
    );
    sqlx::query("DELETE FROM principal_roles")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(
        db.store
            .introspect_resource(probe(&secret, Some(token)), ISSUER)
            .await
            .unwrap()
            .is_none()
    );
    db.store.close().await;
}
