#![cfg(test)]

use crate::{
    ContractError, ProposalAction, ProposalState, SwiftRemitContract, SwiftRemitContractClient,
};
use soroban_sdk::{testutils::Address as _, Address, Env};

fn setup(env: &Env) -> (SwiftRemitContractClient<'_>, Address) {
    env.mock_all_auths();
    let id = env.register_contract(None, SwiftRemitContract);
    let client = SwiftRemitContractClient::new(env, &id);
    let admin = Address::generate(env);
    let token = Address::generate(env);
    client.initialize(&admin, &token, &30, &0, &0, &admin);
    client.migrate_to_governance(&admin, &1, &0, &604_800);
    (client, admin)
}

#[test]
fn test_propose_blocked_while_paused() {
    let env = Env::default();
    let (client, admin) = setup(&env);
    let action = ProposalAction::UpdateFee(200);
    client.pause(&admin);
    assert_eq!(
        client.try_propose(&admin, &action),
        Err(Ok(ContractError::ContractPaused))
    );
    client.unpause(&admin);
    let id = client.propose(&admin, &action);
    assert_eq!(client.get_proposal(&id).state, ProposalState::Pending);
}

#[test]
fn test_vote_blocked_while_paused() {
    let env = Env::default();
    let (client, admin) = setup(&env);
    let id = client.propose(&admin, &ProposalAction::UpdateFee(200));
    client.pause(&admin);
    assert_eq!(
        client.try_vote(&admin, &id),
        Err(Ok(ContractError::ContractPaused))
    );
    assert_eq!(client.get_proposal(&id).approval_count, 0);
}

#[test]
fn test_vote_succeeds_after_unpause() {
    let env = Env::default();
    let (client, admin) = setup(&env);
    let id = client.propose(&admin, &ProposalAction::UpdateFee(200));
    client.pause(&admin);
    assert_eq!(
        client.try_vote(&admin, &id),
        Err(Ok(ContractError::ContractPaused))
    );
    client.unpause(&admin);
    client.vote(&admin, &id);
    let proposal = client.get_proposal(&id);
    assert_eq!(proposal.approval_count, 1);
    assert_eq!(proposal.state, ProposalState::Approved);
}

#[test]
fn test_vote_blocked_prevents_proposal_approval_during_pause() {
    let env = Env::default();
    let (client, admin) = setup(&env);
    let second = Address::generate(&env);
    for action in [
        ProposalAction::AddAdmin(second.clone()),
        ProposalAction::UpdateQuorum(2),
    ] {
        let id = client.propose(&admin, &action);
        client.vote(&admin, &id);
        client.execute(&admin, &id);
    }

    let id = client.propose(&admin, &ProposalAction::UpdateFee(200));
    client.vote(&admin, &id);
    client.pause(&admin);
    assert_eq!(
        client.try_vote(&second, &id),
        Err(Ok(ContractError::ContractPaused))
    );
    let proposal = client.get_proposal(&id);
    assert_eq!(proposal.state, ProposalState::Pending);
    assert_eq!(proposal.approval_count, 1);
    assert_eq!(proposal.approval_timestamp, None);
    assert_eq!(proposal.execute_after, None);
}

#[test]
fn test_execute_blocked_while_paused() {
    let env = Env::default();
    let (client, admin) = setup(&env);
    let id = client.propose(&admin, &ProposalAction::UpdateFee(200));
    client.vote(&admin, &id);
    client.pause(&admin);
    assert_eq!(
        client.try_execute(&admin, &id),
        Err(Ok(ContractError::ContractPaused))
    );
    assert_eq!(client.get_proposal(&id).state, ProposalState::Approved);
    assert_eq!(client.get_platform_fee_bps(), 30);
    client.unpause(&admin);
    client.execute(&admin, &id);
    assert_eq!(client.get_platform_fee_bps(), 200);
}
