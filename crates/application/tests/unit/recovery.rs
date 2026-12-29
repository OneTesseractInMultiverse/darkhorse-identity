use super::{Action, Decision, decide, require_current_approval};
use super::{RoleComparison, ScopedAuthority, ScopedRoles, compare_authority, compare_roles};
use darkhorse_domain::identity::{ApplicationId, CapabilityId, PrincipalId, RoleId};

#[test]
fn approval_is_current_only_in_a_half_open_window_of_at_most_one_day() {
    for now in [100, 86_499] {
        assert!(require_current_approval(100, 86_500, now).is_ok());
    }
    assert!(require_current_approval(u64::MAX - 1, u64::MAX, u64::MAX - 1).is_ok());
    for (issued, expires, now) in [
        (100, 200, 99),
        (100, 200, 200),
        (100, 100, 100),
        (200, 100, 150),
        (100, 86_501, 100),
        (0, u64::MAX, 1),
    ] {
        assert!(require_current_approval(issued, expires, now).is_err());
    }
}

#[test]
fn a_serving_permit_allows_serving_or_a_new_fence() {
    assert_eq!(decide(true, None, Action::Serve), Ok(Decision::Serve));
    assert!(decide(true, None, Action::Verify("receipt-a")).is_err());
    assert_eq!(
        decide(true, None, Action::Begin("receipt-a")),
        Ok(Decision::Fence)
    );
}

#[test]
fn quarantine_only_acknowledges_the_same_authenticated_operation() {
    assert!(decide(false, Some("receipt-a"), Action::Serve).is_err());
    assert!(decide(false, Some("receipt-a"), Action::Begin("receipt-b")).is_err());
    assert!(decide(false, Some("receipt-a"), Action::Verify("receipt-b")).is_err());
    assert_eq!(
        decide(false, Some("receipt-a"), Action::Verify("receipt-a")),
        Ok(Decision::Confirm)
    );
    assert_eq!(
        decide(false, Some("receipt-a"), Action::Begin("receipt-a")),
        Ok(Decision::Confirm)
    );
}

#[test]
fn missing_or_ambiguous_authority_denies_every_action() {
    for (permit, receipt) in [(false, None), (true, Some("receipt-a"))] {
        assert!(decide(permit, receipt, Action::Serve).is_err());
        assert!(decide(permit, receipt, Action::Begin("receipt-a")).is_err());
        assert!(decide(permit, receipt, Action::Verify("receipt-a")).is_err());
    }
}

fn role(id: u128) -> RoleId {
    RoleId::from_u128(id).unwrap()
}

fn scope(roles: &[u128]) -> ScopedRoles {
    ScopedRoles {
        principal: PrincipalId::from_u128(1).unwrap(),
        application: ApplicationId::from_u128(2).unwrap(),
        roles: roles.iter().copied().map(role).collect(),
    }
}

#[test]
fn fresh_complete_approval_partitions_the_exact_restored_scope_in_id_order() {
    let approved = scope(&[8, 3, 5, 2]);
    let restored = scope(&[1, 2, 3, 7]);
    assert_eq!(
        compare_roles(&approved, &restored, 100, 200, 100),
        Ok(RoleComparison {
            matching: vec![role(2), role(3)],
            restored_only: vec![role(1), role(7)],
            approved_only: vec![role(5), role(8)],
        })
    );
    assert_eq!(
        compare_roles(&scope(&[]), &restored, 100, 200, 199)
            .unwrap()
            .restored_only,
        restored.roles
    );
    assert_eq!(
        compare_roles(&approved, &scope(&[]), 100, 200, 199)
            .unwrap()
            .approved_only,
        vec![role(2), role(3), role(5), role(8)]
    );
}

#[test]
fn approval_requires_matching_scope_and_a_current_bounded_window() {
    let approved = scope(&[1]);
    let mut different = scope(&[1]);
    different.principal = PrincipalId::from_u128(3).unwrap();
    assert!(compare_roles(&approved, &different, 100, 200, 101).is_err());
    different = scope(&[1]);
    different.application = ApplicationId::from_u128(3).unwrap();
    assert!(compare_roles(&approved, &different, 100, 200, 101).is_err());
    for (issued, expires, now) in [
        (101, 200, 100),
        (100, 200, 200),
        (100, 100, 100),
        (200, 100, 150),
        (1, 86402, 100),
        (0, u64::MAX, 1),
    ] {
        assert!(compare_roles(&approved, &approved, issued, expires, now).is_err());
    }
    assert!(compare_roles(&approved, &approved, 1, 86401, 86400).is_ok());
}

