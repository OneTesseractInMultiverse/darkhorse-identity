use super::*;
use crate::recovery::{
    InvalidationScope,
    InvalidationScope::{SessionsAndCodes, Tokens},
    REQUEST_DENIED,
    invalidation::verify_at,
};
use ring::digest::{SHA256, digest};
use std::time::UNIX_EPOCH;

const ACTION: &str = "darkhorse.recovery.invalidate-tokens.v1";
const SESSION_ACTION: &str = "darkhorse.recovery.invalidate-sessions-codes.v1";
const PERSONAL_KEY_ACTION: &str = "darkhorse.recovery.invalidate-personal-keys.v1";
const CLIENT_SECRET_ACTION: &str = "darkhorse.recovery.invalidate-client-secrets.v1";
const RESOURCE_SECRET_ACTION: &str =
    "darkhorse.recovery.invalidate-resource-introspection-secrets.v1";
const COMPLETION: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn approval() -> Value {
    let now = UNIX_EPOCH.elapsed().unwrap().as_secs();
    json!({
        "action": ACTION, "deployment": DEPLOYMENT, "issuer": ISSUER,
        "operation": OPERATION, "archive_sha256": ARCHIVE, "completion_sha256": COMPLETION,
        "issued_at": now - 1, "expires_at": now + 3600,
    })
}

fn envelope(text: &str, key: &Ed25519KeyPair) -> Value {
    json!({
        "approval": text, "signature": STANDARD.encode(key.sign(text.as_bytes()).as_ref())
    })
}

fn check(f: &Fixture, wire: &Value) -> Result<Value, &'static str> {
    verify_at(&f.control, ISSUER, Tokens, wire.to_string().as_bytes())
}

fn expected_record(approval: &Value, text: &str) -> Value {
    json!({
        "verified": true, "deployment": DEPLOYMENT, "issuer": ISSUER,
        "operation": OPERATION, "archive_sha256": ARCHIVE, "completion_sha256": COMPLETION,
        "issued_at": approval["issued_at"], "expires_at": approval["expires_at"],
        "approval_sha256": crate::session_secret::hex(digest(&SHA256,text.as_bytes()).as_ref()),
    })
}

#[test]
fn session_invalidation_requires_a_separate_signature_for_the_same_restore() {
    let f = Fixture::new();
    let mut signed = approval();
    let tokens = envelope(&format!("{signed}\n"), &f.key);
    signed["action"] = json!(SESSION_ACTION);
    let text = format!("{signed}\n");
    let sessions = envelope(&text, &f.key);
    let check_sessions = |wire: &Value| {
        verify_at(
            &f.control,
            ISSUER,
            SessionsAndCodes,
            wire.to_string().as_bytes(),
        )
    };
    assert_eq!(check_sessions(&sessions), Err(REQUEST_DENIED));
    let admission = f.envelope(&request().to_string());
    f.begin(&admission).unwrap();
    assert_eq!(
        check_sessions(&sessions).unwrap(),
        expected_record(&signed, &text)
    );
    assert!(check(&f, &tokens).is_ok());
    assert_eq!(check_sessions(&tokens), Err(REQUEST_DENIED));
    assert_eq!(check(&f, &sessions), Err(REQUEST_DENIED));
    let mut forged = sessions;
    forged["signature"] = tokens["signature"].clone();
    assert_eq!(check_sessions(&forged), Err(REQUEST_DENIED));
    signed["expires_at"] = json!(UNIX_EPOCH.elapsed().unwrap().as_secs());
    assert_eq!(
        check_sessions(&envelope(&signed.to_string(), &f.key)),
        Err(REQUEST_DENIED)
    );
    f.verify(&admission).unwrap();
    assert!(f.serving().is_err());
}

fn verification_scope(command: &str) -> InvalidationScope {
    use crate::operator::{
        cli::{Plan, invocation},
        command::Command,
    };

    let Plan::Run(verification) =
        invocation(&["operator".into(), "recovery".into(), command.into()])
            .unwrap_or_else(|_| panic!("expected recovery command {command}"))
    else {
        panic!("expected an executable command");
    };
    let Command::RecoveryVerifyInvalidation(scope) = verification.command else {
        panic!("expected an invalidation verifier");
    };
    scope
}

