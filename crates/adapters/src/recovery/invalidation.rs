//! Authenticate one class of invalidation against the existing quarantine.
//! The deployment tool must match the completion digest to the sealed restore.
use super::{CONTROL_DIR, LockedRequest, REQUEST_DENIED, bounded, proof};
use darkhorse_application::recovery::{Denied, require_current_approval};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{env, io::Read, path::Path, time::UNIX_EPOCH};

/// The invoking command selects the expected scope independently of the signed input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidationScope {
    Tokens,
    SessionsAndCodes,
    PersonalKeys,
    ClientSecrets,
    ResourceIntrospectionSecrets,
}

impl InvalidationScope {
    fn action(self) -> &'static str {
        match self {
            Self::Tokens => "darkhorse.recovery.invalidate-tokens.v1",
            Self::SessionsAndCodes => "darkhorse.recovery.invalidate-sessions-codes.v1",
            Self::PersonalKeys => "darkhorse.recovery.invalidate-personal-keys.v1",
            Self::ClientSecrets => "darkhorse.recovery.invalidate-client-secrets.v1",
            Self::ResourceIntrospectionSecrets => {
                "darkhorse.recovery.invalidate-resource-introspection-secrets.v1"
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    approval: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    action: String,
    deployment: String,
    issuer: String,
    operation: String,
    archive_sha256: String,
    completion_sha256: String,
    issued_at: u64,
    expires_at: u64,
}

pub(crate) fn verify_invalidation(scope: InvalidationScope) -> Result<Value, &'static str> {
    let issuer = env::var("DARKHORSE_PUBLIC_ORIGIN").map_err(|_| REQUEST_DENIED)?;
    verify_at(
        Path::new(CONTROL_DIR),
        &issuer,
        scope,
        std::io::stdin().lock(),
    )
}

pub(super) fn verify_at(
    path: &Path,
    issuer: &str,
    scope: InvalidationScope,
    input: impl Read,
) -> Result<Value, &'static str> {
    let bytes = bounded(input, proof::MAX_ENVELOPE).map_err(|_| REQUEST_DENIED)?;
    let wire: Envelope = proof::decode(&bytes).map_err(|_| REQUEST_DENIED)?;
    let approval: Approval = proof::decode(wire.approval.as_bytes()).map_err(|_| REQUEST_DENIED)?;
    let request = LockedRequest::authenticate_at(path, issuer, |key, deployment| {
        proof::verify_signature(key, &wire.approval, &wire.signature)?;
        if approval.action != scope.action()
            || approval.deployment != deployment
            || approval.issuer != issuer
            || !proof::canonical_digest(&approval.completion_sha256)
        {
            return Err(Denied);
        }
        proof::quarantine_receipt(key, &approval.operation, &approval.archive_sha256)
    })?;
    request.verify()?;
    let now = UNIX_EPOCH.elapsed().map_err(|_| REQUEST_DENIED)?.as_secs();
    require_current_approval(approval.issued_at, approval.expires_at, now)
        .map_err(|_| REQUEST_DENIED)?;
    Ok(json!({
        "verified": true, "deployment": approval.deployment, "issuer": approval.issuer,
        "operation": approval.operation, "archive_sha256": approval.archive_sha256,
        "completion_sha256": approval.completion_sha256,
        "issued_at": approval.issued_at, "expires_at": approval.expires_at,
        "approval_sha256": crate::session_secret::hex(&Sha256::digest(wire.approval.as_bytes())),
    }))
}
