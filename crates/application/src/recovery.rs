//! Serving and recovery transitions for a single local deployment.
use darkhorse_domain::identity::{ApplicationId, CapabilityId, PrincipalId, RoleId};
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
pub struct Comparison<T> {
    pub matching: Vec<T>,
    pub restored_only: Vec<T>,
    pub approved_only: Vec<T>,
}

impl<T> Comparison<T> {
    fn matches(&self) -> bool {
        self.restored_only.is_empty() && self.approved_only.is_empty()
    }
}

pub type RoleComparison = Comparison<RoleId>;

fn compare_sets<T: Ord + Copy>(
    approved: &[T],
    restored: &[T],
    limit: usize,
) -> Result<Comparison<T>, Denied> {
    if approved.len() > limit
        || restored.len() > limit
        || !restored.windows(2).all(|pair| pair[0] < pair[1])
    {
        return Err(Denied);
    }
    let approval: BTreeSet<_> = approved.iter().copied().collect();
    if approval.len() != approved.len() {
        return Err(Denied);
    }
    let snapshot: BTreeSet<_> = restored.iter().copied().collect();
    Ok(Comparison {
        matching: approval.intersection(&snapshot).copied().collect(),
        restored_only: snapshot.difference(&approval).copied().collect(),
        approved_only: approval.difference(&snapshot).copied().collect(),
    })
}

/// Signed recovery approvals are valid from issuance until (excluding) expiry.
pub fn require_current_approval(issued_at: u64, expires_at: u64, now: u64) -> Result<(), Denied> {
    const MAX_WINDOW_SECONDS: u64 = 86_400;
    if !(issued_at..expires_at).contains(&now) || expires_at - issued_at > MAX_WINDOW_SECONDS {
        return Err(Denied);
    }
    Ok(())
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
    require_current_approval(issued_at, expires_at, now)?;
    if approved.principal != restored.principal || approved.application != restored.application {
        return Err(Denied);
    }
    compare_sets(&approved.roles, &restored.roles, MAX_ROLES)
}

pub struct ScopedAuthority {
    pub scope: ScopedRoles,
    pub principal_active: bool,
    pub application_active: bool,
    pub platform_administrator: bool,
    pub role_capabilities: Vec<(RoleId, CapabilityId)>,
}

pub struct AuthorityComparison {
    pub roles: RoleComparison,
    pub role_capabilities: Comparison<(RoleId, CapabilityId)>,
    pub authority_matches: bool,
}

/// Compare recorded facts, including disabled accounts. Equality never authorizes access.
pub fn compare_authority(
    approved: &ScopedAuthority,
    restored: &ScopedAuthority,
    issued_at: u64,
    expires_at: u64,
    now: u64,
) -> Result<AuthorityComparison, Denied> {
    const MAX_ROLE_CAPABILITIES: usize = 256;
    let roles = compare_roles(&approved.scope, &restored.scope, issued_at, expires_at, now)?;
    let role_capabilities = compare_sets(
        &approved.role_capabilities,
        &restored.role_capabilities,
        MAX_ROLE_CAPABILITIES,
    )?;
    for side in [approved, restored] {
        if side
            .role_capabilities
            .iter()
            .any(|(role, _)| !side.scope.roles.contains(role))
        {
            return Err(Denied);
        }
    }
    let authority_matches = approved.principal_active == restored.principal_active
        && approved.application_active == restored.application_active
        && approved.platform_administrator == restored.platform_administrator
        && roles.matches()
        && role_capabilities.matches();
    Ok(AuthorityComparison {
        roles,
        role_capabilities,
        authority_matches,
    })
}

#[cfg(test)]
#[path = "../tests/unit/recovery.rs"]
mod tests;