#[test]
fn personal_key_invalidation_requires_its_own_current_approval_for_the_same_restore() {
    check_scoped_approval("verify-personal-key-invalidation", PERSONAL_KEY_ACTION);
}

#[test]
fn client_secret_invalidation_requires_its_own_current_approval_for_the_same_restore() {
    check_scoped_approval("verify-client-secret-invalidation", CLIENT_SECRET_ACTION);
}

#[test]
fn resource_secret_invalidation_requires_its_own_current_approval_for_the_same_restore() {
    check_scoped_approval(
        "verify-resource-secret-invalidation",
        RESOURCE_SECRET_ACTION,
    );
}

fn check_scoped_approval(command: &str, action: &str) {
    let scope = verification_scope(command);
    let f = Fixture::new();
    let verify = |wire: &Value| verify_at(&f.control, ISSUER, scope, wire.to_string().as_bytes());
    let mut signed = approval();
    signed["action"] = json!(action);
    let text = format!("{signed}\n");
    let wire = envelope(&text, &f.key);
    assert_eq!(verify(&wire), Err(REQUEST_DENIED));
    let admission = f.envelope(&request().to_string());
    f.begin(&admission).unwrap();
    assert_eq!(verify(&wire).unwrap(), expected_record(&signed, &text));

    for (other_command, other_action) in [
        ("verify-invalidation", ACTION),
        ("verify-session-invalidation", SESSION_ACTION),
        ("verify-personal-key-invalidation", PERSONAL_KEY_ACTION),
        ("verify-client-secret-invalidation", CLIENT_SECRET_ACTION),
        (
            "verify-resource-secret-invalidation",
            RESOURCE_SECRET_ACTION,
        ),
    ] {
        if other_command == command {
            continue;
        }
        let other_scope = verification_scope(other_command);
        let mut other = signed.clone();
        other["action"] = json!(other_action);
        let proof = envelope(&format!("{other}\n"), &f.key);
        assert_eq!(verify(&proof), Err(REQUEST_DENIED), "{other_action}");
        assert_eq!(
            verify_at(&f.control, ISSUER, other_scope, wire.to_string().as_bytes()),
            Err(REQUEST_DENIED),
            "{other_command}"
        );
        let mut forged = wire.clone();
        forged["signature"] = proof["signature"].clone();
        assert_eq!(verify(&forged), Err(REQUEST_DENIED));
    }
    let now = UNIX_EPOCH.elapsed().unwrap().as_secs();
    for (field, value) in [
        ("deployment", json!(OPERATION)),
        ("issuer", json!("https://other.example")),
        ("operation", json!(DEPLOYMENT)),
        ("archive_sha256", json!(COMPLETION)),
        ("completion_sha256", json!(COMPLETION.to_uppercase())),
        ("issued_at", json!(now + 600)),
        ("expires_at", json!(now)),
        ("expires_at", json!(now + 86_401)),
    ] {
        let mut changed = signed.clone();
        changed[field] = value;
        assert_eq!(
            verify(&envelope(&changed.to_string(), &f.key)),
            Err(REQUEST_DENIED),
            "{field}"
        );
    }
    f.verify(&admission).unwrap();
    assert!(f.serving().is_err());
}

#[test]
fn verification_confirms_exact_approval_bytes_without_consuming_or_releasing_the_fence() {
    let f = Fixture::new();
    let approval = approval();
    let text = format!("{approval}\n");
    let mut wire = envelope(&text, &f.key);
    assert_eq!(check(&f, &wire), Err(REQUEST_DENIED));
    assert!(f.serving().unwrap().is_some());
    let admission = f.envelope(&request().to_string());
    f.begin(&admission).unwrap();
    let lock = File::open(&f.control).unwrap();
    lock.try_lock().unwrap();
    assert_eq!(check(&f, &wire), Err(REQUEST_DENIED));
    drop(lock);
    let receipt = f
        .control
        .join(format!("quarantine-{OPERATION}-{ARCHIVE}-{FINGERPRINT}"));
    let original = fs::metadata(&receipt).unwrap().ino();
    let expected = expected_record(&approval, &text);
    assert_eq!(check(&f, &wire).unwrap(), expected);
    assert_eq!(check(&f, &wire).unwrap(), expected);
    wire["approval"] = json!(text.trim_end());
    assert_eq!(check(&f, &wire), Err(REQUEST_DENIED));
    assert_eq!(fs::metadata(receipt).unwrap().ino(), original);
    f.verify(&admission).unwrap();
    assert!(f.serving().is_err());
}

