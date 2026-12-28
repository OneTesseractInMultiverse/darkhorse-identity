use darkhorse_application::directory::DirectoryStore;
use darkhorse_application::{authentication::AuthenticationStore, email_verification::*};
use darkhorse_domain::{email_verification::Error, identity::EmailVerificationId};
fn material(n: u8) -> Material {
    Material {
        id: EmailVerificationId::from_u128(n.into()).unwrap(),
        seed: [n; 32],
        digest: [n; 32],
    }
}

// Each disposable database has only these two redeemers. Pause the first
// at its audit insert until the second is blocked by the first transaction.
pub(super) async fn release_audit_after_contention(
    db: &super::Database,
    mut gate: sqlx::Transaction<'_, sqlx::Postgres>,
) {
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate)
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let waiting: bool = sqlx::query_scalar(
                "WITH waiting AS (
                    SELECT pid, pg_blocking_pids(pid) AS blockers
                    FROM pg_stat_activity
                    WHERE datname=current_database() AND wait_event_type='Lock'
                 )
                 SELECT EXISTS (
                    SELECT FROM waiting winner JOIN waiting loser
                    ON winner.pid=ANY(loser.blockers)
                    WHERE $1=ANY(winner.blockers)
                 )",
            )
            .bind(gate_pid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
            if waiting {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both redemptions must contend before the audit insert can commit");
    gate.commit().await.unwrap();
}

#[tokio::test]
async fn email_proof_is_live_owner_bound_single_use_and_audited() {
    let db = super::oidc::fixture().await;
    assert!(!db.store.email_status([1; 32]).await.unwrap().verified);
    assert_eq!(
        db.store.request_verification([0; 32], material(3)).await,
        Err(Error::Unauthorized)
    );
    db.store
        .request_verification([1; 32], material(3))
        .await
        .unwrap();
    assert_eq!(
        db.store.request_verification([1; 32], material(4)).await,
        Err(Error::Throttled)
    );
    let job = db.store.claim_email().await.unwrap().unwrap();
    assert_eq!(job.email, "one@example.com");
    assert_eq!(job.attempt, 1);
    assert!(db.store.claim_email().await.unwrap().is_none());
    db.store
        .finish_email(job.id, job.attempt, DeliveryResult::Accepted)
        .await
        .unwrap();
    assert_eq!(
        db.store.verify_email([0; 32], [3; 32]).await,
        Err(Error::Unauthorized)
    );
    assert_eq!(
        db.store.verify_email([1; 32], [99; 32]).await,
        Err(Error::Invalid)
    );
    let mut gate = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE email_verification_audit IN SHARE MODE")
        .execute(&mut *gate)
        .await
        .unwrap();
    let (a, b, ()) = tokio::join!(
        db.store.verify_email([1; 32], [3; 32]),
        db.store.verify_email([1; 32], [3; 32]),
        release_audit_after_contention(&db, gate)
    );
    assert!(matches!(
        (a, b),
        (Ok(()), Err(Error::Invalid)) | (Err(Error::Invalid), Ok(()))
    ));
    assert!(db.store.email_status([1; 32]).await.unwrap().verified);
    assert_eq!(
        db.store.verify_email([1; 32], [3; 32]).await,
        Err(Error::Invalid)
    );
    let events: Vec<String> =
        sqlx::query_scalar("SELECT event FROM email_verification_audit ORDER BY id")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(events, ["requested", "accepted", "verified"]);
    let verified: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM email_verifications v
         JOIN principals p ON p.id=v.principal_id
         JOIN email_verification_audit a ON a.principal_id=p.id AND a.verification_id=v.id
         WHERE p.id=$1 AND v.id=$2 AND v.consumed AND v.seed IS NULL
           AND p.revision=1 AND p.credential_epoch=0 AND a.event='verified'
           AND a.actor_session_id=v.actor_session_id AND a.occurred_ms=p.email_verified_ms",
    )
    .bind(uuid::Uuid::from_u128(1))
    .bind(uuid::Uuid::from_u128(3))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(verified, 1);
    sqlx::query("UPDATE principals SET email='new@example.com',revision=revision+1")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(!db.store.email_status([1; 32]).await.unwrap().verified);
    db.store.close().await;
}
#[tokio::test]
async fn changed_epoch_wrong_owner_or_changed_email_cannot_redeem_and_delivery_is_cancelled() {
    for change in ["epoch", "email", "inactive", "owner"] {
        let db = super::oidc::fixture().await;
        db.store
            .request_verification([1; 32], material(3))
            .await
            .unwrap();
        super::insert_principal(&db, 2, true).await;
        if change == "epoch" {
            sqlx::query("UPDATE principals SET credential_epoch=credential_epoch+1,revision=revision+1 WHERE id=$1").bind(uuid::Uuid::from_u128(1)).execute(&db.pool).await.unwrap();
        }
        if change == "email" {
            sqlx::query(
                "UPDATE principals SET email='changed@example.com',revision=revision+1 WHERE id=$1",
            )
            .bind(uuid::Uuid::from_u128(1))
            .execute(&db.pool)
            .await
            .unwrap();
            sqlx::query(
                "UPDATE principals SET email='one@example.com',revision=revision+1 WHERE id=$1",
            )
            .bind(uuid::Uuid::from_u128(1))
            .execute(&db.pool)
            .await
            .unwrap();
        }
        if change == "inactive" {
            db.store
                .change(
                    super::id(1),
                    0,
                    darkhorse_domain::directory::AccountAction::SetStatus(
                        darkhorse_domain::AccountStatus::Inactive,
                    ),
                )
                .await
                .unwrap();
        }
        let actor = if change == "owner" {
            let c = db
                .store
                .candidate("person2@example.com")
                .await
                .unwrap()
                .unwrap();
            db.store.establish(&c, [2; 32], None).await.unwrap();
            [2; 32]
        } else {
            [1; 32]
        };
        assert!(db.store.verify_email(actor, [3; 32]).await.is_err());
        if change != "owner" {
            assert!(db.store.claim_email().await.unwrap().is_none());
        }
        db.store.close().await;
    }
}
#[tokio::test]
async fn audit_failure_rolls_back_proof_confirmation_and_delivery_acknowledgement() {
    let db = super::oidc::fixture().await;
    sqlx::raw_sql("CREATE FUNCTION reject_email_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END; $$; CREATE TRIGGER reject_email_audit BEFORE INSERT ON email_verification_audit FOR EACH ROW EXECUTE FUNCTION reject_email_audit();").execute(&db.pool).await.unwrap();
    assert_eq!(
        db.store.request_verification([1; 32], material(3)).await,
        Err(Error::Unavailable)
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM email_verifications")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        0
    );
    sqlx::query("DROP TRIGGER reject_email_audit ON email_verification_audit")
        .execute(&db.pool)
        .await
        .unwrap();
    db.store
        .request_verification([1; 32], material(3))
        .await
        .unwrap();
    let job = db.store.claim_email().await.unwrap().unwrap();
    sqlx::query("CREATE TRIGGER reject_email_audit BEFORE INSERT ON email_verification_audit FOR EACH ROW EXECUTE FUNCTION reject_email_audit()").execute(&db.pool).await.unwrap();
    assert_eq!(
        db.store.verify_email([1; 32], [3; 32]).await,
        Err(Error::Unavailable)
    );
    assert!(!db.store.email_status([1; 32]).await.unwrap().verified);
    assert_eq!(
        db.store
            .finish_email(job.id, job.attempt, DeliveryResult::Accepted)
            .await,
        Err(Error::Unavailable)
    );
    let current: (String, bool, bool) =
        sqlx::query_as("SELECT delivery_state,consumed,seed IS NOT NULL FROM email_verifications")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(current, ("queued".into(), false, true));
    db.store.close().await;
}
#[tokio::test]
async fn queued_jobs_use_exclusive_leases_stale_ack_fencing_and_bounded_retry() {
    let db = super::oidc::fixture().await;
    db.store
        .request_verification([1; 32], material(3))
        .await
        .unwrap();
    let (left, right) = tokio::join!(db.store.claim_email(), db.store.claim_email());
    assert_eq!(
        usize::from(left.unwrap().is_some()) + usize::from(right.unwrap().is_some()),
        1
    );
    for attempt in 1..=5 {
        db.store
            .finish_email(material(3).id, attempt, DeliveryResult::Retry)
            .await
            .unwrap();
        assert!(db.store.claim_email().await.unwrap().is_none());
        if attempt < 5 {
            sqlx::query("UPDATE email_verifications SET next_ms=created_ms")
                .execute(&db.pool)
                .await
                .unwrap();
            let job = db.store.claim_email().await.unwrap().unwrap();
            assert_eq!(job.attempt, attempt + 1);
            db.store
                .finish_email(job.id, attempt, DeliveryResult::Accepted)
                .await
                .unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT delivery_state FROM email_verifications")
                    .fetch_one(&db.pool)
                    .await
                    .unwrap(),
                "queued"
            );
        }
    }
    let final_state: (String, bool) =
        sqlx::query_as("SELECT delivery_state,seed IS NULL FROM email_verifications")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(final_state, ("failed".into(), true));
    db.store.close().await;
}
#[tokio::test]
async fn deployment_key_and_origin_binding_is_immutable() {
    let db = super::oidc::fixture().await;
    db.store
        .bind_email_delivery("https://identity.example.com", [1; 32])
        .await
        .unwrap();
    db.store
        .bind_email_delivery("https://identity.example.com", [1; 32])
        .await
        .unwrap();
    assert!(
        db.store
            .bind_email_delivery("https://other.example.com", [1; 32])
            .await
            .is_err()
    );
    assert!(
        db.store
            .bind_email_delivery("https://identity.example.com", [2; 32])
            .await
            .is_err()
    );
    for sql in [
        "DELETE FROM email_delivery_state",
        "UPDATE email_delivery_state SET origin='https://other.example.com'",
        "UPDATE email_verification_audit SET event='verified'",
    ] {
        // The audit mutation requires an existing row for its row trigger.
        if sql.contains("audit") {
            db.store
                .request_verification([1; 32], material(3))
                .await
                .unwrap();
        }
        assert!(sqlx::query(sql).execute(&db.pool).await.is_err());
    }
    db.store.close().await;
}
async fn expired_fixture(db: &super::Database) {
    sqlx::query("INSERT INTO email_verifications(principal_id,id,actor_session_id,email,credential_epoch,digest,seed,created_ms,expires_ms,next_ms) SELECT p.id,$1,s.public_id,p.email,p.credential_epoch,$2,$3,n-900001,n-1,n-900001 FROM principals p JOIN browser_sessions s ON s.principal_id=p.id CROSS JOIN (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS n) t WHERE s.digest=$4")
        .bind(uuid::Uuid::from_u128(3)).bind([3u8;32].as_slice()).bind([3u8;32].as_slice()).bind([1u8;32].as_slice()).execute(&db.pool).await.unwrap();
}
#[tokio::test]
async fn expired_replaced_and_terminal_proofs_cannot_be_revived() {
    let db = super::oidc::fixture().await;
    expired_fixture(&db).await;
    assert_eq!(
        db.store.verify_email([1; 32], [3; 32]).await,
        Err(Error::Invalid)
    );
    assert!(db.store.claim_email().await.unwrap().is_none());
    db.store
        .request_verification([1; 32], material(4))
        .await
        .unwrap();
    assert_eq!(
        db.store.verify_email([1; 32], [3; 32]).await,
        Err(Error::Invalid)
    );
    db.store
        .finish_email(material(3).id, 1, DeliveryResult::Accepted)
        .await
        .unwrap();
    let job = db.store.claim_email().await.unwrap().unwrap();
    assert_eq!(job.id, material(4).id);
    for query in [
        "UPDATE email_verifications SET expires_ms=expires_ms+1",
        "UPDATE email_verifications SET digest=repeat('x',32)::bytea",
        "UPDATE email_verifications SET email='other@example.com'",
        "DELETE FROM email_verifications",
    ] {
        assert!(sqlx::query(query).execute(&db.pool).await.is_err());
    }
    db.store
        .finish_email(job.id, job.attempt, DeliveryResult::Rejected)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT delivery_state FROM email_verifications")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        "failed"
    );
    db.store.verify_email([1; 32], [4; 32]).await.unwrap();
    assert!(
        sqlx::query("UPDATE email_verifications SET consumed=false")
            .execute(&db.pool)
            .await
            .is_err()
    );
    db.store
        .request_verification([1; 32], material(5))
        .await
        .unwrap();
    assert!(db.store.claim_email().await.unwrap().is_none());
    db.store.close().await;
    assert_eq!(
        db.store.email_status([1; 32]).await,
        Err(Error::Unavailable)
    );
    assert!(db.store.claim_email().await.is_err());
    assert!(
        db.store
            .finish_email(material(3).id, 1, DeliveryResult::Accepted)
            .await
            .is_err()
    );
}
#[tokio::test]
async fn persistent_daily_budget_survives_process_state_and_blocks_parallel_resends() {
    let db = super::oidc::fixture().await;
    sqlx::query("INSERT INTO email_verification_audit(principal_id,verification_id,event,occurred_ms) SELECT p.id,$1,'requested',floor(extract(epoch FROM clock_timestamp())*1000)::bigint-900001 FROM principals p CROSS JOIN generate_series(1,5)").bind(uuid::Uuid::from_u128(3)).execute(&db.pool).await.unwrap();
    assert_eq!(
        db.store.request_verification([1; 32], material(3)).await,
        Err(Error::Throttled)
    );
    assert!(db.store.claim_email().await.unwrap().is_none());
    db.store.close().await;
    let db = super::oidc::fixture().await;
    let (a, b) = tokio::join!(
        db.store.request_verification([1; 32], material(3)),
        db.store.request_verification([1; 32], material(4))
    );
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
    db.store.close().await;
}
#[tokio::test]
async fn queued_language_survives_preference_changes_retries_and_worker_replacement() {
    use darkhorse_domain::localization::Locale;
    for (saved, fallback, expected) in [
        (None, Locale::Spanish, Locale::Spanish),
        (Some("en"), Locale::Spanish, Locale::English),
        (Some("es"), Locale::English, Locale::Spanish),
    ] {
        let db = super::oidc::fixture().await;
        sqlx::query("UPDATE principals SET preferred_locale=$1,revision=revision+1")
            .bind(saved)
            .execute(&db.pool)
            .await
            .unwrap();
        let store = db.store.clone().with_default_locale(fallback);
        store
            .request_verification([1; 32], material(3))
            .await
            .unwrap();
        let sizes: (i32,i32) = sqlx::query_as("SELECT pg_column_size(delivery_locale),pg_column_size(template_version) FROM email_verifications").fetch_one(&db.pool).await.unwrap();
        assert_eq!(sizes, (3, 2));
        let first = store.claim_email().await.unwrap().unwrap();
        assert_eq!(first.locale, expected);
        assert_eq!(first.template_version, 1);
        assert_eq!(first.expires_ms - first.created_ms, 900_000);
        store
            .finish_email(first.id, first.attempt, DeliveryResult::Retry)
            .await
            .unwrap();
        sqlx::query("UPDATE principals SET preferred_locale='en',revision=revision+1")
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE email_verifications SET next_ms=created_ms")
            .execute(&db.pool)
            .await
            .unwrap();
        let second = db.store.claim_email().await.unwrap().unwrap();
        assert_eq!(second.locale, first.locale);
        assert_eq!(second.template_version, first.template_version);
        assert_eq!(second.seed, first.seed);
        assert_eq!(second.created_ms, first.created_ms);
        assert_eq!(second.expires_ms, first.expires_ms);
        assert_eq!(second.attempt, 2);
        assert!(sqlx::query("UPDATE email_verifications SET delivery_locale=CASE WHEN delivery_locale='en' THEN 'es' ELSE 'en' END").execute(&db.pool).await.is_err());
        assert!(
            sqlx::query("UPDATE email_verifications SET template_version=0,delivery_locale='en'")
                .execute(&db.pool)
                .await
                .is_err()
        );
        db.pool.close().await;
    }
}
#[tokio::test]
async fn version_32_queues_upgrade_with_the_legacy_template_and_same_proofs() {
    use darkhorse_application::{bootstrap::BootstrapStore, invitations::InvitationQueue};
    use darkhorse_domain::localization::Locale;
    let db = super::Database::at_version(32).await;
    db.store
        .bootstrap(super::administrator(1, "one@example.com"))
        .await
        .unwrap();
    let candidate = db
        .store
        .candidate("one@example.com")
        .await
        .unwrap()
        .unwrap();
    db.store.establish(&candidate, [1; 32], None).await.unwrap();
    sqlx::query("INSERT INTO email_verifications(principal_id,id,actor_session_id,email,credential_epoch,digest,seed,created_ms,expires_ms,next_ms) SELECT s.principal_id,$1,s.public_id,'one@example.com',s.credential_epoch,$2,$3,s.created_ms,s.created_ms+900000,s.created_ms FROM browser_sessions s WHERE s.digest=$4")
        .bind(uuid::Uuid::from_u128(3)).bind([3_u8;32].as_slice()).bind([4_u8;32].as_slice()).bind([1_u8;32].as_slice()).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO invitations(id,email,issuer_id,issuer_credential_id,issuer_epoch,digest,seed,created_ms,expires_ms,next_ms) SELECT $1,'new@example.com',s.principal_id,s.credential_id,s.credential_epoch,$2,$3,s.created_ms,s.created_ms+86400000,s.created_ms FROM browser_sessions s WHERE s.digest=$4")
        .bind(uuid::Uuid::from_u128(5)).bind([5_u8;32].as_slice()).bind([6_u8;32].as_slice()).bind([1_u8;32].as_slice()).execute(&db.pool).await.unwrap();
    db.store.migrate().await.unwrap();
    let store = db.store.clone().with_default_locale(Locale::Spanish);
    let email = store.claim_email().await.unwrap().unwrap();
    let invitation = store.claim_invitation().await.unwrap().unwrap();
    assert_eq!(
        (email.locale, email.template_version, email.seed),
        (Locale::English, 0, [4; 32])
    );
    assert_eq!(
        (
            invitation.locale,
            invitation.template_version,
            invitation.seed
        ),
        (Locale::English, 0, [6; 32])
    );
    assert_eq!(email.expires_ms - email.created_ms, 900000);
    assert_eq!(invitation.expires_ms - invitation.created_ms, 86400000);
    db.pool.close().await;
}
