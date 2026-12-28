use super::{CONTROL_DIR, LockedRequest, REQUEST_DENIED, bounded, proof};
use darkhorse_application::recovery::{
    Denied, ScopedAuthority, ScopedRoles, compare_authority, compare_roles,
};
use darkhorse_domain::identity::{ApplicationId, CapabilityId, PrincipalId, RoleId};
use serde::{
    Deserialize, Deserializer,
    de::{DeserializeOwned, MapAccess, Visitor, value::MapAccessDeserializer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{env, fmt, io::Read, marker::PhantomData, path::Path, time::UNIX_EPOCH};
use uuid::Uuid;

const V1: &str = "darkhorse.recovery.review-roles.v1";
const V2: &str = "darkhorse.recovery.review-roles.v2";
const MAX_V1_ENVELOPE: usize = 32 * 1024;
const MAX_V2_ENVELOPE: u64 = 128 * 1024;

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
    #[serde(default, deserialize_with = "present")]
    principal_active: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    application_active: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    platform_administrator: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    approved_role_capabilities: Option<Vec<Grant>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    principal_id: String,
    application_id: String,
    principal_revision: String,
    policy_revision: String,
    role_ids: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    principal_active: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    application_active: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    platform_administrator: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    role_capabilities: Option<Vec<Grant>>,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct Grant(#[serde(deserialize_with = "object")] RoleCapability);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RoleCapability {
    role_id: String,
    capability_id: String,
}

// A v1 record omits every v2 field. Explicit null is invalid in either version.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    decoder: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(decoder).map(Some)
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

fn id(text: &str) -> Result<u128, Denied> {
    let id = Uuid::parse_str(text).map_err(|_| Denied)?;
    if id.to_string() != text {
        return Err(Denied);
    }
    Ok(id.as_u128())
}

fn scope(principal: &str, application: &str, roles: &[String]) -> Result<ScopedRoles, Denied> {
    Ok(ScopedRoles {
        principal: PrincipalId::from_u128(id(principal)?).map_err(|_| Denied)?,
        application: ApplicationId::from_u128(id(application)?).map_err(|_| Denied)?,
        roles: roles
            .iter()
            .map(|role| RoleId::from_u128(id(role)?).map_err(|_| Denied))
            .collect::<Result<_, _>>()?,
    })
}

enum Record {
    Roles(ScopedRoles),
    Authority(ScopedAuthority),
}

fn record(
    scope: ScopedRoles,
    principal_active: Option<bool>,
    application_active: Option<bool>,
    platform_administrator: Option<bool>,
    grants: Option<&[Grant]>,
) -> Result<Record, Denied> {
    match (
        principal_active,
        application_active,
        platform_administrator,
        grants,
    ) {
        (None, None, None, None) => Ok(Record::Roles(scope)),
        (
            Some(principal_active),
            Some(application_active),
            Some(platform_administrator),
            Some(grants),
        ) => {
            let role_capabilities = grants
                .iter()
                .map(|Grant(pair)| {
                    Ok((
                        RoleId::from_u128(id(&pair.role_id)?).map_err(|_| Denied)?,
                        CapabilityId::from_u128(id(&pair.capability_id)?).map_err(|_| Denied)?,
                    ))
                })
                .collect::<Result<_, Denied>>()?;
            Ok(Record::Authority(ScopedAuthority {
                scope,
                principal_active,
                application_active,
                platform_administrator,
                role_capabilities,
            }))
        }
        _ => Err(Denied),
    }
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
    let bytes = bounded(input, MAX_V2_ENVELOPE).map_err(|_| REQUEST_DENIED)?;
    let wire: Envelope = decode(&bytes).map_err(|_| REQUEST_DENIED)?;
    let approval: Approval = decode(wire.evidence.as_bytes()).map_err(|_| REQUEST_DENIED)?;
    if approval.action != V2 && (approval.action != V1 || bytes.len() > MAX_V1_ENVELOPE) {
        return Err(REQUEST_DENIED);
    }
    let request = LockedRequest::authenticate_at(path, issuer, |key, deployment| {
        proof::verify_signature(key, &wire.evidence, &wire.signature)?;
        if approval.deployment != deployment || approval.issuer != issuer {
            return Err(Denied);
        }
        proof::quarantine_receipt(key, &approval.operation, &approval.archive_sha256)
    })?;
    request.verify()?;
    let now = UNIX_EPOCH.elapsed().map_err(|_| REQUEST_DENIED)?.as_secs();
    report(&approval, &wire.snapshot, &wire.evidence, now).map_err(|_| REQUEST_DENIED)
}

fn report(
    approval: &Approval,
    snapshot: &Snapshot,
    evidence: &str,
    now: u64,
) -> Result<Value, Denied> {
    if !canonical_revision(&snapshot.principal_revision)
        || !canonical_revision(&snapshot.policy_revision)
    {
        return Err(Denied);
    }
    let approved = record(
        scope(
            &approval.principal_id,
            &approval.application_id,
            &approval.approved_role_ids,
        )?,
        approval.principal_active,
        approval.application_active,
        approval.platform_administrator,
        approval.approved_role_capabilities.as_deref(),
    )?;
    let restored = record(
        scope(
            &snapshot.principal_id,
            &snapshot.application_id,
            &snapshot.role_ids,
        )?,
        snapshot.principal_active,
        snapshot.application_active,
        snapshot.platform_administrator,
        snapshot.role_capabilities.as_deref(),
    )?;
    let mut report = json!({
        "deployment": approval.deployment, "issuer": approval.issuer,
        "operation": approval.operation, "archive_sha256": approval.archive_sha256,
        "principal_id": approval.principal_id, "application_id": approval.application_id,
        "principal_revision": snapshot.principal_revision, "policy_revision": snapshot.policy_revision,
        "issued_at": approval.issued_at, "expires_at": approval.expires_at,
        "evidence_sha256": crate::session_secret::hex(&Sha256::digest(evidence.as_bytes())),
    });
    let issued = approval.issued_at;
    let expires = approval.expires_at;
    let roles = match (approval.action.as_str(), approved, restored) {
        (V1, Record::Roles(approved), Record::Roles(restored)) => {
            compare_roles(&approved, &restored, issued, expires, now)?
        }
        (V2, Record::Authority(approved), Record::Authority(restored)) => {
            let result = compare_authority(&approved, &restored, issued, expires, now)?;
            report["restored_principal_active"] = restored.principal_active.into();
            report["approved_principal_active"] = approved.principal_active.into();
            report["restored_application_active"] = restored.application_active.into();
            report["approved_application_active"] = approved.application_active.into();
            report["restored_platform_administrator"] = restored.platform_administrator.into();
            report["approved_platform_administrator"] = approved.platform_administrator.into();
            report["matching_role_capabilities"] = grants(&result.role_capabilities.matching);
            report["restored_only_role_capabilities"] =
                grants(&result.role_capabilities.restored_only);
            report["approved_only_role_capabilities"] =
                grants(&result.role_capabilities.approved_only);
            report["authority_matches"] = result.authority_matches.into();
            result.roles
        }
        _ => return Err(Denied),
    };
    report["matching_role_ids"] = ids(&roles.matching);
    report["restored_only_role_ids"] = ids(&roles.restored_only);
    report["approved_only_role_ids"] = ids(&roles.approved_only);
    Ok(report)
}

fn ids(roles: &[RoleId]) -> Value {
    Value::Array(
        roles
            .iter()
            .map(|role| json!(Uuid::from_u128(role.as_u128())))
            .collect(),
    )
}

fn grants(pairs: &[(RoleId, CapabilityId)]) -> Value {
    Value::Array(
        pairs
            .iter()
            .map(|(role, capability)| {
                json!({
                    "role_id": Uuid::from_u128(role.as_u128()),
                    "capability_id": Uuid::from_u128(capability.as_u128()),
                })
            })
            .collect(),
    )
}
