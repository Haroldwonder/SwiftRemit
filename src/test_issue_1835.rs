//! Tests for issue #1835 — `set_processing_timeout` emits `config_updated`.
//!
//! The setter replaced the recovery timeout silently, so neither an indexer nor
//! the admin audit log could see the timeout move.

#![cfg(test)]
extern crate std;

use crate::{SwiftRemitContract, SwiftRemitContractClient};
use soroban_sdk::{
    testutils::{Address as _, Events},
    token, Address, Env,
};

/// True when some emitted event carries exactly these two symbol topics.
/// Compared through the XDR, which is what the ledger actually holds.
fn has_event(env: &Env, t0: &str, t1: &str) -> bool {
    use soroban_sdk::xdr::{ContractEventBody, ScSymbol, ScVal, StringM};
    let sym0 = ScVal::Symbol(ScSymbol(StringM::try_from(t0).unwrap()));
    let sym1 = ScVal::Symbol(ScSymbol(StringM::try_from(t1).unwrap()));
    env.events().all().iter().any(|e| {
        if let ContractEventBody::V0(body) = &e.body {
            body.topics.len() >= 2 && body.topics[0] == sym0 && body.topics[1] == sym1
        } else {
            false
        }
    })
}

fn setup(env: &Env) -> (SwiftRemitContractClient, Address) {
    let admin = Address::generate(env);
    let token_admin = Address::generate(env);
    let token_sac = env
        .register_stellar_asset_contract_v2(token_admin.clone())
        .address();
    let _ = token::StellarAssetClient::new(env, &token_sac);

    let contract =
        SwiftRemitContractClient::new(env, &env.register_contract(None, SwiftRemitContract {}));
    contract.initialize(&admin, &token_sac, &250, &0, &0, &admin, &0);

    (contract, admin)
}

/// Changing the processing timeout announces the change.
#[test]
fn test_1835_set_processing_timeout_emits_an_event() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract, admin) = setup(&env);

    assert!(
        !has_event(&env, "config", "updated"),
        "nothing announced before the setter is called"
    );

    contract.set_processing_timeout(&admin, &7200u64);

    assert!(
        has_event(&env, "config", "updated"),
        "a processing-timeout change must be visible to indexers and the audit log"
    );
}

/// The stored configuration is what the caller asked for, so the event and the
/// state cannot disagree.
#[test]
fn test_1835_the_announced_change_is_the_stored_one() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract, admin) = setup(&env);

    contract.set_processing_timeout(&admin, &7200u64);

    assert_eq!(contract.get_processing_timeout(), 7200u64);
    assert!(has_event(&env, "config", "updated"));
}
