use super::{receiver_fixture::Receiver, *};
use crate::relying_party_sessions::exchange_for;
use darkhorse_adapters::{
    logout::{configuration, sender::HttpsSender},
    signing::{configuration::WrapKey, crypto},
};
use darkhorse_application::{
    logout::{
        LogoutSigner,
        delivery::{Sender, deliver_next},
    },
    signing::SigningStore,
};
use envbind::{Environment, EnvironmentError};
use serde_json::json;

struct Network {
    origin: String,
    ca: String,
}
impl Environment for Network {
    fn get(&self, key: &str) -> Result<Option<String>, EnvironmentError> {
        Ok(match key {
            "DARKHORSE_LOGOUT_PRIVATE_DESTINATIONS" => {
                Some(json!({ self.origin.clone(): ["127.0.0.1", "::1"] }).to_string())
            }
            "DARKHORSE_LOGOUT_CA_PEM" => Some(self.ca.clone()),
            _ => None,
        })
    }
}
async fn publish(db: &Database, receiver: &mut Receiver) {
    let keys: Vec<_> = db
        .store
        .published(ISSUER)
        .await
        .unwrap()
        .into_iter()
        .map(|key| json!({"kid":key.kid,"n":key.n,"e":key.e,"kty":"RSA","alg":"RS256","use":"sig"}))
        .collect();
    receiver.command(json!({"command":"publish", "keys":keys}));
}
pub(super) async fn second_application(db: &Database) {
    sqlx::raw_sql("INSERT INTO applications(id,name,owner_id,active) VALUES('00000000-0000-0000-0000-000000000011','Second app','00000000-0000-0000-0000-000000000001',true); INSERT INTO oauth_clients(id,application_id,name,active) VALUES('00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000011','Second client',true); INSERT INTO client_redirects VALUES('00000000-0000-0000-0000-000000000021','https://client.example/callback?fixed=1');").execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO oauth_client_secrets(id,client_id,verifier,created_ms) VALUES('00000000-0000-0000-0000-000000000061','00000000-0000-0000-0000-000000000021',$1,0)").bind([10u8;32].as_slice()).execute(&db.pool).await.unwrap();
}
fn bind(receiver: &mut Receiver, client: u128, subject: u128, id: &str, token: &str) -> bool {
    receiver.command(json!({"command":"bind","path":format!("/{client}"),"subject":Uuid::from_u128(subject).to_string(),"nonce":"nonce","id":id,"token":token})).as_bool().unwrap()
}
async fn due(db: &Database) {
    sqlx::query("UPDATE logout_deliveries SET next_ms=created_ms WHERE state='queued'")
        .execute(&db.pool)
        .await
        .unwrap();
}
async fn queued(db: &Database) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM logout_deliveries WHERE state='queued'")
        .fetch_one(&db.pool)
        .await
        .unwrap()
}

async fn configure_receivers(db: &Database, receiver: &mut Receiver) -> HttpsSender {
    second_application(db).await;
    publish(db, receiver).await;
    for client in [32, 33] {
        receiver.configure(ISSUER, client);
    }
    for (application, client) in [(16, 32), (17, 33)] {
        db.store
            .configure_logout(
                [1; 32],
                Target {
                    application: ApplicationId::from_u128(application).unwrap(),
                    client: ClientId::from_u128(client).unwrap(),
                },
                config(0, Some(&format!("{}/{client}", receiver.origin))),
            )
            .await
            .unwrap();
    }
    sender_for(receiver)
}

fn sender_for(receiver: &Receiver) -> HttpsSender {
    HttpsSender::new(
        configuration::load(Network {
            origin: receiver.origin.clone(),
            ca: receiver.ca.clone(),
        })
        .unwrap(),
    )
}