#[test]
fn comparison_rejects_ambiguous_or_overlarge_sets_and_unordered_restored_rows() {
    let valid = scope(&(1..=128).collect::<Vec<_>>());
    assert!(compare_roles(&valid, &valid, 100, 200, 150).is_ok());
    let too_many = scope(&(1..=129).collect::<Vec<_>>());
    for invalid in [too_many, scope(&[1, 1])] {
        assert!(compare_roles(&invalid, &valid, 100, 200, 150).is_err());
        assert!(compare_roles(&valid, &invalid, 100, 200, 150).is_err());
    }
    assert!(compare_roles(&valid, &scope(&[2, 1]), 100, 200, 150).is_err());
}

fn pair(role_id: u128, capability: u128) -> (RoleId, CapabilityId) {
    (role(role_id), CapabilityId::from_u128(capability).unwrap())
}

fn authority(roles: &[u128], pairs: &[(u128, u128)]) -> ScopedAuthority {
    ScopedAuthority {
        scope: scope(roles),
        principal_active: true,
        application_active: true,
        platform_administrator: false,
        role_capabilities: pairs.iter().map(|&(r, c)| pair(r, c)).collect(),
    }
}

#[test]
fn unchanged_assignments_can_hide_capabilities_moved_between_roles() {
    let approved = authority(&[2, 1], &[(2, 9), (1, 8), (2, 8), (1, 7)]);
    let restored = authority(&[1, 2], &[(1, 8), (1, 9), (2, 7), (2, 8)]);
    let result = compare_authority(&approved, &restored, 100, 200, 150).unwrap();
    assert!(!result.authority_matches);
    assert_eq!(result.roles.matching, [role(1), role(2)]);
    let capabilities = result.role_capabilities;
    assert_eq!(capabilities.matching, [pair(1, 8), pair(2, 8)]);
    assert_eq!(capabilities.restored_only, [pair(1, 9), pair(2, 7)]);
    assert_eq!(capabilities.approved_only, [pair(1, 7), pair(2, 9)]);
}

#[test]
fn matching_authority_includes_each_status_and_even_roles_without_capabilities() {
    let approved = authority(&[2, 1], &[(1, 8), (1, 7)]);
    let mut restored = authority(&[1, 2], &[(1, 7), (1, 8)]);
    let matches = |left: &ScopedAuthority, right: &ScopedAuthority| {
        compare_authority(left, right, 100, 200, 150)
            .unwrap()
            .authority_matches
    };
    assert!(matches(&approved, &restored));
    restored.principal_active = false;
    assert!(!matches(&approved, &restored));
    assert!(matches(&restored, &restored));
    restored.principal_active = true;
    restored.application_active = false;
    assert!(!matches(&approved, &restored));
    restored.application_active = true;
    restored.platform_administrator = true;
    assert!(!matches(&approved, &restored));
    assert!(!matches(&authority(&[1], &[]), &authority(&[], &[])));
    assert!(!matches(&authority(&[], &[]), &authority(&[1], &[])));
    assert!(matches(&authority(&[], &[]), &authority(&[], &[])));
}

#[test]
fn authority_review_requires_fresh_evidence_and_complete_valid_pairs_on_each_side() {
    let mut valid = authority(&[1], &[]);
    valid.role_capabilities = (1..=256).map(|c| pair(1, c)).collect();
    assert!(compare_authority(&valid, &valid, 100, 200, 150).is_ok());
    assert!(compare_authority(&valid, &valid, 100, 200, 200).is_err());
    let mut too_many = authority(&[1], &[]);
    too_many.role_capabilities = (1..=257).map(|c| pair(1, c)).collect();
    for invalid in [
        too_many,
        authority(&[1], &[(1, 8), (1, 8)]),
        authority(&[2], &[(1, 8)]),
        authority(&[1, 1], &[]),
    ] {
        assert!(compare_authority(&invalid, &valid, 100, 200, 150).is_err());
        assert!(compare_authority(&valid, &invalid, 100, 200, 150).is_err());
    }
    let unordered = authority(&[1], &[(1, 8), (1, 7)]);
    assert!(compare_authority(&valid, &unordered, 100, 200, 150).is_err());
}
