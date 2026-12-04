use super::{CONTROL_DIR, LockedRequest, REQUEST_DENIED, bounded, proof};
use darkhorse_application::recovery::{Denied, ScopedRoles, compare_roles};
use darkhorse_domain::identity::{ApplicationId, PrincipalId, RoleId};
use serde::{
    Deserialize, Deserializer,
    de::{DeserializeOwned, MapAccess, Visitor, value::MapAccessDeserializer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{env, fmt, io::Read, marker::PhantomData, path::Path, time::UNIX_EPOCH};
use uuid::Uuid;

const MAX_ENVELOPE: u64 = 32 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    evidence: String,
    signature: String,
    #[serde(deserialize_with = "object")]
    snapshot: Snapshot,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    action: String,
    deployment: String,
    issuer: String,
    operation: String,
    archive_sha256: String,
    principal_id: String,
    application_id: String,
    approved_role_ids: Vec<String>,
    issued_at: u64,
    expires_at: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    principal_id: String,
    application_id: String,
    principal_revision: String,
    policy_revision: String,
    role_ids: Vec<String>,
}

// Serde structs also accept positional arrays by default. Require named fields
// at each object boundary while preserving duplicate-field detection.
fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(deserializer: D) -> Result<T, D::Error> {
    struct Object<T>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Object<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("an object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<T, M::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }
    deserializer.deserialize_map(Object(PhantomData))
}

fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, Denied> {
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let result = object(&mut decoder).map_err(|_| Denied)?;
    decoder.end().map_err(|_| Denied)?;
    Ok(result)
}

fn scope(principal: &str, application: &str, roles: &[String]) -> Result<ScopedRoles, Denied> {
    fn id(text: &str) -> Result<u128, Denied> {
        let id = Uuid::parse_str(text).map_err(|_| Denied)?;
        if id.to_string() != text {
            return Err(Denied);
        }
        Ok(id.as_u128())
    }
    Ok(ScopedRoles {
        principal: PrincipalId::from_u128(id(principal)?).map_err(|_| Denied)?,
        application: ApplicationId::from_u128(id(application)?).map_err(|_| Denied)?,
        roles: roles
            .iter()
            .map(|role| RoleId::from_u128(id(role)?).map_err(|_| Denied))
            .collect::<Result<_, _>>()?,
    })
}

fn canonical_revision(value: &str) -> bool {
    value
        .parse::<i64>()
        .is_ok_and(|revision| revision >= 0 && revision.to_string() == value)
}

pub(crate) fn review_roles() -> Result<Value, &'static str> {
    let issuer = env::var("DARKHORSE_PUBLIC_ORIGIN").map_err(|_| REQUEST_DENIED)?;
    review_at(Path::new(CONTROL_DIR), &issuer, std::io::stdin().lock())
}

pub(super) fn review_at(
    path: &Path,
    issuer: &str,
    input: impl Read,
) -> Result<Value, &'static str> {
    let bytes = bounded(input, MAX_ENVELOPE).map_err(|_| REQUEST_DENIED)?;
    let wire: Envelope = decode(&bytes).map_err(|_| REQUEST_DENIED)?;
    let approval: Approval = decode(wire.evidence.as_bytes()).map_err(|_| REQUEST_DENIED)?;
    let request = LockedRequest::authenticate_at(path, issuer, |key, deployment| {
        proof::verify_signature(key, &wire.evidence, &wire.signature)?;
        if approval.action != "darkhorse.recovery.review-roles.v1"
            || approval.deployment != deployment
            || approval.issuer != issuer
        {
            return Err(Denied);
        }
        proof::quarantine_receipt(key, &approval.operation, &approval.archive_sha256)
    })?;
    request.verify()?;
    let snapshot = wire.snapshot;
    if !canonical_revision(&snapshot.principal_revision)
        || !canonical_revision(&snapshot.policy_revision)
    {
        return Err(REQUEST_DENIED);
    }
    let approved = scope(
        &approval.principal_id,
        &approval.application_id,
        &approval.approved_role_ids,
    )
    .map_err(|_| REQUEST_DENIED)?;
    let restored = scope(
        &snapshot.principal_id,
        &snapshot.application_id,
        &snapshot.role_ids,
    )
    .map_err(|_| REQUEST_DENIED)?;
    let now = UNIX_EPOCH.elapsed().map_err(|_| REQUEST_DENIED)?.as_secs();
    let result = compare_roles(
        &approved,
        &restored,
        approval.issued_at,
        approval.expires_at,
        now,
    )
    .map_err(|_| REQUEST_DENIED)?;
    let ids = |roles: &[RoleId]| {
        roles
            .iter()
            .map(|id| Uuid::from_u128(id.as_u128()))
            .collect::<Vec<_>>()
    };
    Ok(json!({
        "deployment": approval.deployment, "issuer": approval.issuer,
        "operation": approval.operation, "archive_sha256": approval.archive_sha256,
        "principal_id": approval.principal_id, "application_id": approval.application_id,
        "principal_revision": snapshot.principal_revision, "policy_revision": snapshot.policy_revision,
        "issued_at": approval.issued_at, "expires_at": approval.expires_at,
        "evidence_sha256": crate::session_secret::hex(&Sha256::digest(wire.evidence.as_bytes())),
        "matching_role_ids": ids(&result.matching), "restored_only_role_ids": ids(&result.restored_only),
        "approved_only_role_ids": ids(&result.approved_only),
    }))
}
