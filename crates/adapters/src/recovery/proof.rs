use super::bounded;
use aws_lc_rs::signature::{ED25519, UnparsedPublicKey};
use base64::{Engine, engine::general_purpose::STANDARD};
use darkhorse_application::recovery::Denied;
use serde::{
    Deserialize, Deserializer,
    de::{DeserializeOwned, MapAccess, Visitor, value::MapAccessDeserializer},
};
use sha2::{Digest, Sha256};
use std::{fmt, io::Read, marker::PhantomData};
use uuid::{Uuid, Variant, Version};

pub(super) const MAX_ENVELOPE: u64 = 16 * 1024;
pub(super) const MAX_ISSUER: usize = 2048;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Envelope {
    request: String,
    signature: String,
    archive_sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: String,
    deployment: String,
    issuer: String,
    operation: String,
    archive_sha256: String,
}

// Serde structs also accept positional arrays by default. Require named fields
// at each object boundary while preserving duplicate-field detection.
pub(super) fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<T, D::Error> {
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

pub(super) fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, Denied> {
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let result = object(&mut decoder).map_err(|_| Denied)?;
    decoder.end().map_err(|_| Denied)?;
    Ok(result)
}

pub(super) fn canonical_uuid(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| {
        id.get_version() == Some(Version::Random)
            && id.get_variant() == Variant::RFC4122
            && id.to_string() == value
    })
}

pub(super) fn canonical_origin(value: &str) -> bool {
    value.len() <= MAX_ISSUER
        && url::Url::parse(value).is_ok_and(|url| {
            url.scheme() == "https"
                && url.port() != Some(0)
                && url.origin().ascii_serialization() == value
        })
}

pub(super) fn canonical_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn verify_signature(
    administrator: &[u8; 32],
    text: &str,
    signature: &str,
) -> Result<(), Denied> {
    let signature = STANDARD.decode(signature).map_err(|_| Denied)?;
    UnparsedPublicKey::new(&ED25519, administrator)
        .verify(text.as_bytes(), &signature)
        .map_err(|_| Denied)
}

pub(super) fn quarantine_receipt(
    administrator: &[u8; 32],
    operation: &str,
    archive: &str,
) -> Result<String, Denied> {
    if !canonical_uuid(operation) || !canonical_digest(archive) {
        return Err(Denied);
    }
    let fingerprint = crate::session_secret::hex(&Sha256::digest(administrator));
    Ok(format!("quarantine-{operation}-{archive}-{fingerprint}"))
}

impl Envelope {
    pub(super) fn read(input: impl Read) -> Result<Self, Denied> {
        serde_json::from_slice(&bounded(input, MAX_ENVELOPE)?).map_err(|_| Denied)
    }

    pub(super) fn receipt(
        &self,
        administrator: &[u8; 32],
        deployment: &str,
        issuer: &str,
    ) -> Result<String, Denied> {
        verify_signature(administrator, &self.request, &self.signature)?;
        let req: Request = serde_json::from_str(&self.request).map_err(|_| Denied)?;
        if req.action != "darkhorse.recovery.begin.v1"
            || req.deployment != deployment
            || req.issuer != issuer
            || req.archive_sha256 != self.archive_sha256
        {
            return Err(Denied);
        }
        quarantine_receipt(administrator, &req.operation, &req.archive_sha256)
    }
}