#[tokio::test]
async fn durable_logout_reaches_two_receivers_with_replay_restart_rotation_and_lost_acknowledgment()
{
    let mut receiver = Receiver::start();
    let (db, signer) = setup().await;
    let sender = configure_receivers(&db, &mut receiver).await;
    let first = exchange_for(&db, &signer, 1, 3, 32).await.id_token.unwrap();
    let second = exchange_for(&db, &signer, 1, 4, 33).await.id_token.unwrap();
    assert!(bind(&mut receiver, 32, 1, "old-a", &first));
    assert!(bind(&mut receiver, 32, 1, "old-tab", &first));
    assert!(bind(&mut receiver, 33, 1, "old-b", &second));
    let candidate = db
        .store
        .candidate("one@example.com")
        .await
        .unwrap()
        .unwrap();
    db.store.establish(&candidate, [2; 32], None).await.unwrap();
    let newer = exchange_for(&db, &signer, 2, 5, 32).await.id_token.unwrap();
    assert!(bind(&mut receiver, 32, 1, "newer", &newer));
    crate::insert_principal(&db, 2, true).await;
    let other = db
        .store
        .candidate("person2@example.com")
        .await
        .unwrap()
        .unwrap();
    db.store.establish(&other, [3; 32], None).await.unwrap();
    let unrelated = exchange_for(&db, &signer, 3, 6, 32).await.id_token.unwrap();
    assert!(bind(&mut receiver, 32, 2, "unrelated", &unrelated));
    assert_eq!(receiver.command(json!({"command":"jwks-requests"})), 1);
    receiver.command(json!({"command":"unavailable","value":true}));
    db.store.logout([1; 32]).await.unwrap();
    for _ in 0..2 {
        assert!(deliver_next(&db.store, &signer, &sender).await.unwrap());
    }
    assert_eq!(queued(&db).await, 2);
    assert!(db.store.session([1; 32]).await.is_err());
    receiver.sessions(&["newer", "old-a", "old-b", "old-tab", "unrelated"]);
    receiver.command(json!({"command":"unavailable","value":false}));
    due(&db).await;

    let attempt = db.store.claim().await.unwrap().unwrap();
    let original_jti = attempt.claims.token;
    let wrong_client = if attempt.claims.client.as_u128() == 32 {
        33
    } else {
        32
    };
    let token = signer
        .sign_logout(attempt.key, attempt.claims)
        .await
        .unwrap();
    assert_eq!(
        sender
            .send(&format!("{}/{wrong_client}", receiver.origin), &token)
            .await,
        DeliveryResult::Rejected
    );
    receiver.sessions(&["newer", "old-a", "old-b", "old-tab", "unrelated"]);
    receiver.command(json!({"command":"lose-reply"}));
    let result = sender.send(&attempt.destination, &token).await;
    assert_eq!(result, DeliveryResult::Retry);
    db.store
        .finish(attempt.id, attempt.attempt, result)
        .await
        .unwrap();
    receiver.command(json!({"command":"restart"}));
    assert_eq!(
        sender.send(&attempt.destination, &token).await,
        DeliveryResult::Accepted
    );
    assert!(deliver_next(&db.store, &signer, &sender).await.unwrap());
    receiver.sessions(&["newer", "unrelated"]);
    assert!(!bind(&mut receiver, 32, 1, "late-callback", &first));
    assert!(!bind(&mut receiver, 33, 1, "late-callback-other", &second));

    // Publish to HTTPS, without injecting keys into the receiver's existing cache.
    let wrap = WrapKey::from_hex(&"12".repeat(32)).unwrap();
    let key = crypto::generate(ISSUER, &wrap).unwrap();
    let kid = key.public.kid.clone();
    db.store
        .stage(ISSUER, wrap.fingerprint(), 2, key)
        .await
        .unwrap();
    publish(&db, &mut receiver).await;
    sqlx::raw_sql("ALTER TABLE signing_keys DISABLE TRIGGER signing_transition; UPDATE signing_keys SET created_ms=created_ms-60001 WHERE phase='staged'; ALTER TABLE signing_keys ENABLE TRIGGER signing_transition;").execute(&db.pool).await.unwrap();
    db.store.activate(ISSUER, &kid, 3).await.unwrap();
    assert_eq!(
        sender.send(&attempt.destination, &token).await,
        DeliveryResult::Accepted
    );
    due(&db).await;
    let independent = PostgresStore::from_pool(
        PgPool::connect_with((*db.pool.connect_options()).clone())
            .await
            .unwrap(),
    );
    let retry = independent.claim().await.unwrap().unwrap();
    assert_eq!(retry.key.public.kid, kid);
    assert_ne!(retry.claims.token, original_jti);
    let retry_token = signer.sign_logout(retry.key, retry.claims).await.unwrap();
    receiver.refresh_window().await;
    receiver.command(json!({"command":"jwks-unavailable","value":true}));
    assert_eq!(
        sender.send(&retry.destination, &retry_token).await,
        DeliveryResult::Retry
    );
    assert_eq!(receiver.command(json!({"command":"jwks-requests"})), 2);
    receiver.sessions(&["newer", "unrelated"]);
    // A fresh cached overlapping key still validates while JWKS is unavailable.
    assert_eq!(
        sender.send(&attempt.destination, &token).await,
        DeliveryResult::Accepted
    );
    assert_eq!(
        sender.send(&retry.destination, &retry_token).await,
        DeliveryResult::Retry
    );
    assert_eq!(receiver.command(json!({"command":"jwks-requests"})), 2);
    receiver.command(json!({"command":"jwks-unavailable","value":false}));
    receiver.refresh_window().await;
    let result = sender.send(&retry.destination, &retry_token).await;
    assert_eq!(result, DeliveryResult::Accepted);
    assert_eq!(receiver.command(json!({"command":"jwks-requests"})), 3);
    independent
        .finish(retry.id, retry.attempt, result)
        .await
        .unwrap();
    assert!(!deliver_next(&independent, &signer, &sender).await.unwrap());
    assert_eq!(queued(&db).await, 0);
    receiver.sessions(&["newer", "unrelated"]);
    assert!(db.store.session([2; 32]).await.is_ok());
    assert!(db.store.session([3; 32]).await.is_ok());
    independent.close().await;
    db.store.close().await;
}

