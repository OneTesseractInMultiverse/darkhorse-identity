use darkhorse_domain::{
    directory::AccountAction,
    identity::{OperationId, PrincipalId},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Serve,
    ServeManaged,
    RecoveryBegin,
    RecoveryVerify,
    RecoveryReviewRoles,
    RecoveryVerifyInvalidation(crate::recovery::InvalidationScope),
    Migrate,
    MigrationInspect(OperationId),
    RedisStatus,
    LimiterFence,
    LimiterActivate,
    LimiterStatus,
    LimiterInspect(OperationId),
    Signing(super::signing::Operation),
    Bootstrap {
        stdin: bool,
    },
    Account(PrincipalId),
    Accounts(darkhorse_domain::operator_directory::Request),
    Catalog(darkhorse_domain::operator_catalog::Request),
    CatalogView(darkhorse_domain::operator_catalog::ViewRequest),
    CatalogShow(darkhorse_application::registration::ReadTarget),
    AccessCatalogMutation,
    ApplicationMutation(darkhorse_domain::operator_applications::Operation),
    ClientSecret {
        target: darkhorse_domain::operator_client_secrets::Target,
        operation: darkhorse_domain::operator_client_secrets::Operation,
    },
    ClientSecretRotation {
        target: darkhorse_domain::operator_client_secrets::Target,
        revision: u64,
        overlap_seconds: u16,
    },
    ClientUpdate {
        application: darkhorse_domain::identity::ApplicationId,
        client: darkhorse_domain::identity::ClientId,
        revision: u64,
    },
    ClientCreate {
        application: darkhorse_domain::identity::ApplicationId,
    },
    Change {
        id: PrincipalId,
        revision: u64,
        action: AccountAction,
    },
}

pub(super) fn identifier(value: &str) -> Result<PrincipalId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid principal identifier.")?;
    PrincipalId::from_u128(value.as_u128()).map_err(|_| "Invalid principal identifier.")
}

pub(super) fn counter(value: &str) -> Result<u64, &'static str> {
    value
        .parse::<u64>()
        .ok()
        .filter(|&v| v <= i64::MAX as u64)
        .ok_or("Invalid expected revision.")
}

pub fn requires_confirmation(command: &Command) -> bool {
    !matches!(
        command,
        Command::Serve
            | Command::ServeManaged
            | Command::RecoveryVerify
            | Command::RecoveryReviewRoles
            | Command::RecoveryVerifyInvalidation(_)
            | Command::MigrationInspect(_)
            | Command::Account(_)
            | Command::Accounts(_)
            | Command::Catalog(_)
            | Command::CatalogView(_)
            | Command::CatalogShow(_)
            | Command::ClientSecret {
                operation: darkhorse_domain::operator_client_secrets::Operation::List { .. },
                ..
            }
            | Command::RedisStatus
            | Command::LimiterStatus
            | Command::LimiterInspect(_)
            | Command::Signing(super::signing::Operation::Inspect(_))
    )
}

#[cfg(test)]
#[path = "../../tests/unit/operator/command.rs"]
mod tests;

pub(super) fn operation_identifier(value: &str) -> Result<OperationId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid operation identifier.")?;
    OperationId::from_u128(value.as_u128()).map_err(|_| "Invalid operation identifier.")
}

pub(super) fn application_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::ApplicationId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid application identifier.")?;
    darkhorse_domain::identity::ApplicationId::from_u128(value.as_u128())
        .map_err(|_| "Invalid application identifier.")
}

pub(super) fn client_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::ClientId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid client identifier.")?;
    darkhorse_domain::identity::ClientId::from_u128(value.as_u128())
        .map_err(|_| "Invalid client identifier.")
}

pub(super) fn client_secret_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::ClientSecretId, &'static str> {
    let id = uuid::Uuid::parse_str(value).map_err(|_| "Invalid client secret identifier.")?;
    darkhorse_domain::identity::ClientSecretId::from_u128(id.as_u128())
        .map_err(|_| "Invalid client secret identifier.")
}

pub(super) fn resource_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::ResourceId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid resource identifier.")?;
    darkhorse_domain::identity::ResourceId::from_u128(value.as_u128())
        .map_err(|_| "Invalid resource identifier.")
}

pub(super) fn scope_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::ScopeId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid scope identifier.")?;
    darkhorse_domain::identity::ScopeId::from_u128(value.as_u128())
        .map_err(|_| "Invalid scope identifier.")
}

pub(super) fn role_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::RoleId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid role identifier.")?;
    darkhorse_domain::identity::RoleId::from_u128(value.as_u128())
        .map_err(|_| "Invalid role identifier.")
}

pub(super) fn capability_identifier(
    value: &str,
) -> Result<darkhorse_domain::identity::CapabilityId, &'static str> {
    let value = uuid::Uuid::parse_str(value).map_err(|_| "Invalid capability identifier.")?;
    darkhorse_domain::identity::CapabilityId::from_u128(value.as_u128())
        .map_err(|_| "Invalid capability identifier.")
}
