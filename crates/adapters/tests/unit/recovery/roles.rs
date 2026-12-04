use super::*;
use crate::recovery::roles::review_at;
use ring::digest::{SHA256, digest};
use std::time::{SystemTime, UNIX_EPOCH};

const PRINCIPAL: &str = "00000000-0000-0000-0000-000000000001";
const APPLICATION: &str = "00000000-0000-0000-0000-000000000002";
const A: &str = "00000000-0000-0000-0000-00000000000a";
const B: &str = "00000000-0000-0000-0000-00000000000b";
const C: &str = "00000000-0000-0000-0000-00000000000c";

fn approval() -> Value {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    json!({
        "action": "darkhorse.recovery.review-roles.v1", "deployment": DEPLOYMENT,
        "issuer": ISSUER, "operation": OPERATION, "archive_sha256": ARCHIVE,
        "issued_at": now - 1, "expires_at": now + 3600,
        "principal_id": PRINCIPAL, "application_id": APPLICATION, "approved_role_ids": [C, A]
    })
}

fn envelope(text: &str, key: &Ed25519KeyPair) -> Value {
    json!({
        "evidence": text, "signature": STANDARD.encode(key.sign(text.as_bytes()).as_ref()),
        "snapshot": {
            "principal_id": PRINCIPAL, "application_id": APPLICATION, "principal_revision": "0",
            "policy_revision": "9223372036854775807", "role_ids": [A,B]
        }
    })
}

fn review(fixture: &Fixture, wire: &Value) -> Result<Value, &'static str> {
    review_at(&fixture.control, ISSUER, wire.to_string().as_bytes())
}

#[test]
fn review_binds_exact_signed_bytes_and_returns_only_confirmed_scope_and_differences() {
    let f = Fixture::new();
    let approval = approval();
    let text = format!("{approval}\n");
    let wire = envelope(&text, &f.key);
    assert!(review(&f, &wire).is_err());
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let expected = json!({
        "deployment": DEPLOYMENT, "issuer": ISSUER, "operation": OPERATION, "archive_sha256": ARCHIVE,
        "principal_id": PRINCIPAL, "application_id": APPLICATION,
        "principal_revision": "0", "policy_revision": "9223372036854775807",
        "matching_role_ids": [A], "restored_only_role_ids": [B], "approved_only_role_ids": [C],
        "evidence_sha256": crate::session_secret::hex(digest(&SHA256,text.as_bytes()).as_ref()),
        "issued_at": approval["issued_at"], "expires_at": approval["expires_at"]
    });
    assert_eq!(review(&f, &wire).unwrap(), expected);
    assert_eq!(review(&f, &wire).unwrap(), expected);
    let mut altered = wire;
    altered["evidence"] = json!(text.trim_end());
    assert!(review(&f, &altered).is_err());
    assert!(f.serving().is_err());
}

#[test]
fn review_fails_closed_on_replay_wrong_signer_or_a_changed_receipt_pin() {
    let f = Fixture::new();
    let original = approval();
    let other = Ed25519KeyPair::from_seed_unchecked(&[9; 32]).unwrap();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    for (field, value) in [
        ("action", "darkhorse.recovery.begin.v1"),
        ("operation", DEPLOYMENT),
        ("deployment", OPERATION),
        ("issuer", "https://other.example"),
        ("archive_sha256", &"0".repeat(64)),
        ("principal_id", APPLICATION),
        ("application_id", PRINCIPAL),
    ] {
        let mut wrong = original.clone();
        wrong[field] = json!(value);
        assert!(
            review(&f, &envelope(&wrong.to_string(), &f.key)).is_err(),
            "{field}"
        );
    }
    let other_proof = envelope(&original.to_string(), &other);
    assert!(review(&f, &other_proof).is_err());
    control_file(f.control.join("administrator"), other.public_key().as_ref());
    assert!(review(&f, &other_proof).is_err());
}

#[test]
fn review_requires_strict_objects_complete_canonical_ids_and_bigint_revisions() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let original = approval();
    for (field, value) in [
        ("extra", json!(true)),
        ("issued_at", json!("5")),
        ("expires_at", json!(0)),
        ("approved_role_ids", json!([C, C])),
        ("approved_role_ids", json!([A.to_uppercase()])),
        (
            "principal_id",
            json!("00000000-0000-0000-0000-000000000000"),
        ),
        ("approved_role_ids", json!(null)),
    ] {
        let mut wrong = original.clone();
        wrong[field] = value;
        assert!(
            review(&f, &envelope(&wrong.to_string(), &f.key)).is_err(),
            "{field}"
        );
    }
    let text = original.to_string();
    let duplicate = text.replacen('{', "{\"issued_at\":1,", 1);
    assert!(review(&f, &envelope(&duplicate, &f.key)).is_err());
    let mut missing = original.clone();
    missing.as_object_mut().unwrap().remove("approved_role_ids");
    assert!(review(&f, &envelope(&missing.to_string(), &f.key)).is_err());
    let wire = envelope(&text, &f.key);
    for (field, value) in [
        ("role_ids", json!([B, A])),
        ("principal_revision", json!(1)),
        ("principal_revision", json!("-1")),
        ("policy_revision", json!("01")),
        ("policy_revision", json!("9223372036854775808")),
        ("extra", json!(1)),
    ] {
        let mut wrong = wire.clone();
        wrong["snapshot"][field] = value;
        assert!(review(&f, &wrong).is_err(), "{field}");
    }
    let mut wrong = wire.clone();
    wrong["snapshot"] = json!([PRINCIPAL, APPLICATION, "0", "1", [A, B]]);
    assert!(review(&f, &wrong).is_err());
    let sequence = json!([wire["evidence"], wire["signature"], wire["snapshot"]]);
    assert!(review(&f, &sequence).is_err());
    let mut oversized = wire.to_string();
    oversized.push_str(&" ".repeat(32 * 1024));
    assert!(review_at(&f.control, ISSUER, oversized.as_bytes()).is_err());
}