#[test]
fn only_a_current_approval_for_the_pinned_administrator_and_quarantine_can_verify() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let original = approval();
    let now = UNIX_EPOCH.elapsed().unwrap().as_secs();
    for (field, value) in [
        ("action", json!("darkhorse.recovery.begin.v1")),
        ("action", json!("darkhorse.recovery.review-roles.v2")),
        ("action", json!("darkhorse.recovery.release.v1")),
        ("deployment", json!(OPERATION)),
        ("issuer", json!("https://other.example")),
        ("operation", json!(DEPLOYMENT)),
        ("archive_sha256", json!(COMPLETION)),
        ("completion_sha256", json!(COMPLETION.to_uppercase())),
        ("completion_sha256", json!("0".repeat(63))),
        ("completion_sha256", json!("g".repeat(64))),
        ("issued_at", json!(now + 600)),
        ("expires_at", json!(now)),
        ("expires_at", json!(now + 86_401)),
        ("issued_at", json!(now.to_string())),
        ("expires_at", json!(-1)),
        ("extra", json!(null)),
    ] {
        let mut changed = original.clone();
        changed[field] = value;
        assert_eq!(
            check(&f, &envelope(&changed.to_string(), &f.key)),
            Err(REQUEST_DENIED),
            "{field}"
        );
    }
    let other = Ed25519KeyPair::from_seed_unchecked(&[9; 32]).unwrap();
    let resigned = envelope(&original.to_string(), &other);
    assert_eq!(check(&f, &resigned), Err(REQUEST_DENIED));
    control_file(f.control.join("administrator"), other.public_key().as_ref());
    assert_eq!(check(&f, &resigned), Err(REQUEST_DENIED));
}

#[test]
fn both_invalidation_envelope_and_signed_text_require_one_strict_bounded_object() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let mut original = approval();
    let text = original.to_string();
    let positional = json!([
        ACTION,
        DEPLOYMENT,
        ISSUER,
        OPERATION,
        ARCHIVE,
        COMPLETION,
        original["issued_at"],
        original["expires_at"]
    ]);
    original
        .as_object_mut()
        .unwrap()
        .remove("completion_sha256");
    for malformed in [
        positional.to_string(),
        original.to_string(),
        text.replacen('{', &format!("{{\"action\":\"{ACTION}\","), 1),
        format!("{text} null"),
    ] {
        assert_eq!(
            check(&f, &envelope(&malformed, &f.key)),
            Err(REQUEST_DENIED)
        );
    }
    let wire = envelope(&text, &f.key);
    for malformed in [
        json!([text, wire["signature"]]),
        json!({"approval": text}),
        json!({"approval": approval(), "signature": wire["signature"]}),
        json!({"approval": text, "signature": "!"}),
        json!({"approval": text, "signature": wire["signature"], "extra": true}),
    ] {
        assert_eq!(check(&f, &malformed), Err(REQUEST_DENIED));
    }
    let encoded = wire.to_string();
    let mut limit = encoded.clone();
    limit.push_str(&" ".repeat(16 * 1024 - limit.len()));
    assert!(verify_at(&f.control, ISSUER, Tokens, limit.as_bytes()).is_ok());
    for malformed in [
        encoded.replacen('{', "{\"signature\":\"\",", 1),
        format!("{encoded} null"),
        format!("{limit} "),
    ] {
        assert_eq!(
            verify_at(&f.control, ISSUER, Tokens, malformed.as_bytes()),
            Err(REQUEST_DENIED)
        );
    }
}
