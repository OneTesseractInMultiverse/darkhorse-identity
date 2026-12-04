use super::{Action, Decision, decide};
use super::{RoleComparison, ScopedRoles, compare_roles};
use darkhorse_domain::identity::{ApplicationId, PrincipalId, RoleId};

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
