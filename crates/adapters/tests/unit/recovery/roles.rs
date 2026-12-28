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

fn grant(role: &str, capability: &str) -> Value {
    json!({"role_id": role, "capability_id": capability})
}

fn authority_approval() -> Value {
    let mut evidence = approval();
    evidence["action"] = json!("darkhorse.recovery.review-roles.v2");
    evidence["approved_role_ids"] = json!([B, A]);
    evidence["principal_active"] = json!(false);
    evidence["application_active"] = json!(true);
    evidence["platform_administrator"] = json!(false);
    evidence["approved_role_capabilities"] = json!([grant(B, C), grant(A, B)]);
    evidence
}

fn authority_envelope(text: &str, key: &Ed25519KeyPair) -> Value {
    let mut wire = envelope(text, key);
    let snapshot = &mut wire["snapshot"];
    snapshot["principal_active"] = json!(true);
    snapshot["application_active"] = json!(false);
    snapshot["platform_administrator"] = json!(true);
    snapshot["role_capabilities"] = json!([grant(A, B), grant(A, C)]);
    wire
}

#[test]
fn review_reports_authority_drift_even_for_unchanged_role_ids_and_leaves_the_fence_intact() {
    let f = Fixture::new();
    let approval = authority_approval();
    let text = format!("{approval}\n");
    let wire = authority_envelope(&text, &f.key);
    assert!(review(&f, &wire).is_err());
    let begin = f.envelope(&request().to_string());
    f.begin(&begin).unwrap();
    let expected = json!({
        "deployment": DEPLOYMENT, "issuer": ISSUER, "operation": OPERATION, "archive_sha256": ARCHIVE,
        "principal_id": PRINCIPAL, "application_id": APPLICATION,
        "principal_revision": "0", "policy_revision": "9223372036854775807",
        "matching_role_ids": [A, B], "restored_only_role_ids": [], "approved_only_role_ids": [],
        "evidence_sha256": crate::session_secret::hex(digest(&SHA256, text.as_bytes()).as_ref()),
        "issued_at": approval["issued_at"], "expires_at": approval["expires_at"],
        "restored_principal_active": true, "approved_principal_active": false,
        "restored_application_active": false, "approved_application_active": true,
        "restored_platform_administrator": true, "approved_platform_administrator": false,
        "matching_role_capabilities": [grant(A, B)],
        "restored_only_role_capabilities": [grant(A, C)],
        "approved_only_role_capabilities": [grant(B, C)],
        "authority_matches": false,
    });
    assert_eq!(review(&f, &wire).unwrap(), expected);
    assert_eq!(review(&f, &wire).unwrap(), expected);
    let mut altered = wire;
    altered["evidence"] = json!(text.trim_end());
    assert!(review(&f, &altered).is_err());
    f.verify(&begin).unwrap();
    assert!(f.serving().is_err());
}

#[test]
fn review_never_mixes_versions_or_accepts_partial_authority() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let original = authority_approval();
    let text = original.to_string();
    let v1 = approval();
    assert!(review(&f, &envelope(&text, &f.key)).is_err());
    assert!(review(&f, &authority_envelope(&v1.to_string(), &f.key)).is_err());
    let mut downgraded = original.clone();
    downgraded["action"] = v1["action"].clone();
    assert!(review(&f, &authority_envelope(&downgraded.to_string(), &f.key)).is_err());
    let mut upgraded = v1.clone();
    upgraded["action"] = original["action"].clone();
    assert!(review(&f, &envelope(&upgraded.to_string(), &f.key)).is_err());
    for (approved, restored) in [
        ("principal_active", "principal_active"),
        ("application_active", "application_active"),
        ("platform_administrator", "platform_administrator"),
        ("approved_role_capabilities", "role_capabilities"),
    ] {
        let mut missing = original.clone();
        missing.as_object_mut().unwrap().remove(approved);
        assert!(review(&f, &authority_envelope(&missing.to_string(), &f.key)).is_err());
        let mut wire = authority_envelope(&text, &f.key);
        wire["snapshot"].as_object_mut().unwrap().remove(restored);
        assert!(review(&f, &wire).is_err());
        let mut null = v1.clone();
        null[approved] = Value::Null;
        assert!(review(&f, &envelope(&null.to_string(), &f.key)).is_err());
        let mut wire = envelope(&v1.to_string(), &f.key);
        wire["snapshot"][restored] = Value::Null;
        assert!(review(&f, &wire).is_err());
    }
}