// Fixture-only replacement reuses the inert verifier from setup. The real
// revocation trigger must observe the old epoch.
async fn replace_with_overlapping_logout(db: &Database) {
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::raw_sql(
        r#"
        SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
        UPDATE credentials SET revoked=true
          WHERE id='00000000-0000-0000-0000-000000000065' AND NOT revoked;
        INSERT INTO credentials(id,principal_id,kind)
          SELECT '00000000-0000-0000-0000-0000000000c8',principal_id,kind
          FROM credentials WHERE id='00000000-0000-0000-0000-000000000065';
        INSERT INTO password_credentials(credential_id,verifier)
          SELECT '00000000-0000-0000-0000-0000000000c8',verifier
          FROM password_credentials WHERE credential_id='00000000-0000-0000-0000-000000000065';
        UPDATE principals SET credential_epoch=credential_epoch+1,revision=revision+1
          WHERE id='00000000-0000-0000-0000-000000000001' AND credential_epoch=0;
        -- Keep source times distinct even when both writes land in one millisecond.
        INSERT INTO logout_account_intents(principal_id,credential_epoch,created_ms)
          SELECT principal_id,0,created_ms+1 FROM credential_logout_events;
        "#,
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn assert_old_access_denied(db: &Database, digests: [[u8; 32]; 2]) {
    assert_eq!(
        db.store.session([1; 32]).await,
        Err(darkhorse_application::authentication::AuthError::Denied)
    );
    for digest in digests {
        assert!(matches!(
            db.store.userinfo(digest, ISSUER).await,
            Err(darkhorse_domain::tokens::Error::InvalidToken)
        ));
    }
}

async fn assert_original_logout_snapshot(db: &Database, retried: Uuid) {
    let (ordering, created): (i64, i64) = sqlx::query_as(
        "SELECT e.ordering,e.created_ms FROM credential_logout_events e
         JOIN logout_credential_intents c ON c.id=e.ordering
         JOIN logout_account_intents a USING (principal_id,credential_epoch)
         WHERE e.credential_epoch=0 AND e.ordering<a.id AND e.created_ms<a.created_ms
           AND c.expanded AND a.expanded",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let intents: Vec<(i64, i64, bool)> =
        sqlx::query_as("SELECT destination_order,created_ms,expanded FROM logout_intents")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(intents, [(ordering, created, true)]);
    let deliveries: Vec<(Uuid, i64, i16, bool)> = sqlx::query_as(
        "SELECT client_id,created_ms,attempts,state='delivered'
         FROM logout_deliveries ORDER BY client_id",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        deliveries,
        [32, 33].map(|id| {
            let client = Uuid::from_u128(id);
            (client, created, if client == retried { 2 } else { 1 }, true)
        })
    );
}

#[tokio::test]
async fn overlapping_credential_and_account_logout_share_one_intent_for_two_receivers() {
    let mut receiver = Receiver::start();
    let (db, signer) = setup().await;
    let sender = configure_receivers(&db, &mut receiver).await;
    let first = exchange_for(&db, &signer, 1, 3, 32).await;
    let second = exchange_for(&db, &signer, 1, 4, 33).await;
    let old_a = first.id_token.as_deref().unwrap();
    let old_b = second.id_token.as_deref().unwrap();
    assert!(bind(&mut receiver, 32, 1, "old-a", old_a));
    assert!(bind(&mut receiver, 33, 1, "old-b", old_b));
    let old_access = [&first.access, &second.access]
        .map(|token| material::digest(token, material::Purpose::Access).unwrap());
    for digest in old_access {
        assert_eq!(
            db.store.userinfo(digest, ISSUER).await.unwrap().subject,
            id(1)
        );
    }

    // Keep the original owner as the sole eligible administrator.
    crate::insert_principal(&db, 2, false).await;
    crate::insert_password(&db, 2).await;
    let other = db
        .store
        .candidate("person2@example.com")
        .await
        .unwrap()
        .unwrap();
    db.store.establish(&other, [3; 32], None).await.unwrap();
    let unrelated = exchange_for(&db, &signer, 3, 5, 33).await.id_token.unwrap();
    assert!(bind(&mut receiver, 33, 2, "unrelated", &unrelated));

    replace_with_overlapping_logout(&db).await;
    assert_old_access_denied(&db, old_access).await;
    let current = db
        .store
        .candidate("one@example.com")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.epoch, 1);
    assert_eq!(current.credential.as_u128(), 200);
    db.store.establish(&current, [2; 32], None).await.unwrap();
    let newer = exchange_for(&db, &signer, 2, 6, 32).await.id_token.unwrap();
    assert!(bind(&mut receiver, 32, 1, "newer", &newer));
    receiver.sessions(&["newer", "old-a", "old-b", "unrelated"]);

    // The receiver commits one logout but the sender loses its acknowledgement.
    receiver.command(json!({"command":"lose-reply"}));
    assert!(deliver_next(&db.store, &signer, &sender).await.unwrap());
    assert_eq!(queued(&db).await, 2);
    let retried: Uuid =
        sqlx::query_scalar("SELECT client_id FROM logout_deliveries WHERE attempts=1")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let pending = match retried.as_u128() {
        32 => "old-b",
        33 => "old-a",
        _ => panic!("delivery selected an unrelated client"),
    };
    receiver.command(json!({"command":"restart"}));
    receiver.sessions(&["newer", pending, "unrelated"]);
    assert_old_access_denied(&db, old_access).await;

    // Both due deliveries are now eligible for independent workers.
    due(&db).await;
    let independent = PostgresStore::from_pool(
        PgPool::connect_with((*db.pool.connect_options()).clone())
            .await
            .unwrap(),
    );
    let (a, b) = tokio::join!(
        deliver_next(&db.store, &signer, &sender),
        deliver_next(&independent, &signer, &sender)
    );
    assert!(a.unwrap() && b.unwrap());
    assert!(!deliver_next(&independent, &signer, &sender).await.unwrap());
    assert_original_logout_snapshot(&db, retried).await;
    receiver.sessions(&["newer", "unrelated"]);
    assert!(!bind(&mut receiver, 32, 1, "late-a", old_a));
    assert!(!bind(&mut receiver, 33, 1, "late-b", old_b));
    assert_old_access_denied(&db, old_access).await;
    assert_eq!(db.store.session([2; 32]).await.unwrap().principal, id(1));
    assert_eq!(db.store.session([3; 32]).await.unwrap().principal, id(2));
    independent.close().await;
    db.store.close().await;
}

#[tokio::test]
async fn destination_change_after_lost_reply_cancels_the_retry_and_applies_to_future_logouts() {
    let mut receiver = Receiver::start();
    let (db, signer) = setup().await;
    publish(&db, &mut receiver).await;
    receiver.configure(ISSUER, 32);
    receiver.configure_at(ISSUER, 32, "/replacement");
    let sender = sender_for(&receiver);
    let original = format!("{}/32", receiver.origin);
    let replacement = format!("{}/replacement", receiver.origin);
    db.store
        .configure_logout([1; 32], target(), config(0, Some(&original)))
        .await
        .unwrap();
    let first = exchange_for(&db, &signer, 1, 3, 32).await.id_token.unwrap();
    assert!(bind(&mut receiver, 32, 1, "original", &first));
    let candidate = db
        .store
        .candidate("one@example.com")
        .await
        .unwrap()
        .unwrap();
    db.store.establish(&candidate, [2; 32], None).await.unwrap();
    let next = exchange_for(&db, &signer, 2, 4, 32).await.id_token.unwrap();
    assert!(bind(&mut receiver, 32, 1, "newer", &next));
    receiver.sessions(&["newer", "original"]);

    db.store.logout([1; 32]).await.unwrap();
    receiver.command(json!({"command":"lose-reply"}));
    assert!(deliver_next(&db.store, &signer, &sender).await.unwrap());
    receiver.sessions(&["newer"]);
    let pending = db
        .store
        .logout_configuration([2; 32], target())
        .await
        .unwrap();
    assert_eq!(pending.deliveries.len(), 1);
    let old = &pending.deliveries[0];
    assert_eq!(old.state, "queued");
    assert_eq!(old.attempts, 1);

    // Only the still-live administrator session can replace the registration.
    assert!(matches!(
        db.store
            .configure_logout([1; 32], target(), config(1, Some(&replacement)))
            .await,
        Err(RegistrationError::Unauthorized)
    ));
    let changed = db
        .store
        .configure_logout([2; 32], target(), config(1, Some(&replacement)))
        .await
        .unwrap();
    assert_eq!(changed.revision, 2);
    due(&db).await;
    assert!(!deliver_next(&db.store, &signer, &sender).await.unwrap());
    // A late completion cannot overwrite the cancellation.
    db.store
        .finish(old.id, old.attempts, DeliveryResult::Accepted)
        .await
        .unwrap();
    let status = db
        .store
        .logout_configuration([2; 32], target())
        .await
        .unwrap();
    assert_eq!(status.deliveries.len(), 1);
    let cancelled = &status.deliveries[0];
    assert_eq!(cancelled.id, old.id);
    assert_eq!(cancelled.created_ms, old.created_ms);
    assert_eq!(cancelled.attempts, 1);
    assert_eq!(cancelled.state, "cancelled");
    let audit: Vec<(String, i64)> =
        sqlx::query_as("SELECT event,revision FROM logout_audit WHERE delivery_id=$1 ORDER BY id")
            .bind(Uuid::from_u128(old.id.as_u128()))
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        audit,
        ["claimed", "retry", "cancelled"].map(|event| (event.to_owned(), 1))
    );
    receiver.sessions(&["newer"]);
    assert!(!bind(&mut receiver, 32, 1, "late", &first));
    assert_eq!(
        db.store.session([1; 32]).await,
        Err(darkhorse_application::authentication::AuthError::Denied)
    );
    assert_eq!(db.store.session([2; 32]).await.unwrap().principal, id(1));

    db.store.logout([2; 32]).await.unwrap();
    let fresh = db.store.claim().await.unwrap().unwrap();
    assert_ne!(fresh.id, old.id);
    assert_eq!(fresh.destination, replacement);
    let token = signer.sign_logout(fresh.key, fresh.claims).await.unwrap();
    let result = sender.send(&fresh.destination, &token).await;
    assert_eq!(result, DeliveryResult::Accepted);
    db.store
        .finish(fresh.id, fresh.attempt, result)
        .await
        .unwrap();
    assert!(db.store.claim().await.unwrap().is_none());
    receiver.sessions(&[]);
    db.store.close().await;
}
