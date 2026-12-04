//! Serving and recovery transitions for a single local deployment.
use darkhorse_domain::identity::{ApplicationId, PrincipalId, RoleId};
use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Serve,
    Fence,
    Confirm,
}

pub enum Action<'a> {
    Serve,
    Begin(&'a str),
    Verify(&'a str),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Denied;

pub fn decide(
    serving_permit: bool,
    stored_receipt: Option<&str>,
    action: Action<'_>,
) -> Result<Decision, Denied> {
    match (serving_permit, stored_receipt, action) {
        (true, None, Action::Serve) => Ok(Decision::Serve),
        (true, None, Action::Begin(_)) => Ok(Decision::Fence),
        (false, Some(stored), Action::Begin(requested) | Action::Verify(requested))
            if stored == requested =>
        {
            Ok(Decision::Confirm)
        }
        _ => Err(Denied),
    }
}

pub struct ScopedRoles {
    pub principal: PrincipalId,
    pub application: ApplicationId,
    pub roles: Vec<RoleId>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RoleComparison {
    pub matching: Vec<RoleId>,
    pub restored_only: Vec<RoleId>,
    pub approved_only: Vec<RoleId>,
}

/// Compare an authenticated complete approval to the restored assignment snapshot.
pub fn compare_roles(
    approved: &ScopedRoles,
    restored: &ScopedRoles,
    issued_at: u64,
    expires_at: u64,
    now: u64,
) -> Result<RoleComparison, Denied> {
    const MAX_ROLES: usize = 128;
    const MAX_WINDOW_SECONDS: u64 = 86_400;
    if approved.principal != restored.principal
        || approved.application != restored.application
        || !(issued_at..expires_at).contains(&now)
        || expires_at - issued_at > MAX_WINDOW_SECONDS
        || approved.roles.len() > MAX_ROLES
        || restored.roles.len() > MAX_ROLES
        || !restored.roles.windows(2).all(|pair| pair[0] < pair[1])
    {
        return Err(Denied);
    }
    let approval: BTreeSet<_> = approved.roles.iter().copied().collect();
    if approval.len() != approved.roles.len() {
        return Err(Denied);
    }
    let snapshot: BTreeSet<_> = restored.roles.iter().copied().collect();
    Ok(RoleComparison {
        matching: approval.intersection(&snapshot).copied().collect(),
        restored_only: snapshot.difference(&approval).copied().collect(),
        approved_only: approval.difference(&snapshot).copied().collect(),
    })
}

#[cfg(test)]
#[path = "../tests/unit/recovery.rs"]
mod tests;
