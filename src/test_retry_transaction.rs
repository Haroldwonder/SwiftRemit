#![cfg(test)]

use crate::{
    storage, ContractError, RemittanceStatus, SwiftRemitContract, SwiftRemitContractClient,
    TransactionState,
};
use soroban_sdk::{testutils::Address as _, token, Address, Env};

fn setup(env: &Env) -> (SwiftRemitContractClient<'_>, Address, Address) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let user = Address::generate(env);
    let agent = Address::generate(env);
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    token::StellarAssetClient::new(env, &asset).mint(&user, &10_000);

    let id = env.register_contract(None, SwiftRemitContract);
    let client = SwiftRemitContractClient::new(env, &id);
    client.initialize(&admin, &asset, &250, &0, &0, &admin);
    client.register_agent(&admin, &agent, &None);
    client.set_kyc_approved(&admin, &user, &true, &(env.ledger().timestamp() + 86_400));
    (client, user, agent)
}

fn rolled_back(env: &Env, expiry: Option<u64>) -> (SwiftRemitContractClient<'_>, u64) {
    let (client, user, agent) = setup(env);
    let tx = client.execute_transaction(&user, &agent, &1_000, &expiry);
    let id = tx.remittance_id.unwrap();
    client.cancel_remittance(&id);
    assert_eq!(client.get_transaction_status(&id).state, TransactionState::RolledBack);
    (client, id)
}

#[test]
fn test_retry_transaction_nonexistent_remittance_fails() {
    let env = Env::default();
    let (client, _, _) = setup(&env);
    assert!(matches!(
        client.try_retry_transaction(&999),
        Err(Ok(ContractError::TransactionNotFound))
    ));
}

#[test]
fn test_retry_transaction_non_rolled_back_fails() {
    let env = Env::default();
    let (client, user, agent) = setup(&env);
    let tx = client.execute_transaction(&user, &agent, &1_000, &None);
    let id = tx.remittance_id.unwrap();
    assert!(matches!(
        client.try_retry_transaction(&id),
        Err(Ok(ContractError::InvalidStatus))
    ));
    assert_eq!(client.get_remittance(&id).status, RemittanceStatus::Pending);
}

#[test]
fn test_retry_transaction_only_accepts_rolled_back_state() {
    let env = Env::default();
    let (client, id) = rolled_back(&env, None);
    let mut record = client.get_transaction_status(&id);
    // Seed intermediate states that cannot be observed between contract calls.
    for state in [
        TransactionState::Initial,
        TransactionState::EligibilityValidated,
        TransactionState::KycConfirmed,
        TransactionState::ContractCalled(id),
        TransactionState::AnchorInitiated(record.anchor_tx_id.unwrap()),
        TransactionState::RecordStored,
        TransactionState::Completed,
    ] {
        record.state = state;
        env.as_contract(&client.address, || {
            storage::set_transaction_record(&env, id, &record).unwrap();
        });
        assert!(matches!(
            client.try_retry_transaction(&id),
            Err(Ok(ContractError::InvalidStatus))
        ));
        assert_eq!(client.get_transaction_status(&id).state, record.state);
    }
}

#[test]
fn test_retry_transaction_on_rolled_back_succeeds() {
    let env = Env::default();
    let (client, id) = rolled_back(&env, None);
    let original = client.get_transaction_status(&id);
    let retry = client.retry_transaction(&id);
    assert_eq!(retry.state, TransactionState::Completed);
    assert_eq!(retry.user, original.user);
    assert_eq!(retry.agent, original.agent);
    assert_eq!(retry.amount, original.amount);
    assert!(retry.anchor_tx_id.is_some());
}

#[test]
fn test_retry_transaction_resets_state() {
    let env = Env::default();
    let (client, id) = rolled_back(&env, None);
    let mut record = client.get_transaction_status(&id);
    record.retry_count = 3;
    env.as_contract(&client.address, || {
        storage::set_transaction_record(&env, id, &record).unwrap();
    });
    let retry = client.retry_transaction(&id);
    assert_eq!(retry.retry_count, 0);
    assert_eq!(retry.state, TransactionState::Completed);
    assert_ne!(retry.anchor_tx_id, record.anchor_tx_id);
}

#[test]
fn test_retry_transaction_with_expiry() {
    let env = Env::default();
    let expiry = env.ledger().timestamp() + 3_600;
    let (client, id) = rolled_back(&env, Some(expiry));
    assert_eq!(client.get_remittance(&id).expiry, Some(expiry));
    let retry = client.retry_transaction(&id);
    assert_eq!(retry.state, TransactionState::Completed);
    // The controller retries with None instead of reusing the old deadline.
    assert_eq!(client.get_remittance(&retry.remittance_id.unwrap()).expiry, None);
}

#[test]
fn test_retry_transaction_preserves_remittance_id() {
    let env = Env::default();
    let (client, id) = rolled_back(&env, None);
    let retry_id = client.retry_transaction(&id).remittance_id.unwrap();

    // The original audit record keeps its ID. The new transfer has its own ID.
    assert_ne!(retry_id, id);
    assert_eq!(client.get_transaction_status(&id).remittance_id, Some(id));
    assert_eq!(client.get_remittance(&id).status, RemittanceStatus::Cancelled);
    assert_eq!(client.get_transaction_status(&retry_id).remittance_id, Some(retry_id));
    let replacement = client.get_remittance(&retry_id);
    assert_eq!(replacement.id, retry_id);
    assert_eq!(replacement.status, RemittanceStatus::Pending);
}