#[test]
fn authority_review_requires_a_current_signed_decision_for_this_receipt_and_scope() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let original = authority_approval();
    for (field, value) in [
        ("action", json!("darkhorse.recovery.review-roles.v3")),
        ("archive_sha256", json!("0".repeat(64))),
        ("application_id", json!(PRINCIPAL)),
        ("expires_at", original["issued_at"].clone()),
        ("application_active", json!("true")),
        ("principal_active", json!(1)),
        ("platform_administrator", json!(null)),
    ] {
        let mut wrong = original.clone();
        wrong[field] = value;
        assert!(
            review(&f, &authority_envelope(&wrong.to_string(), &f.key)).is_err(),
            "{field}"
        );
    }
    let other = Ed25519KeyPair::from_seed_unchecked(&[9; 32]).unwrap();
    assert!(review(&f, &authority_envelope(&original.to_string(), &other)).is_err());
}

#[test]
fn review_denies_invalid_pairs_and_duplicate_fields_in_signed_evidence_and_snapshot() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let original = authority_approval();
    let text = original.to_string();
    for invalid in [
        json!([[A, B]]),
        json!([{"role_id": A, "capability_id": B, "extra": true}]),
        json!([grant(A, B), grant(A, B)]),
        json!([grant(C, B)]),
        json!([grant(A, &B.to_uppercase())]),
        json!([grant(&A.to_uppercase(), B)]),
        json!([grant(A, "00000000-0000-0000-0000-000000000000")]),
    ] {
        let mut wrong = original.clone();
        wrong["approved_role_capabilities"] = invalid.clone();
        assert!(review(&f, &authority_envelope(&wrong.to_string(), &f.key)).is_err());
        let mut wire = authority_envelope(&text, &f.key);
        wire["snapshot"]["role_capabilities"] = invalid;
        assert!(review(&f, &wire).is_err());
    }
    let duplicate = |input: &str| {
        input.replacen(
            "\"role_id\":",
            &format!("\"role_id\":\"{A}\",\"role_id\":"),
            1,
        )
    };
    assert!(review(&f, &authority_envelope(&duplicate(&text), &f.key)).is_err());
    let wire = authority_envelope(&text, &f.key);
    let duplicate_snapshot = duplicate(&wire.to_string());
    assert!(review_at(&f.control, ISSUER, duplicate_snapshot.as_bytes()).is_err());
    let mut unordered = wire;
    unordered["snapshot"]["role_capabilities"] = json!([grant(B, C), grant(A, B)]);
    assert!(review(&f, &unordered).is_err());
}

#[test]
fn v2_accepts_a_complete_bounded_review_including_a_disabled_principal() {
    let f = Fixture::new();
    f.begin(&f.envelope(&request().to_string())).unwrap();
    let mut approval = authority_approval();
    let pairs: Vec<_> = (1..=256)
        .map(|id| grant(A, &Uuid::from_u128(id).to_string()))
        .collect();
    approval["approved_role_capabilities"] = json!(pairs);
    let mut wire = authority_envelope(&approval.to_string(), &f.key);
    for field in [
        "principal_active",
        "application_active",
        "platform_administrator",
    ] {
        wire["snapshot"][field] = approval[field].clone();
    }
    wire["snapshot"]["role_capabilities"] = json!(pairs);
    let mut input = wire.to_string();
    assert!(input.len() > 32 * 1024);
    input.push_str(&" ".repeat(128 * 1024 - input.len()));
    let result = review_at(&f.control, ISSUER, input.as_bytes()).unwrap();
    assert_eq!(result["matching_role_capabilities"], json!(pairs));
    assert_eq!(result["authority_matches"], json!(true));
    input.push(' ');
    assert!(review_at(&f.control, ISSUER, input.as_bytes()).is_err());
}
