//! SwiftRemit - A Soroban smart contract for cross-border remittance services.
// Initial commit: project setup and contract scaffolding
//!
//! This contract enables secure, fee-based remittance transactions between senders and agents,
//! with built-in duplicate settlement protection and expiry mechanisms.

#![no_std]
#[cfg(test)]
extern crate std;
mod abuse_protection;
mod asset_verification;
mod config;
mod debug;
mod error_handler;
mod errors;
mod events;
mod fee_management;
mod fee_service;
mod fee_strategy;
mod hashing;
mod health;
#[cfg(test)]
mod health_test;
mod contract_upgrade;
mod migration;
mod multisig;
mod netting;
mod rate_limit;
mod storage;
pub mod circuit_breaker;
pub mod circuit_breaker_storage;
#[cfg(all(test, feature = "legacy-tests"))]
mod test;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_batch_create;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_coverage_gaps;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_blacklist;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_escrow;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_escrow_lifecycle_property;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_agent_stats;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_fee_corridor;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_fee_strategy;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_fee_overflow;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_fee_property;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_integrator_fees;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_limits_and_proof;
mod test_issues_1656_1658_1659_1660;
mod test_issue_1618;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_migration;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_agent_migration;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_property;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_protocol_fee;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_roles;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_roles_simple;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_token_whitelist;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_transfer_state;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_transitions;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_treasury;
#[cfg(test)]
mod test_multisig;
#[cfg(test)]
mod test_volume_cap;
#[cfg(test)]
mod test_issue_1832;
#[cfg(test)]
mod test_issues_1826_1827_1828_1829;


mod transaction_controller;
mod transitions;
mod types;
mod validation;
mod verification;
#[cfg(test)]
mod verification_test;
mod recipient_verification;
mod oracle;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_recipient_verification;
mod governance;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_governance;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_governance_property;
#[cfg(test)]
mod test_governance_integration;
#[cfg(test)]
mod test_dispute;
#[cfg(test)]
mod test_features_589_592;
#[cfg(test)]
mod test_state_machine_property;
#[cfg(test)]
mod test_contract_upgrade;
#[cfg(test)]
mod test_contract_upgrade_governance;
#[cfg(test)]
mod test_invariants;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_circuit_breaker;
#[cfg(all(test, feature = "legacy-tests"))]
mod test_asset_verification;
#[cfg(test)]
mod test_fee_differential;
#[cfg(test)]
mod test_error_handler_exhaustiveness;
#[cfg(test)]
mod test_error_abi_discriminants;
#[cfg(test)]
mod fee_calculation_standalone_tests;
#[cfg(test)]
mod fee_service_property_tests;
#[cfg(test)]
mod test_fee_breakdown;

use soroban_sdk::{contract, contractimpl, token, Address, BytesN, Env, Map, String, Vec};

pub use abuse_protection::*;
pub use asset_verification::*;
pub use config::*;
pub use debug::*;
pub use error_handler::*;
pub use errors::ContractError;
pub use events::*;
pub use fee_management::*;
pub use fee_service::*;
pub use fee_strategy::*;
pub use hashing::*;
pub use migration::*;
pub use netting::*;
pub use rate_limit::*;
pub use storage::*;
pub use transaction_controller::*;
pub use transitions::*;
pub use oracle::{
    clear_oracle, configure_oracle, get_fx_rate_guarded, get_oracle_address, set_oracle_address,
    validate_rate, FxRate, ORACLE_STALENESS_LEDGERS, ORACLE_RATE_MIN_BPS, ORACLE_RATE_MAX_BPS,
};
pub use recipient_verification::{
    RecipientDetails, WalletRecipient, BankRecipient, RecipientHashRecord,
    RecipientHashMigrationEntry, VerificationOutcome,
    RECIPIENT_HASH_SCHEMA_VERSION, compute_recipient_hash,
};
pub use contract_upgrade::{
    UpgradeProposal, UpgradeStatus, UpgradeSimulationResult,
    MIN_ADMINS_FOR_UPGRADE, TIMELOCK_SECONDS,
};
pub use types::*;
pub use validation::*;
pub use verification::*;

/// Maximum number of entries accepted by `batch_set_kyc_approved` (#1857).
pub const MAX_KYC_BATCH_SIZE: u32 = 50;

/// Maximum page size accepted by the full-record remittance views (#1853).
pub const MAX_REMITTANCE_PAGE_SIZE: u32 = 100;

/// Emits `agent_suspended` when `agent`'s reputation is below the configured
/// minimum threshold (#1636).
///
/// Must only be called from a state-changing path that returns `Ok`, so the
/// event is not rolled back with the transaction.
fn emit_agent_suspended_if_below_min(env: &Env, agent: &Address) {
    let min_rep = storage::get_min_agent_reputation(env);
    if min_rep == 0 {
        return;
    }
    let rep = storage::compute_agent_reputation(&storage::get_agent_stats(env, agent));
    if rep < min_rep {
        events::emit_agent_suspended(env, agent.clone(), rep, min_rep);
    }
}

fn enforce_daily_send_limit(
    env: &Env,
    sender: &Address,
    currency: &String,
    country: &String,
    amount: i128,
) -> Result<(), ContractError> {
    let now = env.ledger().timestamp();
    let window_start = now.saturating_sub(DAILY_LIMIT_WINDOW_SECONDS);

    let transfers = get_user_transfers(env, sender);
    let mut pruned = Vec::new(env);
    let mut rolling_total: i128 = 0;

    for i in 0..transfers.len() {
        let record = transfers.get_unchecked(i);
        if record.timestamp > window_start {
            if record.currency == *currency && record.country == *country {
                rolling_total = rolling_total
                    .checked_add(record.amount)
                    .ok_or(ContractError::Overflow)?;
            }
            pruned.push_back(record);
        }
    }

    if let Some(limit_cfg) = get_daily_limit(env, currency, country) {
        let next_total = rolling_total
            .checked_add(amount)
            .ok_or(ContractError::Overflow)?;
        if next_total > limit_cfg.limit {
            return Err(ContractError::DailySendLimitExceeded);
        }
    }

    // #1644: The global limit must hold across every entrypoint, so it is
    // enforced here (the single choke point) in addition to the
    // destination-specific limit above.
    let global_currency = String::from_str(env, DEFAULT_DAILY_LIMIT_CURRENCY);
    let global_country = String::from_str(env, DEFAULT_DAILY_LIMIT_COUNTRY);
    if *currency != global_currency || *country != global_country {
        if let Some(global_cfg) = get_daily_limit(env, &global_currency, &global_country) {
            let mut global_total: i128 = 0;
            for i in 0..pruned.len() {
                let record = pruned.get_unchecked(i);
                if record.currency == global_currency && record.country == global_country {
                    global_total = global_total
                        .checked_add(record.amount)
                        .ok_or(ContractError::Overflow)?;
                }
            }
            let next_global_total = global_total
                .checked_add(amount)
                .ok_or(ContractError::Overflow)?;
            if next_global_total > global_cfg.limit {
                return Err(ContractError::DailySendLimitExceeded);
            }
        }
    }

    pruned.push_back(TransferRecord {
        timestamp: now,
        amount,
        currency: currency.clone(),
        country: country.clone(),
    });
    set_user_transfers(env, sender, &pruned);

    Ok(())
}

/// Releases a previously recorded transfer amount from the sender's rolling
/// daily-limit window (#1658).
///
/// On cancellation or expiry the funds are returned to the sender, so the
/// consumed capacity should be returned too. This function removes the
/// *oldest* matching `TransferRecord` whose `amount`, `currency`, and
/// `country` match the supplied values — exactly the record that
/// `enforce_daily_send_limit` appended at creation time.
///
/// Records that have already aged out of the window are pruned first, so
/// stale entries never inflate the released capacity.
fn release_daily_send_limit(
    env: &Env,
    sender: &Address,
    currency: &String,
    country: &String,
    amount: i128,
) {
    let now = env.ledger().timestamp();
    let window_start = now.saturating_sub(DAILY_LIMIT_WINDOW_SECONDS);

    let transfers = get_user_transfers(env, sender);
    let mut updated = Vec::new(env);
    let mut released = false;

    for i in 0..transfers.len() {
        let record = transfers.get_unchecked(i);
        // Drop records that have aged out of the window regardless.
        if record.timestamp <= window_start {
            continue;
        }
        // Remove the first matching record to release the capacity.
        if !released
            && record.amount == amount
            && record.currency == *currency
            && record.country == *country
        {
            released = true;
            continue;
        }
        updated.push_back(record);
    }

    if released {
        set_user_transfers(env, sender, &updated);
    }
}

/// Records a transfer against the sender's rolling daily-limit window for the
/// given currency/country pair, without enforcing any limit (#1644).
///
/// Used to mirror usage into the global (`USDC`/`GLOBAL`) bucket when a
/// remittance is created through a corridor-specific path, so the global limit
/// cannot be bypassed by routing through `create_remittance_with_corridor`.
fn record_daily_send_usage(
    env: &Env,
    sender: &Address,
    currency: &String,
    country: &String,
    amount: i128,
) {
    let now = env.ledger().timestamp();
    let window_start = now.saturating_sub(DAILY_LIMIT_WINDOW_SECONDS);

    let transfers = get_user_transfers(env, sender);
    let mut pruned = Vec::new(env);
    for i in 0..transfers.len() {
        let record = transfers.get_unchecked(i);
        if record.timestamp > window_start {
            pruned.push_back(record);
        }
    }

    pruned.push_back(TransferRecord {
        timestamp: now,
        amount,
        currency: currency.clone(),
        country: country.clone(),
    });
    set_user_transfers(env, sender, &pruned);
}

/// The main SwiftRemit contract for managing cross-border remittances.
///
/// This contract handles the complete lifecycle of remittance transactions including:
/// - Agent registration and management
/// - Remittance creation with automatic fee calculation
/// - Settlement confirmation with duplicate protection
/// - Cancellation and refund processing
/// - Platform fee collection and withdrawal
#[contract]
pub struct SwiftRemitContract;

// ============================================================================
// Configuration Constants
// ============================================================================
//
// These constants define validation limits and calculation parameters.
// They are intentionally hardcoded in the contract to ensure consistent
// on-chain behavior across all deployments.
//
// MAX_FEE_BPS: Maximum allowed fee in basis points (100% = 10000 bps)
// - This limit prevents accidentally setting fees above 100%
// - Used in initialize() and update_fee() for validation
// - Value: 10000 (represents 100%)
//
// FEE_DIVISOR: Divisor for converting basis points to actual fee amount
// - Formula: fee_amount = amount * fee_bps / FEE_DIVISOR
// - Used in create_remittance() for fee calculation
// - Value: 10000 (basis points scale)
//
// Configurable Values at Deployment:
// - initial fee_bps: Set during initialize(), can be any value 0-10000
//   This value can be configured via the INITIAL_FEE_BPS environment variable
//   in deployment scripts (deploy.sh, deploy.ps1)
//
// Runtime Configurable Values:
// - fee_bps: Can be updated by admin via update_fee()
// ============================================================================

// #1690 PAUSE POLICY
//
// Canonical source for the pause matrix documented in docs/RUNBOOK.md.
// Every entrypoint below is either gated by `validate_not_paused(&env)?` (which
// returns `ContractError::ContractPaused` while the circuit breaker is active)
// or intentionally left callable while paused. Keep this list in sync with the
// RUNBOOK table; CI checks the two against each other.
//
// BLOCKED while paused (call `validate_not_paused`):
//   - create_remittance
//   - confirm_payout
//   - cancel_remittance
//   - withdraw_fees
//   - withdraw_integrator_fees
//   - create_escrow
//   - release_escrow
//
// ALLOWED while paused (no pause check):
//   - refund_escrow            — senders must be able to reclaim their own escrow
//   - process_expired_escrows  — expiry refunds must keep flowing during an incident
//   - dispute / resolve        — dispute lifecycle must not be frozen by a pause
//   - all read-only views (get_*, is_*, compute_settlement_hash, get_fee_breakdown, …)
//   - admin / governance entrypoints (pause, unpause, emergency_*, vote_unpause,
//     set_pause_timelock, set_unpause_quorum, set_cooldown_period, propose_*,
//     approve_*, execute_*, migrate_to_governance, propose, vote, execute, …)
//   - multisig and upgrade governance entrypoints
//   - migration export/import entrypoints
//   - blacklist / KYC / asset-verification admin setters
//
// Rationale: a pause is an incident-response tool for outbound value transfer.
// It must never trap user funds (refunds and expiry stay open) and must never
// prevent the admins from unpausing or upgrading the contract.

#[contractimpl]
impl SwiftRemitContract {
    fn set_blacklist_status(
        env: &Env,
        caller: Address,
        user: Address,
        blacklisted: bool,
    ) -> Result<(), ContractError> {
        require_admin(env, &caller)?;

        set_user_blacklisted(&env, &user, blacklisted);

        if blacklisted {
            emit_user_blacklisted(env, user, caller.clone());
        } else {
            emit_user_removed_from_blacklist(env, user, caller.clone());
        }

        Ok(())
    }

    /// Initializes the contract with admin, token, and fee configuration.
    ///
    /// This function can only be called once. It sets up the contract's core parameters
    /// and initializes all counters and accumulators to zero.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `admin` - Address that will have administrative privileges
    /// * `usdc_token` - Address of the USDC token contract used for transactions
    /// * `fee_bps` - Platform fee in basis points (1 bps = 0.01%, max 10000 = 100%)
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Contract successfully initialized
    /// * `Err(ContractError::AlreadyInitialized)` - Contract was already initialized
    /// * `Err(ContractError::InvalidFeeBps)` - Fee exceeds maximum allowed (10000 bps)
    ///
    /// # Examples
    ///
    /// ```ignore
    /// contract.initialize(env, admin_addr, usdc_addr, 250); // 2.5% fee
    /// ```
    pub fn initialize(
        env: Env,
        admin: Address,
        usdc_token: Address,
        fee_bps: u32,
        rate_limit_cooldown: u64,
        protocol_fee_bps: u32,
        treasury: Address,
    ) -> Result<(), ContractError> {
        // Centralized validation before business logic
        validate_initialize_request(&env, &admin, &usdc_token, fee_bps)?;

        // Set legacy admin for backward compatibility
        set_admin(&env, &admin);

        // Initialize new admin role system
        set_admin_role(&env, &admin, true);
        set_admin_count(&env, 1);

        // Assign Admin role to initial admin
        assign_role(&env, &admin, &Role::Admin);

        set_usdc_token(&env, &usdc_token);
        set_token_whitelisted(&env, &usdc_token, true);
        set_platform_fee_bps(&env, fee_bps);
        set_token_fee_bps(&env, &usdc_token, fee_bps)?;
        set_fee_strategy(&env, &FeeStrategy::Percentage(fee_bps));
        set_remittance_counter(&env, 0);
        set_accumulated_fees(&env, 0);
        set_rate_limit_cooldown(&env, rate_limit_cooldown);
        set_escrow_counter(&env, 0);
        set_escrow_ttl(&env, 0);

        // Initialize protocol fee and treasury
        set_protocol_fee_bps(&env, protocol_fee_bps)?;
        set_treasury(&env, &treasury);

        // Initialize rate limiting with default configuration
        init_rate_limit(&env);

        log_initialize(&env, &admin, &usdc_token, fee_bps);

        Ok(())
    }

    /// Registers a new agent authorized to receive remittance payouts.
    ///
    /// Only the contract admin can register agents. Registered agents can confirm
    /// payouts for remittances assigned to them.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `agent` - Address to register as an authorized agent
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Agent successfully registered
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    /// * `Err(ContractError::UserBlacklisted)` - `agent` is blacklisted (#1841)
    /// * `Err(ContractError::AgentAlreadyRegistered)` - `agent` is already registered
    ///
    /// # Blacklisting after registration (#1841)
    ///
    /// Blacklisting an address that is already a registered agent does **not**
    /// revoke the registration or the `Settler` role. Instead the blacklist is
    /// enforced at settlement time: `confirm_payout`, partial payout and batch
    /// settlement all reject a blacklisted agent with `UserBlacklisted`, so the
    /// agent cannot move funds while blacklisted. Removing the address from the
    /// blacklist restores its ability to settle. Use `remove_agent` to revoke
    /// the registration itself.
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    pub fn register_agent(env: Env, caller: Address, agent: Address, kyc_hash: Option<soroban_sdk::BytesN<32>>) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        // #1841: A blacklisted address must never be onboarded as an agent.
        // Checked before any state mutation so a rejected call leaves no trace.
        if is_user_blacklisted(&env, &agent) {
            return Err(ContractError::UserBlacklisted);
        }

        if is_agent_registered(&env, &agent) {
            return Err(ContractError::AgentAlreadyRegistered);
        }

        set_agent_registered(&env, &agent, true);
        assign_role(&env, &agent, &Role::Settler);

        if let Some(ref hash) = kyc_hash {
            set_agent_kyc_hash(&env, &agent, hash);
        }

        // Event: Agent registered - Fires when admin adds a new agent to the approved list
        // Used by off-chain systems to track which addresses can confirm payouts
        emit_agent_registered(&env, agent, caller.clone(), kyc_hash);

        Ok(())
    }

    /// Updates the KYC metadata hash stored for an already-registered agent.
    ///
    /// Only the contract admin can update an agent's KYC hash. The agent must
    /// already be registered; use `register_agent` to onboard a new agent.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `caller` - Address of the admin authorizing the update
    /// * `agent` - Address of the registered agent
    /// * `kyc_hash` - New KYC metadata hash to store
    ///
    /// # Returns
    ///
    /// * `Ok(())` - KYC hash successfully updated
    /// * `Err(ContractError::AgentNotRegistered)` - Agent is not registered
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    pub fn update_agent_kyc_hash(
        env: Env,
        caller: Address,
        agent: Address,
        kyc_hash: soroban_sdk::BytesN<32>,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        if !is_agent_registered(&env, &agent) {
            return Err(ContractError::AgentNotRegistered);
        }

        set_agent_kyc_hash(&env, &agent, &kyc_hash);

        Ok(())
    }

    /// Removes an agent's authorization to receive remittance payouts.
    ///
    /// Only the contract admin can remove agents. Removed agents cannot confirm
    /// new payouts, but existing remittances assigned to them remain valid.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `agent` - Address of the agent to remove
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Agent successfully removed
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    pub fn remove_agent(env: Env, caller: Address, agent: Address) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        set_agent_registered(&env, &agent, false);
        remove_role(&env, &agent, &Role::Settler);

        // Event: Agent removed - Fires when admin removes an agent from the approved list
        // Used by off-chain systems to revoke payout confirmation privileges
        emit_agent_removed(&env, agent, caller.clone());

        Ok(())
    }

    /// Updates the platform fee rate.
    ///
    /// Only the contract admin can update the fee. The new fee applies to all
    /// remittances created after the update.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `fee_bps` - New platform fee in basis points (1 bps = 0.01%, max 10000 = 100%)
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Fee successfully updated
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    /// * `Err(ContractError::InvalidFeeBps)` - Fee exceeds maximum allowed (10000 bps)
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    pub fn update_fee(env: Env, caller: Address, fee_bps: u32) -> Result<(), ContractError> {
        // Centralized validation
        validate_update_fee_request(fee_bps)?;

        require_admin(&env, &caller)?;

        set_platform_fee_bps(&env, fee_bps);
        set_fee_strategy(&env, &FeeStrategy::Percentage(fee_bps));
        emit_fee_updated(&env, fee_bps);

        log_update_fee(&env, fee_bps);

        Ok(())
    }

    // ─── Oracle functions (SR-022) ───────────────────────────────────────────

    /// Configures the on-chain FX rate oracle address.
    ///
    /// The oracle contract must expose a `rate() -> (u32, u32)` function returning
    /// `(rate_bps, published_ledger)`. Once set, callers can read the current FX rate
    /// via `get_oracle_rate()` and the rate is logged alongside new remittances when
    /// the `oracle` feature flag is enabled.
    ///
    /// Passing a staleness window of `0` retains the current window (or the default
    /// of `ORACLE_STALENESS_LEDGERS` if not previously set).
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    ///
    /// # Errors
    ///
    /// * `ContractError::InvalidOracleAddress` — the oracle address is the contract
    ///   itself or is otherwise invalid.
    /// * `ContractError::Unauthorized` — caller is not an admin.
    pub fn set_oracle(
        env: Env,
        caller: Address,
        oracle: Address,
        staleness_window_ledgers: Option<u32>,
    ) -> Result<(), ContractError> {
        caller.require_auth();
        require_admin(&env, &caller)?;

        // Validate and store oracle address.
        oracle::configure_oracle(&env, &oracle)?;

        // Update staleness window if explicitly provided.
        if let Some(window) = staleness_window_ledgers {
            if window > 0 {
                oracle::set_staleness_window(&env, window);
            }
        }

        Ok(())
    }

    /// Removes the configured oracle address and staleness window.
    ///
    /// After clearing, `get_oracle()` returns `None` and `get_oracle_rate()`
    /// returns `Ok(None)`, so callers fall back to off-chain FX rates.
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    ///
    /// # Errors
    ///
    /// * `ContractError::Unauthorized` — caller is not an admin.
    pub fn clear_oracle(env: Env, caller: Address) -> Result<(), ContractError> {
        caller.require_auth();
        require_admin(&env, &caller)?;

        oracle::clear_oracle(&env);
        emit_oracle_cleared(&env, caller);

        Ok(())
    }

    /// Returns the currently configured oracle address, if any.
    ///
    /// Returns `Ok(None)` when no oracle has been configured (the default state).
    /// When the oracle is not configured, all remittance operations continue to use
    /// off-chain FX rates from the backend service — existing behaviour is unchanged.
    pub fn get_oracle(env: Env) -> Result<Option<Address>, ContractError> {
        Ok(oracle::get_oracle_address(&env))
    }

    /// Reads the current FX rate from the configured oracle.
    ///
    /// Returns `Ok(None)` when no oracle is configured.
    /// Returns `Err(ContractError::InvalidOracleAddress)` when the oracle is
    /// configured but the rate is stale (older than the staleness window) or
    /// out of the acceptable bounds `[ORACLE_RATE_MIN_BPS, ORACLE_RATE_MAX_BPS]`.
    ///
    /// This function is read-only and does not modify contract state.
    pub fn get_oracle_rate(env: Env) -> Result<Option<u32>, ContractError> {
        match oracle::get_fx_rate_guarded(&env)? {
            Some(rate) => Ok(Some(rate.rate_bps)),
            None => Ok(None),
        }
    }

    /// Creates a new remittance transaction, supporting optional off-chain proof validation.
    ///
    /// Transfers the specified amount from the sender to the contract, calculates
    /// platform and corridor fees, and creates a pending remittance record. The agent can later
    /// confirm the payout to receive the amount minus fees.
    ///
    /// # Proof Validation Configuration
    ///
    /// When `settlement_config` is provided:
    /// * `settlement_config.require_proof` - When `true`, enforces that [`Self::confirm_payout`]
    ///   cannot release funds without cryptographic verification of off-chain or oracle conditions.
    /// * `settlement_config.oracle_address` - The designated oracle/signer address authorized
    ///   to attest to off-chain completion. If `require_proof` is `true`, `oracle_address` must
    ///   be `Some(Address)`, otherwise fails with [`ContractError::InvalidOracleAddress`].
    ///
    /// When proof validation is required:
    /// 1. The configuration is stored in the [`Remittance`] record.
    /// 2. A deterministic payout commitment is computed from canonical remittance fields and stored on-chain.
    /// 3. Payout confirmation via [`Self::confirm_payout`] requires proof matching this commitment.
    ///
    /// For backward compatibility, when `settlement_config` is `None` or `require_proof` is `false`,
    /// proof validation is not enforced, and standard agent authorization is used.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `sender` - Address initiating the remittance
    /// * `agent` - Address of the registered agent who will receive the payout
    /// * `amount` - Amount to remit (must be positive)
    /// * `expiry` - Optional expiry timestamp (seconds since epoch) after which settlement fails
    /// * `token` - Optional asset token address (defaults to USDC if `None`)
    /// * `idempotency_key` - Optional idempotency key preventing duplicate remittance creation
    /// * `settlement_config` - Optional [`SettlementConfig`] for off-chain proof validation
    /// * `recipient_hash` - Optional SHA-256 hash of recipient details
    /// * `integrator` - Optional partner/integrator address for fee accrual
    ///
    /// # Returns
    ///
    /// * `Ok(remittance_id)` - Unique ID of the created remittance
    /// * `Err(ContractError::InvalidOracleAddress)` - `require_proof` is `true` but `oracle_address` is `None`
    /// * `Err(ContractError::InvalidAmount)` - Amount is zero or negative
    /// * `Err(ContractError::AgentNotRegistered)` - Specified agent is not registered
    /// * `Err(ContractError::BelowMinReputation)` - Agent reputation is below the minimum threshold
    /// * `Err(ContractError::TokenNotWhitelisted)` - Specified token is not whitelisted
    /// * `Err(ContractError::SuspiciousAsset)` - Specified token is flagged as suspicious
    /// * `Err(ContractError::IdempotencyConflict)` - Idempotency key reused with mismatched payload
    /// * `Err(ContractError::MigrationInProgress)` - Contract migration is active
    /// * `Err(ContractError::ContractPaused)` - Contract circuit breaker is active
    /// * `Err(ContractError::RateLimitExceeded)` - Sender exceeded rate limits
    /// * `Err(ContractError::DailyLimitExceeded)` - Daily sending limit exceeded
    /// * `Err(ContractError::Overflow)` - Arithmetic overflow in fee or counter calculation
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    ///
    /// # Authorization
    ///
    /// Requires authentication from the sender address.
    pub fn create_remittance(
        env: Env,
        sender: Address,
        agent: Address,
        amount: i128,
        expiry: Option<u64>,
        token: Option<Address>,
        idempotency_key: Option<String>,
        settlement_config: Option<SettlementConfig>,
        recipient_hash: Option<BytesN<32>>,
        integrator: Option<Address>,
    ) -> Result<u64, ContractError> {
        Self::create_remittance_internal(
            env,
            sender,
            agent,
            amount,
            expiry,
            token,
            idempotency_key,
            settlement_config,
            recipient_hash,
            integrator,
            None,
            None,
        )
    }

    /// Shared internal implementation behind [`Self::create_remittance`],
    /// [`Self::create_settlement`] and [`Self::create_remittance_with_corridor`].
    ///
    /// When `from_country`/`to_country` identify a configured fee corridor, that
    /// corridor's fee strategy is applied; otherwise the global strategy is used.
    #[allow(clippy::too_many_arguments)]
    fn create_remittance_internal(
        env: Env,
        sender: Address,
        agent: Address,
        amount: i128,
        expiry: Option<u64>,
        token: Option<Address>,
        idempotency_key: Option<String>,
        settlement_config: Option<SettlementConfig>,
        recipient_hash: Option<BytesN<32>>,
        integrator: Option<Address>,
        from_country: Option<String>,
        to_country: Option<String>,
    ) -> Result<u64, ContractError> {
        if crate::storage::is_migration_in_progress(&env) {
            return Err(ContractError::MigrationInProgress);
        }
        // #1264: Block new escrow creation while the circuit-breaker is active.
        validate_not_paused(&env)?;
        validate_create_remittance_request(&env, &sender, &agent, amount)?;
        // #1633: Reject an expiry that is already in the past (or now).
        validate_expiry(&env, expiry)?;

        // Enforce minimum agent reputation threshold (#591)
        let min_rep = storage::get_min_agent_reputation(&env);
        if min_rep > 0 {
            let rep = storage::compute_agent_reputation(&storage::get_agent_stats(&env, &agent));
            if rep < min_rep {
                // #1636: do not emit here — this path returns Err and the event
                // would be rolled back. Suspension is emitted from the successful
                // state-changing paths (mark_failed / raise_dispute) and is
                // observable via `is_agent_suspended`.
                return Err(ContractError::BelowMinReputation);
            }
        }

        let token_address = match token {
            Some(addr) => addr,
            None => get_usdc_token(&env)?,
        };
        if !is_token_whitelisted(&env, &token_address) {
            return Err(ContractError::TokenNotWhitelisted);
        }

        // SR-124: Reject tokens that have been flagged as suspicious by the
        // off-chain verification service. Tokens with no verification record at all
        // (AssetNotFound) are not blocked — only an explicit Suspicious flag blocks.
        if let Some((asset_code, issuer)) = storage::get_token_asset_info(&env, &token_address) {
            if let Ok(verification) = get_asset_verification(&env, &asset_code, &issuer) {
                if verification.status == VerificationStatus::Suspicious {
                    return Err(ContractError::SuspiciousAsset);
                }
            }
        }

        sender.require_auth();

        // #1634: Replay existing requests immediately after auth, before any limit
        // state (rate limit, daily limit, corridor volume) is enforced or mutated.
        if let Some(ref key) = idempotency_key {
            if let Some(record) = storage::get_idempotency_record(&env, key) {
                let request_hash = hashing::compute_request_hash(
                    &env,
                    &sender,
                    &agent,
                    amount,
                    expiry,
                    &token,
                    &settlement_config,
                    &recipient_hash,
                    &integrator,
                );
                if request_hash != record.request_hash {
                    return Err(ContractError::IdempotencyConflict);
                }
                return Ok(record.remittance_id);
            }
        }

        // SR-123: Apply abuse-protection sliding-window rate limit and cooldown for Transfer.
        abuse_protection::check_rate_limit(&env, &sender, ActionType::Transfer)?;
        check_cooldown(&env, &sender, ActionType::Transfer)?;

        let limit_currency = String::from_str(&env, DEFAULT_DAILY_LIMIT_CURRENCY);
        let limit_country = to_country
            .clone()
            .unwrap_or_else(|| String::from_str(&env, DEFAULT_DAILY_LIMIT_COUNTRY));
        enforce_daily_send_limit(&env, &sender, &limit_currency, &limit_country, amount)?;

        // #839: Check and increment corridor volume against the admin-configured cap.
        // Both from/to default to "GLOBAL" so the cap covers all traffic when no
        // corridor-specific routing is provided.
        storage::check_and_increment_corridor_volume(
            &env,
            &limit_currency,
            &limit_country,
            amount,
        )?;

        // Task 4.2: Validate that if settlement_config.require_proof is true, then oracle_address must be Some(Address)
        // Validate settlement config
        if let Some(ref config) = settlement_config {
            if config.require_proof && config.oracle_address.is_none() {
                return Err(ContractError::InvalidOracleAddress);
            }
        }

        // Use centralized fee service with sender-specific rolling volume discounts,
        // applying a configured corridor fee strategy when one matches.
        let corridor = match (&from_country, &to_country) {
            (Some(from), Some(to)) => storage::get_fee_corridor(&env, from, to),
            _ => None,
        };
        let fee = fee_service::calculate_fees_with_breakdown_for_sender(
            &env,
            &sender,
            amount,
            Some(&token_address),
            corridor.as_ref(),
        )?
        .platform_fee;

        let token_client = token::Client::new(&env, &token_address);
        token_client.transfer(&sender, &env.current_contract_address(), &amount);

        // SR-123: Record the Transfer action for cooldown tracking (only after funds locked).
        record_action(&env, &sender, ActionType::Transfer);

        let counter = get_remittance_counter(&env)?;
        let remittance_id = counter.checked_add(1).ok_or(ContractError::Overflow)?;

        let created_at = env.ledger().timestamp();
        let expiry_window = storage::get_remittance_expiry_window(&env);
        let expires_at = if expiry_window > 0 {
            Some(created_at.saturating_add(expiry_window))
        } else {
            None
        };
        let remittance = Remittance {
            id: remittance_id,
            sender: sender.clone(),
            agent: agent.clone(),
            amount,
            fee,
            protocol_fee: 0,
            status: RemittanceStatus::Pending,
            expiry,
            settlement_config: settlement_config.clone().into(),
            token: token_address.clone(),
            created_at,
            failed_at: None,
            dispute_evidence: None.into(),
            expires_at,
        };

        let payout_commitment = compute_payout_commitment(&env, &remittance);

        set_remittance(&env, remittance_id, &remittance);
        set_payout_commitment(&env, remittance_id, &payout_commitment);
        set_remittance_counter(&env, remittance_id);
        storage::record_sender_volume(&env, &sender, amount, env.ledger().timestamp())?;

        // #1263: Record integrator so confirm_payout can accrue fees to their balance.
        if let Some(ref intg) = integrator {
            storage::set_remittance_integrator(&env, remittance_id, intg);
        }

        // Store recipient hash if provided (Task 7.1)
        if let Some(ref hash) = recipient_hash {
            recipient_verification::store_recipient_hash(&env, remittance_id, hash)?;
        }

        // Increment analytics counter
        storage::increment_remittance_count(&env)?;

        // Index this remittance under the sender and agent for paginated queries
        storage::append_sender_remittance(&env, &sender, remittance_id);
        storage::append_agent_remittance(&env, &agent, remittance_id);
        // Set initial transfer state
        set_transfer_state(&env, remittance_id, RemittanceStatus::Pending)?;

        // Store idempotency record if key provided
        if let Some(key) = idempotency_key {
            let request_hash = hashing::compute_request_hash(
                &env,
                &sender,
                &agent,
                amount,
                expiry,
                &token,
                &settlement_config,
                &recipient_hash,
                &integrator,
            );
            let ttl = storage::get_idempotency_ttl(&env);
            let expires_at = env
                .ledger()
                .timestamp()
                .checked_add(ttl)
                .ok_or(ContractError::Overflow)?;

            let record = IdempotencyRecord {
                key: key.clone(),
                request_hash,
                remittance_id,
                created_at: env.ledger().timestamp(),
                expires_at,
            };
            storage::set_idempotency_record(&env, &key, &record);
            storage::set_remittance_idempotency_key(&env, remittance_id, &key);
        }

        Ok(remittance_id)
    }

    /// Creates a new settlement transaction, supporting off-chain verification proof configuration.
    ///
    /// This function acts as the settlement creation entrypoint (and external/legacy alias
    /// for [`Self::create_remittance`]). It escrows the settlement `amount` from the `sender`,
    /// assesses platform and corridor fees, records a pending settlement, and configures optional
    /// off-chain cryptographic proof requirements before payout confirmation.
    ///
    /// # Proof Validation Configuration
    ///
    /// When `settlement_config` is provided:
    /// * `settlement_config.require_proof` - When `true`, enforces that [`Self::confirm_payout`]
    ///   cannot release funds without cryptographic verification of off-chain or oracle conditions.
    /// * `settlement_config.oracle_address` - The designated oracle/signer address authorized
    ///   to attest to off-chain completion. If `require_proof` is `true`, `oracle_address` must
    ///   be `Some(Address)`. Providing `require_proof = true` with `oracle_address = None`
    ///   fails immediately with [`ContractError::InvalidOracleAddress`].
    ///
    /// When proof validation is required:
    /// 1. The settlement configuration is persisted in the [`Remittance`] record.
    /// 2. A deterministic payout commitment hash is derived from the canonical settlement fields
    ///    (`id`, `sender`, `agent`, `amount`, `fee`, `expiry`) and stored on-chain.
    /// 3. Payout confirmation via [`Self::confirm_payout`] will strictly require a valid proof
    ///    matching this commitment and signed by the configured `oracle_address`.
    ///
    /// For backward compatibility, when `settlement_config` is `None` or `require_proof` is `false`,
    /// proof validation is not enforced, and payout confirmation proceeds under standard agent
    /// authorization.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment.
    /// * `sender` - Address initiating the settlement and funding the escrow.
    /// * `agent` - Address of the registered payout agent.
    /// * `amount` - Amount to settle (must be positive).
    /// * `expiry` - Optional expiry timestamp (seconds since Unix epoch) after which settlement fails.
    /// * `token` - Optional asset token address (defaults to USDC when `None`).
    /// * `idempotency_key` - Optional idempotency key preventing duplicate settlement creation.
    /// * `settlement_config` - Optional [`SettlementConfig`] defining proof validation requirements
    ///   and authorized oracle address.
    /// * `recipient_hash` - Optional SHA-256 hash of recipient details for privacy-preserving routing.
    /// * `integrator` - Optional partner/integrator address for fee-sharing accrual.
    ///
    /// # Returns
    ///
    /// * `Ok(u64)` - Unique ID of the created settlement.
    /// * `Err(ContractError::InvalidOracleAddress)` - `require_proof` is `true` but `oracle_address` is `None`.
    /// * `Err(ContractError::InvalidAmount)` - Amount is non-positive or exceeds maximum allowable transfer.
    /// * `Err(ContractError::AgentNotRegistered)` - Designated agent is not registered.
    /// * `Err(ContractError::BelowMinReputation)` - Agent reputation is below the minimum threshold.
    /// * `Err(ContractError::TokenNotWhitelisted)` - Specified token is not whitelisted.
    /// * `Err(ContractError::SuspiciousAsset)` - Specified token is flagged as suspicious by asset verification.
    /// * `Err(ContractError::IdempotencyConflict)` - Idempotency key reused with mismatched request parameters.
    /// * `Err(ContractError::MigrationInProgress)` - Contract migration is currently in progress.
    /// * `Err(ContractError::ContractPaused)` - Contract circuit breaker is currently active.
    /// * `Err(ContractError::RateLimitExceeded)` - Sender exceeded rate limits.
    /// * `Err(ContractError::DailyLimitExceeded)` - Sender daily volume limit exceeded.
    /// * `Err(ContractError::Overflow)` - Arithmetic overflow during fee or counter calculations.
    /// * `Err(ContractError::NotInitialized)` - Contract is not initialized.
    ///
    /// # Authorization
    ///
    /// Requires authentication from the `sender` address (`sender.require_auth()`).
    pub fn create_settlement(
        env: Env,
        sender: Address,
        agent: Address,
        amount: i128,
        expiry: Option<u64>,
        token: Option<Address>,
        idempotency_key: Option<String>,
        settlement_config: Option<SettlementConfig>,
        recipient_hash: Option<BytesN<32>>,
        integrator: Option<Address>,
    ) -> Result<u64, ContractError> {
        Self::create_remittance(
            env, sender, agent, amount, expiry, token, idempotency_key, settlement_config, recipient_hash, integrator
        )
    }

    /// Creates a remittance using corridor-specific fees when available.
    ///
    /// If a corridor is configured for the given country pair, its fee strategy
    /// is used instead of the global strategy. Falls back to global if not found.
    ///
    /// Shares the same internal create implementation as [`Self::create_remittance`],
    /// so `token`, `idempotency_key`, `recipient_hash` and `integrator` behave identically.
    ///
    /// # Arguments
    ///
    /// * `from_country` / `to_country` - Optional country pair used to look up a fee corridor
    /// * `token` - Optional asset token address (defaults to USDC if `None`)
    /// * `idempotency_key` - Optional idempotency key preventing duplicate remittance creation
    /// * `recipient_hash` - Optional SHA-256 hash of recipient details
    /// * `integrator` - Optional partner/integrator address for fee accrual
    pub fn create_remittance_with_corridor(
        env: Env,
        sender: Address,
        agent: Address,
        amount: i128,
        expiry: Option<u64>,
        from_country: Option<String>,
        to_country: Option<String>,
        settlement_config: Option<SettlementConfig>,
        token: Option<Address>,
        idempotency_key: Option<String>,
        recipient_hash: Option<BytesN<32>>,
        integrator: Option<Address>,
    ) -> Result<u64, ContractError> {
        Self::create_remittance_internal(
            env,
            sender,
            agent,
            amount,
            Some(&get_usdc_token(&env)?),
            corridor.as_ref(),
        )?
        .platform_fee;

        let usdc_token = get_usdc_token(&env)?;
        let token_client = token::Client::new(&env, &usdc_token);
        token_client.transfer(&sender, &env.current_contract_address(), &amount);

        let counter = get_remittance_counter(&env)?;
        let remittance_id = counter.checked_add(1).ok_or(ContractError::Overflow)?;

        let corridor_created_at = env.ledger().timestamp();
        let corridor_expiry_window = storage::get_remittance_expiry_window(&env);
        let corridor_expires_at = if corridor_expiry_window > 0 {
            Some(corridor_created_at.saturating_add(corridor_expiry_window))
        } else {
            None
        };
        let remittance = Remittance {
            id: remittance_id,
            sender: sender.clone(),
            agent: agent.clone(),
            amount,
            fee,
            protocol_fee: 0,
            status: RemittanceStatus::Pending,
            expiry,
            token,
            idempotency_key,
            settlement_config,
            recipient_hash,
            integrator,
            from_country,
            to_country,
        )
    }

    /// Creates multiple remittances in a single atomic batch operation.
    ///
    /// This function allows high-volume senders to create multiple remittances
    /// at once, reducing transaction costs by batching the token transfer.
    /// All entries are validated before any state changes occur.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `sender` - Address of the sender initiating the batch
    /// * `entries` - Vector of BatchCreateEntry structs containing remittance details
    ///
    /// # Returns
    ///
    /// * `Ok(Vec<u64>)` - Vector of created remittance IDs
    /// * `Err(ContractError)` - If any entry fails validation or batch size exceeds limit
    ///
    /// # Errors
    ///
    /// * `ContractError::InvalidBatchSize` - Batch is empty or exceeds MAX_BATCH_SIZE (100)
    /// * `ContractError::InvalidAmount` - Any entry has zero or negative amount
    /// * `ContractError::AgentNotRegistered` - Any agent is not registered
    /// * `ContractError::BelowMinReputation` - Any agent's reputation is below the minimum threshold
    /// * `ContractError::UserBlacklisted` - Sender is blacklisted
    /// * `ContractError::DailySendLimitExceeded` - Total amount exceeds daily limit
    /// * `ContractError::TokenNotWhitelisted` - Settlement token is not whitelisted
    /// * `ContractError::SuspiciousAsset` - Settlement token is flagged as suspicious
    /// * `ContractError::Overflow` - Arithmetic overflow in amount calculation
    ///
    /// # Authorization
    ///
    /// Requires authentication from the sender address.
    pub fn batch_create_remittances(
        env: Env,
        sender: Address,
        entries: Vec<BatchCreateEntry>,
    ) -> Result<Vec<u64>, ContractError> {
        if crate::storage::is_migration_in_progress(&env) {
            return Err(ContractError::MigrationInProgress);
        }
        // #1264: Block batch escrow creation while the circuit-breaker is active.
        validate_not_paused(&env)?;

        // Validate batch size
        let batch_size = entries.len();
        if batch_size == 0 || batch_size > MAX_BATCH_SIZE {
            return Err(ContractError::InvalidBatchSize);
        }

        sender.require_auth();

        // #1638: Apply abuse-protection sliding-window rate limit and cooldown for
        // Transfer, weighted by the number of entries in the batch, so a batch
        // cannot bypass the per-action budget enforced by `create_remittance`.
        abuse_protection::check_rate_limit_weighted(
            &env,
            &sender,
            ActionType::Transfer,
            batch_size,
        )?;
        check_cooldown(&env, &sender, ActionType::Transfer)?;

        // Validate all entries and accumulate total before any state changes
        let mut total_amount: i128 = 0;
        // #1640: Enforce minimum-agent-reputation gate per entry (parity with
        // create_remittance and create_remittance_with_corridor).
        let min_rep = storage::get_min_agent_reputation(&env);
        for i in 0..batch_size {
            let entry = entries.get_unchecked(i);
            validate_create_remittance_request(&env, &sender, &entry.agent, entry.amount)?;
            if min_rep > 0 {
                let rep =
                    storage::compute_agent_reputation(&storage::get_agent_stats(&env, &entry.agent));
                if rep < min_rep {
                    events::emit_agent_suspended(&env, entry.agent.clone(), rep, min_rep);
                    return Err(ContractError::BelowMinReputation);
                }
            }
            total_amount = total_amount
                .checked_add(entry.amount)
                .ok_or(ContractError::Overflow)?;
        }

        // Pre-validate the entire batch total against the daily limit atomically (#611)
        // This ensures no partial batch can sneak past the limit one entry at a time
        let default_currency = String::from_str(&env, DEFAULT_DAILY_LIMIT_CURRENCY);
        let default_country = String::from_str(&env, DEFAULT_DAILY_LIMIT_COUNTRY);
        enforce_daily_send_limit(&env, &sender, &default_currency, &default_country, total_amount)?;

        // #1639: Enforce the corridor volume cap once for the whole batch so it
        // cannot be bypassed by splitting volume across batched entries.
        storage::check_and_increment_corridor_volume(
            &env,
            &default_currency,
            &default_country,
            total_amount,
        )?;

        // Transfer total amount in a single token transfer
        let usdc_token = get_usdc_token(&env)?;
        if !is_token_whitelisted(&env, &usdc_token) {
            return Err(ContractError::TokenNotWhitelisted);
        }
        if let Some((asset_code, issuer)) = storage::get_token_asset_info(&env, &usdc_token) {
            if let Ok(verification) = get_asset_verification(&env, &asset_code, &issuer) {
                if verification.status == VerificationStatus::Suspicious {
                    return Err(ContractError::SuspiciousAsset);
                }
            }
        }

        // Transfer total amount in a single token transfer
        let token_client = token::Client::new(&env, &usdc_token);
        token_client.transfer(&sender, &env.current_contract_address(), &total_amount);

        // #1638: Record the Transfer action for cooldown tracking (only after funds locked).
        record_action(&env, &sender, ActionType::Transfer);

        // Create all remittances
        let mut remittance_ids = Vec::new(&env);
        let mut counter = get_remittance_counter(&env)?;
        // #840: Cache timestamp and prior volume once before the loop to avoid
        // redundant ledger reads on every iteration.
        let now = env.ledger().timestamp();
        let prior_volume = storage::get_sender_rolling_volume(&env, &sender, now);
        let mut cumulative_volume = prior_volume;

        for i in 0..batch_size {
            let entry = entries.get_unchecked(i);
            counter = counter.checked_add(1).ok_or(ContractError::Overflow)?;
            let remittance_id = counter;

            // Calculate fee for this entry using the sender's rolling volume and batch cumulative amount.
            let total_volume = cumulative_volume
                .checked_add(entry.amount)
                .ok_or(ContractError::Overflow)?;
            let fee = fee_service::calculate_platform_fee_for_volume(
                &env,
                entry.amount,
                Some(&usdc_token),
                total_volume,
            )?;
            cumulative_volume = total_volume;

            let batch_created_at = env.ledger().timestamp();
            let batch_expiry_window = storage::get_remittance_expiry_window(&env);
            let batch_expires_at = if batch_expiry_window > 0 {
                Some(batch_created_at.saturating_add(batch_expiry_window))
            } else {
                None
            };
            let remittance = Remittance {
                id: remittance_id,
                sender: sender.clone(),
                agent: entry.agent.clone(),
                amount: entry.amount,
                fee,
                protocol_fee: 0,
                status: RemittanceStatus::Pending,
                expiry: entry.expiry,
                settlement_config: crate::MaybeSettlementConfig::None,
                token: usdc_token.clone(),
                created_at: batch_created_at,
                failed_at: None,
                dispute_evidence: None.into(),
                expires_at: batch_expires_at,
            };

            let payout_commitment = compute_payout_commitment(&env, &remittance);

            set_remittance(&env, remittance_id, &remittance);
            set_payout_commitment(&env, remittance_id, &payout_commitment);
            set_transfer_state(&env, remittance_id, RemittanceStatus::Pending)?;

            // Persist the sender's volume history for future discount calculations.
            storage::record_sender_volume(&env, &sender, entry.amount, now)?;

            // Index this remittance under the sender and agent for paginated queries
            storage::append_sender_remittance(&env, &sender, remittance_id);
            storage::append_agent_remittance(&env, &entry.agent, remittance_id);

            remittance_ids.push_back(remittance_id);
        }

        // Update counter once at the end
        set_remittance_counter(&env, counter);

        // #1641: Keep the analytics counter in sync with the batch size so
        // get_remittance_count() and health() report every created remittance.
        for _ in 0..batch_size {
            storage::increment_remittance_count(&env)?;
        }

        Ok(remittance_ids)
    }

    /// Confirms a remittance payout to the agent.
    ///
    /// Transfers the remittance amount (minus platform fee) to the agent and marks
    /// the remittance as completed. Includes duplicate settlement protection and
    /// expiry validation.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `remittance_id` - ID of the remittance to confirm
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Payout successfully confirmed and transferred
    /// * `Err(ContractError::RemittanceNotFound)` - Remittance ID does not exist
    /// * `Err(ContractError::InvalidStatus)` - Remittance is not cancellable yet
    /// * `Err(ContractError::DuplicateSettlement)` - Settlement already executed
    /// * `Err(ContractError::SettlementExpired)` - Current time exceeds expiry timestamp
    /// * `Err(ContractError::InvalidAddress)` - Agent address validation failed
    /// * `Err(ContractError::Overflow)` - Arithmetic overflow in payout calculation
    ///
    /// # Authorization
    ///
    /// Requires authentication from the agent address assigned to the remittance.
    /// Requires Settler role.
    pub fn confirm_payout(
        env: Env,
        agent: Address,
        remittance_id: u64,
        proof: Option<crate::types::ProofData>,
        recipient_details_hash: Option<BytesN<32>>,
    ) -> Result<(), ContractError> {
        Self::confirm_payout_inner(env, agent, remittance_id, proof, recipient_details_hash, true)
    }

    /// Shared completion bookkeeping for every path that moves a remittance to
    /// `Completed` (confirm_payout, confirm_partial_payout, resolve_dispute).
    ///
    /// Credits the integrator share of the platform fee (if one was recorded at
    /// creation), moves the remittance volume from in-flight to completed,
    /// transitions the status, persists the remittance, marks the settlement as
    /// executed and removes the idempotency record so the key can be reused.
    fn complete_remittance(
        env: &Env,
        remittance_id: u64,
        remittance: &mut crate::types::Remittance,
    ) -> Result<(), ContractError> {
        // #1263: Accrue a portion of the platform fee to the integrator balance if one
        // was recorded at creation time. We credit 10% of the platform fee (rounded down)
        // to the integrator; the remaining 90% stays in the platform accumulated_fees pot.
        if let Some(intg) = storage::get_remittance_integrator(env, remittance_id) {
            let integrator_share = remittance.fee / 10; // 10% of platform fee
            if integrator_share > 0 {
                storage::add_integrator_balance(env, &intg, integrator_share);
            }
        }

        // Update analytics: move volume from in-flight to completed
        storage::sub_processing_volume(env, remittance.amount)?;
        storage::add_completed_volume(env, remittance.amount)?;

        // Update remittance status via validated transition
        crate::transitions::transition_status(env, remittance, RemittanceStatus::Completed)?;
        set_remittance(env, remittance_id, remittance);
        set_settlement_hash(env, remittance_id);

        // Cleanup: remove idempotency record on terminal state (Completed)
        if let Some(idem_key) = storage::take_remittance_idempotency_key(env, remittance_id) {
            storage::remove_idempotency_record(env, &idem_key);
        }

        Ok(())
    }

    /// Internal implementation of confirm_payout.
    ///
    /// `check_abuse` controls whether the per-agent abuse-protection cooldown and
    /// sliding-window rate-limit are enforced.  Public `confirm_payout` always passes
    /// `true`.  `confirm_batch_payout` performs a single gate-check before the loop and
    /// then passes `false` for subsequent items so the intra-batch cooldown does not
    /// erroneously block agents that are legitimately settling multiple remittances in one
    /// atomic transaction.
    fn confirm_payout_inner(
        env: Env,
        agent: Address,
        remittance_id: u64,
        proof: Option<crate::types::ProofData>,
        recipient_details_hash: Option<BytesN<32>>,
        check_abuse: bool,
    ) -> Result<(), ContractError> {
        if crate::storage::is_migration_in_progress(&env) {
            return Err(ContractError::MigrationInProgress);
        }
        // Centralized validation before business logic (returns remittance to avoid re-read)
        let mut remittance = validate_confirm_payout_request(&env, remittance_id)?;

        // Verify the caller is the specific agent assigned to this remittance (#608)
        if agent != remittance.agent {
            return Err(ContractError::Unauthorized);
        }

        // #831: Pre-confirm lifecycle hook — validates sender eligibility and KYC
        // before any state mutation occurs.
        Self::pre_confirm_checks(&env, &remittance)?;

        // #1501 / #1502 / #1497: Validate proof against settlement config if required.
        // Only remittances whose SettlementConfig has require_proof=true are
        // gated here; all other remittances (MaybeSettlementConfig::None, or
        // require_proof=false) pass through unchanged — preserving backward
        // compatibility for settlements created before proof validation was
        // introduced (#1502).
        //
        // #1497: proof is now Option<ProofData> (signature + payload + signer).
        // When ProofData is provided, validation uses verification::verify_proof
        // which checks signer match, payload non-emptiness, and signature
        // validity against the configured oracle address.
        //
        // When require_proof is true:
        //   - Missing proof  → ContractError::MissingProof
        //   - Invalid proof  → ContractError::InvalidProof  (#1501)
        //   - Invalid oracle address in config → ContractError::InvalidOracleAddress
        if let crate::MaybeSettlementConfig::Some(ref config) = remittance.settlement_config {
            if config.require_proof {
                match proof {
                    None => return Err(ContractError::MissingProof),
                    Some(ref submitted_proof) => {
                        // #1497: Use verification::verify_proof for ProofData
                        // validation instead of the old commitment hash comparison.
                        let expected_signer = config
                            .oracle_address
                            .as_ref()
                            .ok_or(ContractError::InvalidOracleAddress)?;
                        match verification::verify_proof(&env, submitted_proof, expected_signer) {
                            Ok(true) => {}
                            Ok(false) => return Err(ContractError::InvalidProof),
                            Err(e) => return Err(e),
                        }
                    }
                }
            }
        }

        // Validate that the assigned agent is registered and authenticated before any payout execution.
        Self::authorize_settler(&env, &remittance)?;

        // Fix #379: Optimistic lock — atomically claim this settlement before any token
        // transfer. A second concurrent call will find the hash already set and fail with
        // DuplicateSettlement, preventing double-payout.
        if has_settlement_hash(&env, remittance_id) {
            return Err(ContractError::DuplicateSettlement);
        }
        set_settlement_hash(&env, remittance_id);
        
        // Transition to Processing state
        crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Processing)?;
        storage::add_processing_volume(&env, remittance.amount)?;

        // Extend the remittance TTL when entering Processing so the escrow
        // does not expire while the agent is completing the off-chain payout (#624).
        crate::storage::extend_remittance_ttl(
            &env,
            remittance_id,
            crate::config::PROCESSING_WINDOW_LEDGERS,
        );

        // Verify recipient hash before any token transfer (Task 7.2)
        recipient_verification::verify_recipient_hash(
            &env,
            remittance_id,
            &remittance.agent,
            recipient_details_hash,
        )?;

        // Update Agent Stats
        let mut stats = crate::storage::get_agent_stats(&env, &remittance.agent);
        stats.total_settlements += 1;
        stats.total_settlement_time += env
            .ledger()
            .timestamp()
            .saturating_sub(remittance.created_at);
        stats.last_active_timestamp = env.ledger().timestamp();
        stats.success_rate_bps = crate::storage::compute_success_rate_bps(&stats);
        crate::storage::set_agent_stats(&env, &remittance.agent, &stats);

        // Check rate limit for sender
        if check_abuse {
            check_settlement_rate_limit(&env, &remittance.sender)?;
        }

        // SR-123: Apply abuse-protection per-action sliding-window rate limit and cooldown
        // for Settlement. This complements the simpler storage::check_settlement_rate_limit
        // above with the more sophisticated per-action, decaying-cooldown mechanism.
        // Skipped for intra-batch calls (check_abuse=false) because confirm_batch_payout
        // gates the whole batch with a single pre-loop check.
        if check_abuse {
            abuse_protection::check_rate_limit(&env, &remittance.agent, ActionType::Settlement)?;
            check_cooldown(&env, &remittance.agent, ActionType::Settlement)?;
        }

        // Enforce per-agent daily withdrawal cap
        storage::check_and_record_agent_withdrawal(&env, &remittance.agent, remittance.amount)?;

        // Settle against the fee quoted at creation time. Re-pricing here would
        // reject any remittance whose fee was discounted by the sender's rolling
        // volume, because that discount is not reproducible from the amount alone.
        // #1671: the protocol fee is frozen at creation too, so a later change to
        // `protocol_fee_bps` cannot alter what this remittance pays out.
        let fee_breakdown = fee_service::breakdown_from_quoted_platform_fee(
            remittance.amount,
            remittance.fee,
            remittance.protocol_fee,
        )?;

        let payout_amount = fee_breakdown.net_amount;
        let protocol_fee = fee_breakdown.protocol_fee;

        let remittance_token = remittance.token.clone();
        let current_time = env.ledger().timestamp();

        let token_client = token::Client::new(&env, &remittance_token);

        // Transfer payout to agent
        token_client.transfer(
            &env.current_contract_address(),
            &remittance.agent,
            &payout_amount,
        );

        // Transfer protocol fee to treasury if needed
        if protocol_fee > 0 {
            let treasury = get_treasury(&env)?;
            token_client.transfer(&env.current_contract_address(), &treasury, &protocol_fee);
        }

        // #1263: Accrue a portion of the platform fee to the integrator balance if one
        // was recorded at creation time. We credit 10% of the platform fee (rounded down)
        // to the integrator; the remaining 90% stays in the platform accumulated_fees pot.
        // #1621: balances are tracked per token so payouts use the matching token.
        // #1622: only the platform's remainder is added to accumulated_fees, so the
        // platform and integrator shares sum to exactly `remittance.fee` and the
        // contract never owes more than it holds.
        let mut integrator_share = 0i128;
        if let Some(intg) = storage::get_remittance_integrator(&env, remittance_id) {
            integrator_share = remittance.fee / 10; // 10% of platform fee
            if integrator_share > 0 {
                storage::add_integrator_balance_for_token(
                    &env,
                    &intg,
                    &remittance_token,
                    integrator_share,
                )?;
            }
        }

        // Update accumulated fees with overflow protection and automatic flush
        let platform_share = remittance
            .fee
            .checked_sub(integrator_share)
            .ok_or(ContractError::Overflow)?;
        safe_add_accumulated_fee(&env, &remittance_token, platform_share)?;

        // Update analytics: move volume from in-flight to completed
        storage::sub_processing_volume(&env, remittance.amount)?;
        storage::add_completed_volume(&env, remittance.amount)?;

        // Update remittance status via validated transition
        crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Completed)?;
        set_remittance(&env, remittance_id, &remittance);

        // SR-123: Record the Settlement action for cooldown tracking.
        record_action(&env, &remittance.agent, ActionType::Settlement);

        // Update last settlement time for rate limiting
        set_last_settlement_time(&env, &remittance.sender, current_time);

        // Event: Remittance completed - Fires when agent confirms fiat payout and USDC is released
        // Used by off-chain systems to track successful settlements and update transaction status
        emit_remittance_completed(
            &env,
            remittance_id,
            remittance.sender.clone(),
            remittance.agent.clone(),
        );

        // Event: Settlement completed - Fires with final executed settlement values
        // Used by off-chain systems for reconciliation and audit trails of completed transactions
        emit_settlement_completed(
            &env,
            remittance_id,
            remittance.sender,
            remittance.agent,
            remittance_token,
            payout_amount,
        );

        log_confirm_payout(&env, remittance_id, payout_amount);

        Ok(())
    }

    /// Recovers the undisbursed remainder of a remittance stuck in `Processing`.
    ///
    /// After the first `confirm_partial_payout` the remittance moves to `Processing`.
    /// If the agent disappears, neither `cancel_remittance` nor the expiry sweeper
    /// (both `Pending`-only) can release the escrow. This lets the sender reclaim
    /// whatever has not yet been disbursed once `get_processing_timeout` seconds
    /// have elapsed since the remittance entered `Processing`.
    ///
    /// # Authorization
    /// Requires authentication from the remittance sender.
    pub fn recover_processing_remittance(
        env: Env,
        remittance_id: u64,
    ) -> Result<(), ContractError> {
        // #1264 PAUSE POLICY: user exit path — allowed while paused.
        let mut remittance = get_remittance(&env, remittance_id)?;
        remittance.sender.require_auth();

        if remittance.status != RemittanceStatus::Processing {
            return Err(ContractError::InvalidStatus);
        }

        let timeout = storage::get_processing_timeout(&env);
        let entered_processing_at = storage::get_processing_started_at(&env, remittance_id)
            .ok_or(ContractError::InvalidStatus)?;
        if env.ledger().timestamp() < entered_processing_at.saturating_add(timeout) {
            return Err(ContractError::ProcessingTimeoutNotReached);
        }

        let already_disbursed = storage::get_disbursed_amount(&env, remittance_id);
        let escrow_remaining = remittance
            .amount
            .checked_sub(already_disbursed)
            .ok_or(ContractError::Underflow)?;

        if escrow_remaining > 0 {
            let token_client = token::Client::new(&env, &remittance.token);
            token_client.transfer(
                &env.current_contract_address(),
                &remittance.sender,
                &escrow_remaining,
            );
        }

        storage::sub_processing_volume(&env, remittance.amount)?;

        crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Cancelled)?;
        remittance.amount = 0;
        set_remittance(&env, remittance_id, &remittance);

        emit_remittance_cancelled_with_reason(
            &env,
            remittance_id,
            remittance.sender.clone(),
            remittance.agent.clone(),
            remittance.token.clone(),
            escrow_remaining,
            String::from_str(&env, "processing_timeout"),
        );

        if let Some(idem_key) = storage::take_remittance_idempotency_key(&env, remittance_id) {
            storage::remove_idempotency_record(&env, &idem_key);
        }

        Ok(())
    }

    /// Sets the timeout (seconds) after which a sender may recover a remittance
    /// stuck in `Processing` (admin only).
    pub fn set_processing_timeout(env: Env, caller: Address, seconds: u64) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        storage::set_processing_timeout(&env, seconds);
        Ok(())
    }

    /// Returns the current processing timeout in seconds.
    pub fn get_processing_timeout(env: Env) -> u64 {
        storage::get_processing_timeout(&env)
    }

    pub fn mark_failed(env: Env, remittance_id: u64) -> Result<(), ContractError> {
        // #1264: Prevent agents from transitioning remittances to Failed while paused.
        // Funds remain safely escrowed; the sender retains their cancel/expiry exit paths.
        validate_not_paused(&env)?;
        let mut remittance = get_remittance(&env, remittance_id)?;
        crate::storage::require_agent_authorized(&env, &remittance.agent)?;

        if remittance.status != RemittanceStatus::Pending
            && remittance.status != RemittanceStatus::Processing
        {
            return Err(ContractError::InvalidStatus);
        }

        // The escrowed amount stays with the contract: the sender has a dispute
        // window in which to contest the failure, and `resolve_dispute` is what
        // disburses the funds (refund to sender, or net payout to the agent).
        // Refunding here would leave the contract unable to honour that payout.
        let was_processing = remittance.status == RemittanceStatus::Processing;
        let original_amount = remittance.amount;
        // SR-125: Route status mutation through the canonical state machine.
        crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Failed)?;
        remittance.failed_at = Some(env.ledger().timestamp());
        set_remittance(&env, remittance_id, &remittance);

        if was_processing {
            storage::sub_processing_volume(&env, original_amount)?;
        }

        // Clear idempotency key on Failed so the same key can be reused to retry (#610)
        if let Some(idem_key) = storage::take_remittance_idempotency_key(&env, remittance_id) {
            storage::remove_idempotency_record(&env, &idem_key);
        }

        let mut stats = crate::storage::get_agent_stats(&env, &remittance.agent);
        stats.failed_settlements += 1;
        stats.last_active_timestamp = env.ledger().timestamp();
        stats.success_rate_bps = crate::storage::compute_success_rate_bps(&stats);
        crate::storage::set_agent_stats(&env, &remittance.agent, &stats);

        emit_remittance_failed(&env, remittance_id, remittance.agent);
        // #1636: emit suspension in this successful transaction when the agent's
        // reputation has dropped below the configured minimum.
        emit_agent_suspended_if_below_min(&env, &remittance.agent);
        Ok(())
    }

    pub fn raise_dispute(
        env: Env,
        remittance_id: u64,
        evidence_hash: BytesN<32>,
    ) -> Result<(), ContractError> {
        // #1264 PAUSE POLICY: raise_dispute is intentionally allowed while paused —
        // senders must retain the ability to contest a failure even during an incident.
        let mut remittance = get_remittance(&env, remittance_id)?;
        remittance.sender.require_auth();

        if remittance.status != RemittanceStatus::Failed {
            return Err(ContractError::InvalidStatus);
        }

        let failed_at = remittance.failed_at.ok_or(ContractError::InvalidStatus)?;
        let window = get_dispute_window(&env);
        // #1650: saturating_add keeps this comparison safe even if `failed_at`
        // is close to u64::MAX, instead of panicking (overflow checks on) or
        // wrapping around (overflow checks off).
        if env.ledger().timestamp() > failed_at.saturating_add(window) {
            return Err(ContractError::DisputeWindowExpired);
        }

        // SR-125: Route status mutation through the canonical state machine.
        crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Disputed)?;
        remittance.dispute_evidence = MaybeBytes32::Some(evidence_hash.clone());
        set_remittance(&env, remittance_id, &remittance);

        let mut stats = crate::storage::get_agent_stats(&env, &remittance.agent);
        stats.dispute_count += 1;
        crate::storage::set_agent_stats(&env, &remittance.agent, &stats);

        emit_dispute_raised(&env, remittance_id, remittance.sender, evidence_hash);
        // #1636: emit suspension in this successful transaction when the agent's
        // reputation has dropped below the configured minimum.
        emit_agent_suspended_if_below_min(&env, &remittance.agent);
        Ok(())
    }

    pub fn resolve_dispute(
        env: Env,
        caller: Address,
        remittance_id: u64,
        in_favour_of_sender: bool,
    ) -> Result<(), ContractError> {
        // #1264 PAUSE POLICY: resolve_dispute is intentionally allowed while paused —
        // admin must be able to unblock user funds regardless of circuit-breaker state.
        require_admin(&env, &caller)?;

        let mut remittance = get_remittance(&env, remittance_id)?;
        if remittance.status != RemittanceStatus::Disputed {
            return Err(ContractError::NotDisputed);
        }

        // A disputed remittance may already have been partially disbursed by
        // confirm_partial_payout. Only the escrow still held may be paid out —
        // settling the full amount here would drain other remittances' escrow.
        let already_disbursed = storage::get_disbursed_amount(&env, remittance_id);
        let escrow_remaining = remittance
            .amount
            .checked_sub(already_disbursed)
            .ok_or(ContractError::Underflow)?;

        let token_client = token::Client::new(&env, &remittance.token);
        if in_favour_of_sender {
            token_client.transfer(
                &env.current_contract_address(),
                &remittance.sender,
                &escrow_remaining,
            );
            // SR-125: Route status mutation through the canonical state machine.
            crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Cancelled)?;

            // #1674: A sender-favoured resolution is a failed settlement for the
            // agent — no completed volume, and the failure is counted in stats.
            let mut stats = crate::storage::get_agent_stats(&env, &remittance.agent);
            stats.failed_settlements = stats.failed_settlements.saturating_add(1);
            stats.last_active_timestamp = env.ledger().timestamp();
            stats.success_rate_bps = crate::storage::compute_success_rate_bps(&stats);
            crate::storage::set_agent_stats(&env, &remittance.agent, &stats);
        } else {
            // Honour the fee quoted at creation rather than re-pricing, and pay
            // the agent only the part of their net entitlement not already sent.
            let fee_breakdown = fee_service::breakdown_from_quoted_platform_fee(
                remittance.amount,
                remittance.fee,
                remittance.protocol_fee,
            )?;
            let owed = fee_breakdown
                .net_amount
                .saturating_sub(already_disbursed)
                .min(escrow_remaining);
            token_client.transfer(&env.current_contract_address(), &remittance.agent, &owed);

            // What is left of the escrow after paying the agent is the retained fee.
            let retained = escrow_remaining
                .checked_sub(owed)
                .ok_or(ContractError::Underflow)?;
            if retained > 0 {
                crate::fee_management::safe_add_accumulated_fee(&env, &remittance.token, retained)?;
            }
            // SR-125: Route status mutation through the canonical state machine.
            crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Completed)?;

            // #1631: Split the retained amount into the protocol fee (owed to the
            // treasury) and the platform fee (accumulated for later withdrawal).
            // The protocol fee is capped at what is actually retained so a partial
            // payout can never over-draw the escrow.
            let protocol_fee = fee_breakdown.protocol_fee.min(retained);
            if protocol_fee > 0 {
                let treasury = get_treasury(&env)?;
                token_client.transfer(&env.current_contract_address(), &treasury, &protocol_fee);
            }
            let platform_fee = retained
                .checked_sub(protocol_fee)
                .ok_or(ContractError::Underflow)?;
            if platform_fee > 0 {
                crate::fee_management::safe_add_accumulated_fee(&env, platform_fee)?;
            }
            // SR-125 / #1630: completion bookkeeping (integrator accrual, volume
            // accounting, status transition, settlement hash, idempotency cleanup)
            // is shared with every other completion path.
            Self::complete_remittance(&env, remittance_id, &mut remittance)?;

            let mut stats = crate::storage::get_agent_stats(&env, &remittance.agent);
            stats.total_settlements = stats.total_settlements.saturating_add(1);
            stats.last_active_timestamp = env.ledger().timestamp();
            stats.success_rate_bps = crate::storage::compute_success_rate_bps(&stats);
            crate::storage::set_agent_stats(&env, &remittance.agent, &stats);
        }

        // #1674: Tally the resolved dispute. `dispute_count` is incremented once in
        // raise_dispute; here we only record the resolution outcome.
        let mut resolved_stats = crate::storage::get_agent_stats(&env, &remittance.agent);
        resolved_stats.disputes_resolved = resolved_stats.disputes_resolved.saturating_add(1);
        if in_favour_of_sender {
            resolved_stats.disputes_lost = resolved_stats.disputes_lost.saturating_add(1);
        } else {
            resolved_stats.disputes_won = resolved_stats.disputes_won.saturating_add(1);
        }
        crate::storage::set_agent_stats(&env, &remittance.agent, &resolved_stats);

        emit_dispute_resolved(&env, remittance_id, caller, in_favour_of_sender);
        Ok(())
    }

    // ── Issue #1557 — Dispute resolution mechanism: status + plan ─────────────
    //
    // Status: the core mechanism already exists and is marked shipped in
    // ROADMAP.md. The flow is mark_failed -> raise_dispute (sender, within
    // get_dispute_window, with an evidence hash) -> resolve_dispute (admin,
    // refund to sender or net payout to agent), with 16 tests in
    // src/test_dispute.rs, including balance invariants. The issue was
    // generated from the README roadmap, so the first step is to ask the
    // maintainer whether it should be closed as done or narrowed to the gaps
    // below.
    //
    // Remaining gaps, as small, separately reviewable follow-ups:
    //  1. No resolution deadline. A Disputed remittance can stay locked forever
    //     if no admin acts. Add `dispute_resolution_timeout` (admin-set, 0 =
    //     disabled) and a permissionless `process_stale_disputes(ids: Vec<u64>)`
    //     that refunds the sender once `raised_at + timeout` has passed. This
    //     mirrors process_expired_escrows, including its batch-size cap and its
    //     pause policy (allowed while paused, because it is a user exit path).
    //     `raised_at` goes in a separate storage key (DataKey::DisputeRaisedAt(id))
    //     instead of a new Remittance field, so existing stored remittances
    //     still decode.
    //  2. Binary outcome only. Add `resolve_dispute_split(id, sender_bps: u32)`
    //     (admin) that splits `escrow_remaining` between sender and agent,
    //     reusing the same already-disbursed and fee accounting as
    //     resolve_dispute. sender_bps is limited to 0..=10000, and 0 or 10000
    //     behave exactly like the existing boolean resolution.
    //  3. No record of the admin's reasoning. Add an optional
    //     `resolution_hash: BytesN<32>` argument to the split function (and to
    //     the dispute_resolved event via a new versioned event, leaving the
    //     existing event's shape untouched for indexers).
    //  New ContractError variants are appended after the current highest
    //  discriminant so existing error codes stay stable. Tests are added to
    //  src/test_dispute.rs: timeout refund, timeout not yet reached, split
    //  50/50 balance invariant, split after partial payout, non-admin split
    //  rejected.

    /// Sets the dispute window duration (admin only).
    ///
    /// Senders have this many seconds after a payout is marked Failed to raise a dispute.
    pub fn set_dispute_window(env: Env, caller: Address, seconds: u64) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        // #1650: Reject windows above the hard cap so an admin cannot set a
        // deadline so large that failed_at + window overflows, and so the
        // dispute deadline always remains meaningful.
        if seconds > storage::MAX_DISPUTE_WINDOW_SECONDS {
            return Err(ContractError::DisputeWindowTooLong);
        }
        let old = storage::get_dispute_window(&env);
        storage::set_dispute_window(&env, seconds);
        crate::events::emit_config_updated(
            &env,
            soroban_sdk::symbol_short!("disp_win"),
            old,
            seconds,
            caller.clone(),
        );
        Ok(())
    }

    /// Returns the current dispute window in seconds.
    pub fn get_dispute_window(env: Env) -> u64 {
        storage::get_dispute_window(&env)
    }

    /// Confirms a partial payout for a remittance, disbursing `amount` to the agent.
    ///
    /// Large remittances can be split into multiple disbursements. Each call transfers
    /// `amount` from escrow to the agent. When the total disbursed equals the net payout
    /// (amount - fee), the remittance is automatically marked Completed.
    ///
    /// Remittances configured with `require_proof = true` must supply a valid
    /// `ProofData` on every partial payout; otherwise the call fails with
    /// `MissingProof` / `InvalidProof` (#1625).
    ///
    /// # Errors
    /// * `Err(ContractError::SettlementExpired)` - Current time exceeds expiry timestamp
    ///
    /// # Authorization
    /// Requires authentication from the agent assigned to the remittance.
    /// Requires Settler role.
    pub fn confirm_partial_payout(
        env: Env,
        remittance_id: u64,
        amount: i128,
        proof: Option<crate::types::ProofData>,
    ) -> Result<(), ContractError> {
        if amount <= 0 {
            return Err(ContractError::InvalidAmount);
        }
        // #1264: Partial payouts are a form of settlement; block while paused.
        validate_not_paused(&env)?;

        let mut remittance = get_remittance(&env, remittance_id)?;
        // #1628: share the Settler role check with confirm_payout_inner.
        Self::authorize_settler(&env, &remittance)?;

        // #1627: Reject partial payouts on expired remittances, matching confirm_payout.
        crate::validation::validate_settlement_not_expired(&env, remittance.expiry)?;

        if remittance.status != RemittanceStatus::Pending
            && remittance.status != RemittanceStatus::Processing
        {
            return Err(ContractError::InvalidStatus);
        }

        // #1625: Proof-gated remittances must present a valid proof on every
        // partial payout, mirroring confirm_payout. Without this, a partial
        // payout path could disburse escrow without any proof.
        if let crate::MaybeSettlementConfig::Some(ref config) = remittance.settlement_config {
            if config.require_proof {
                match proof {
                    None => return Err(ContractError::MissingProof),
                    Some(ref submitted_proof) => {
                        let expected_signer = config
                            .oracle_address
                            .as_ref()
                            .ok_or(ContractError::InvalidOracleAddress)?;
                        match verification::verify_proof(&env, submitted_proof, expected_signer) {
                            Ok(true) => {}
                            Ok(false) => return Err(ContractError::InvalidProof),
                            Err(e) => return Err(e),
                        }
                    }
                }
            }
        }

        // Enforce per-agent daily cap
        storage::check_and_record_agent_withdrawal(&env, &remittance.agent, amount)?;

        // SR-129: Use the fee quoted at creation time, not the current global fee
        // strategy. Mirrors confirm_payout and resolve_dispute. Re-pricing here
        // would produce a different net_payout than what was escrowed if the
        // platform fee or strategy changed after creation, or if the original
        // remittance qualified for a sender-volume discount.
        let fee_breakdown = fee_service::breakdown_from_quoted_platform_fee(
            remittance.amount,
            remittance.fee,
            remittance.protocol_fee,
        )?;
        let net_payout = fee_breakdown.net_amount;

        let already_disbursed = storage::get_disbursed_amount(&env, remittance_id);
        let remaining = net_payout
            .checked_sub(already_disbursed)
            .ok_or(ContractError::Underflow)?;

        if amount > remaining {
            return Err(ContractError::InvalidAmount);
        }

        // Move to Processing on first partial disbursement
        if remittance.status == RemittanceStatus::Pending {
            crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Processing)?;
            storage::add_processing_volume(&env, remittance.amount)?;
            // #1673: record when the remittance entered Processing so the sender
            // can recover the undisbursed remainder if the agent disappears.
            storage::set_processing_started_at(&env, remittance_id, env.ledger().timestamp());
        }

        let token_client = token::Client::new(&env, &remittance.token);
        token_client.transfer(&env.current_contract_address(), &remittance.agent, &amount);

        storage::add_disbursed_amount(&env, remittance_id, amount)?;
        let new_total = already_disbursed.checked_add(amount).ok_or(ContractError::Overflow)?;
        let remaining_amount = net_payout.saturating_sub(new_total);

        storage::append_partial_payout_record(&env, remittance_id, crate::PartialPayoutRecord {
            amount,
            total_disbursed: new_total,
            remaining_amount,
            timestamp: env.ledger().timestamp(),
            ledger_sequence: env.ledger().sequence(),
        });

        emit_partial_payout(&env, remittance_id, remittance.agent.clone(), amount, new_total, remaining_amount);

        // If fully disbursed, collect fee and complete
        if new_total >= net_payout {
            // #1629: forward the protocol fee to treasury on completion, mirroring
            // confirm_payout, so it is not stranded in the contract.
            let protocol_fee = fee_breakdown.protocol_fee;
            if protocol_fee > 0 {
                let treasury = get_treasury(&env)?;
                token_client.transfer(&env.current_contract_address(), &treasury, &protocol_fee);
            }

            // Update accumulated fees with overflow protection and automatic flush
            safe_add_accumulated_fee(&env, &remittance.token, remittance.fee)?;

            // #1630: shared completion bookkeeping (integrator accrual, volume
            // accounting, status transition, settlement hash, idempotency cleanup).
            Self::complete_remittance(&env, remittance_id, &mut remittance)?;

            emit_remittance_completed(&env, remittance_id, remittance.sender, remittance.agent);
        } else {
            set_remittance(&env, remittance_id, &remittance);
        }

        Ok(())
    }

    /// Sets a per-agent daily withdrawal cap (admin only).
    ///
    /// The agent may not withdraw more than `cap` USDC in any rolling 24-hour window.
    /// Set `cap` to 0 to remove the cap.
    pub fn set_agent_daily_cap(env: Env, caller: Address, agent: Address, cap: i128) -> Result<(), ContractError> {
        if cap < 0 {
            return Err(ContractError::InvalidAmount);
        }
        require_admin(&env, &caller)?;
        storage::set_agent_daily_cap(&env, &agent, cap);
        emit_agent_cap_set(&env, agent, cap, caller.clone());
        Ok(())
    }

    /// Returns the per-agent daily withdrawal cap (0 = no cap).
    pub fn get_agent_daily_cap(env: Env, agent: Address) -> i128 {
        storage::get_agent_daily_cap(&env, &agent)
    }

    pub fn get_agent_stats(env: Env, agent: Address) -> AgentStats {
        crate::storage::get_agent_stats(&env, &agent)
    }

    pub fn get_agent_reputation(env: Env, agent: Address) -> u32 {
        let stats = crate::storage::get_agent_stats(&env, &agent);
        crate::storage::compute_agent_reputation(&stats)
    }

    /// Cancels a pending remittance or recovers a failed remittance after its dispute
    /// window expires, refunding any escrow still held to the sender.
    ///
    /// Pending remittances return the full amount. Failed remittances can only be
    /// cancelled after the dispute window and return the escrow remaining after any
    /// partial payout. Can only be called by the original sender.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `remittance_id` - ID of the remittance to cancel
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Remittance successfully cancelled and refunded
    /// * `Err(ContractError::RemittanceNotFound)` - Remittance ID does not exist
    /// * `Err(ContractError::InvalidStatus)` - Remittance is not in Pending status
    ///
    /// # Authorization
    ///
    /// Requires authentication from the sender address who created the remittance.
    pub fn cancel_remittance(env: Env, remittance_id: u64) -> Result<(), ContractError> {
        // #1264 PAUSE POLICY: cancel_remittance is intentionally allowed while paused.
        // Senders must retain the ability to exit their positions during an incident;
        // blocking cancellations would trap user funds.
        // Centralized validation before business logic (returns remittance to avoid re-read)
        let mut remittance = validate_cancel_remittance_request(&env, remittance_id)?;

        remittance.sender.require_auth();

        // SR-123: Apply abuse-protection rate limit and cooldown for Cancellation.
        abuse_protection::check_rate_limit(&env, &remittance.sender, ActionType::Cancellation)?;
        check_cooldown(&env, &remittance.sender, ActionType::Cancellation)?;

        // #1618: refund in the remittance's own token, not always USDC.
        let refund_token = remittance.token.clone();
        let token_client = token::Client::new(&env, &refund_token);
        let refund_amount = if remittance.status == RemittanceStatus::Failed
            || remittance.status == RemittanceStatus::Processing
        {
            remittance
                .amount
                .checked_sub(storage::get_disbursed_amount(&env, remittance_id))
                .ok_or(ContractError::Underflow)?
        } else {
            remittance.amount
        };
        token_client.transfer(
            &env.current_contract_address(),
            &remittance.sender,
            &refund_amount,
        );

        // SR-125: Route status mutation through the canonical state machine.
        crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Cancelled)?;
        // Fix #378: zero out the amount field so querying the remittance after
        // cancellation does not return a stale USDC balance.
        remittance.amount = 0;
        set_remittance(&env, remittance_id, &remittance);

        // SR-123: Record the cancellation action for cooldown tracking.
        record_action(&env, &remittance.sender, ActionType::Cancellation);

        // #1658: Release the consumed daily-limit capacity so a cancelled
        // remittance does not lock the sender out for the remainder of the
        // rolling 24-hour window.
        {
            let currency = String::from_str(&env, DEFAULT_DAILY_LIMIT_CURRENCY);
            let country = String::from_str(&env, DEFAULT_DAILY_LIMIT_COUNTRY);
            release_daily_send_limit(&env, &remittance.sender, &currency, &country, refund_amount);
        }

        // Event: Remittance cancelled with the amount returned to the sender.
        // Used by off-chain systems to track cancellations and update transaction status
        emit_remittance_cancelled(
            &env,
            remittance_id,
            remittance.sender,
            remittance.agent,
            refund_token,
            refund_amount,
        );

        log_cancel_remittance(&env, remittance_id);

        // Cleanup: remove idempotency record on terminal state (Cancelled)
        if let Some(idem_key) = storage::take_remittance_idempotency_key(&env, remittance_id) {
            storage::remove_idempotency_record(&env, &idem_key);
        }

        // #831: Post-cancel cleanup — removes controller-layer bookkeeping entries
        // so stale transaction records and anchor mappings do not persist after cancellation.
        transaction_controller::TransactionController::post_cancel_cleanup(&env, remittance_id)?;

        Ok(())
    }

    /// Refunds expired pending remittances in batch.
    ///
    /// Callable by anyone. Each provided remittance ID is processed independently:
    /// only remittances that are both Pending and expired are cancelled and refunded.
    /// Non-existent, non-pending, or non-expired remittances are skipped.
    pub fn process_expired_remittances(
        env: Env,
        remittance_ids: Vec<u64>,
    ) -> Result<Vec<u64>, ContractError> {
        // #1264 PAUSE POLICY: process_expired_remittances is intentionally allowed while
        // paused — expiry-based refunds are a user exit path and must remain available.
        if remittance_ids.len() > get_max_expired_batch_size(&env) {
            return Err(ContractError::InvalidBatchSize);
        }

        let now = env.ledger().timestamp();

        let mut processed_ids = Vec::new(&env);

        for i in 0..remittance_ids.len() {
            let remittance_id = remittance_ids.get_unchecked(i);
            let mut remittance = match get_remittance(&env, remittance_id) {
                Ok(value) => value,
                Err(_) => continue,
            };

            if remittance.status != RemittanceStatus::Pending {
                continue;
            }

            // #1632: honour the stored `expires_at` (from remittance_expiry_window)
            // as well as the optional settlement expiry.
            let effective_expiry = effective_expiry(remittance.expiry, remittance.expires_at);
            let is_expired = match effective_expiry {
                Some(expiry) => now > expiry,
                None => false,
            };

            if !is_expired {
                continue;
            }

            // #1619: refund in the remittance's own token, not a shared USDC client.
            let remittance_token = remittance.token.clone();
            let token_client = token::Client::new(&env, &remittance_token);
            token_client.transfer(
                &env.current_contract_address(),
                &remittance.sender,
                &remittance.amount,
            );

            crate::transitions::transition_status(
                &env,
                &mut remittance,
                RemittanceStatus::Cancelled,
            )?;
            set_remittance(&env, remittance_id, &remittance);

            // #1658: Release the expired remittance's daily-limit capacity.
            {
                let currency = String::from_str(&env, DEFAULT_DAILY_LIMIT_CURRENCY);
                let country = String::from_str(&env, DEFAULT_DAILY_LIMIT_COUNTRY);
                release_daily_send_limit(&env, &remittance.sender, &currency, &country, remittance.amount);
            }

            emit_remittance_cancelled(
                &env,
                remittance_id,
                remittance.sender.clone(),
                remittance.agent.clone(),
                remittance_token.clone(),
                remittance.amount,
            );
            emit_remittance_cancelled_with_reason(
                &env,
                remittance_id,
                remittance.sender,
                remittance.agent,
                remittance_token,
                remittance.amount,
                String::from_str(&env, "expired"),
            );

            if let Some(idem_key) = storage::take_remittance_idempotency_key(&env, remittance_id) {
                storage::remove_idempotency_record(&env, &idem_key);
            }

            // #1632: report the expiry that was actually enforced.
            emit_remittance_expired(
                &env,
                remittance_id,
                remittance.sender.clone(),
                usdc_token.clone(),
                remittance.amount,
                effective_expiry.unwrap_or(now),
            );

            processed_ids.push_back(remittance_id);
        }

        Ok(processed_ids)
    }
    ///
    /// Transfers all integrator fees accumulated in `token` to the recipient and
    /// resets that token's balance to zero. Only the designated integrator can
    /// withdraw their own fees.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `integrator` - Address of the integrator requesting withdrawal (must authenticate)
    /// * `to` - Address to receive the withdrawn fees
    /// * `token` - Token contract whose integrator fees are withdrawn (#1621)
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Fees successfully withdrawn
    /// * `Err(ContractError::NoFeesToWithdraw)` - No integrator fees available
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    ///
    /// # Authorization
    ///
    /// Requires authentication from the integrator address.
    /// Withdraws the caller's own accumulated integrator fees (#1263).
    ///
    /// Each integrator only has access to the balance accrued from remittances
    /// they originated. Passing any other integrator address is rejected.
    pub fn withdraw_integrator_fees(
        env: Env,
        integrator: Address,
        to: Address,
    ) -> Result<(), ContractError> {
        // #1264: Block fee withdrawal while paused.
        validate_not_paused(&env)?;
        // Auth: only the integrator themselves may withdraw their own balance.
        integrator.require_auth();

        // #1672: Reject the contract's own address as the recipient, mirroring
        // withdraw_fees (#609). Otherwise the balance is zeroed while the tokens
        // stay in the contract and the integrator loses them.
        if to == env.current_contract_address() {
            return Err(ContractError::InvalidAddress);
        }

        // #1263: Use per-integrator balance, not the shared global counter.
        let fees = storage::get_integrator_balance(&env, &integrator);
        if fees <= 0 {
            return Err(ContractError::NoFeesToWithdraw);
        }

        let usdc_token = get_usdc_token(&env)?;
        let token_client = token::Client::new(&env, &usdc_token);
        token_client.transfer(&env.current_contract_address(), &to, &fees);

        storage::clear_integrator_balance(&env, &integrator);

        emit_integrator_fees_withdrawn(&env, integrator, to, usdc_token, fees);

        Ok(())
    }

    /// Retrieves a remittance record by ID.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `remittance_id` - ID of the remittance to retrieve
    ///
    /// # Returns
    ///
    /// * `Ok(Remittance)` - The remittance record
    /// * `Err(ContractError::RemittanceNotFound)` - Remittance ID does not exist
    pub fn get_remittance(env: Env, remittance_id: u64) -> Result<Remittance, ContractError> {
        get_remittance(&env, remittance_id)
    }

    /// Returns a paginated list of remittance IDs for a given sender.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `sender` - Address of the sender to query
    /// * `offset` - Zero-based index of the first result to return
    /// * `limit` - Maximum number of IDs to return (capped at 100)
    ///
    /// # Returns
    ///
    /// * `Vec<u64>` - Slice of remittance IDs in creation order
    pub fn get_remittances_by_sender(
        env: Env,
        sender: Address,
        offset: u64,
        limit: u64,
    ) -> Vec<u64> {
        const MAX_PAGE_SIZE: u64 = 100;
        let limit = limit.min(MAX_PAGE_SIZE);

        let all_ids = storage::get_sender_remittances(&env, &sender);
        let total = all_ids.len() as u64;

        if offset >= total || limit == 0 {
            return Vec::new(&env);
        }

        let end = (offset + limit).min(total);
        let mut page = Vec::new(&env);
        for i in offset..end {
            page.push_back(all_ids.get_unchecked(i as u32));
        }
        page
    }

    /// Returns a paginated list of remittance IDs for a given agent.
    pub fn get_remittances_by_agent(
        env: Env,
        agent: Address,
        offset: u64,
        limit: u64,
    ) -> Vec<u64> {
        const MAX_PAGE_SIZE: u64 = 100;
        let limit = limit.min(MAX_PAGE_SIZE);

        let all_ids = storage::get_agent_remittances(&env, &agent);
        let total = all_ids.len() as u64;

        if offset >= total || limit == 0 {
            return Vec::new(&env);
        }

        let end = (offset + limit).min(total);
        let mut page = Vec::new(&env);
        for i in offset..end {
            page.push_back(all_ids.get_unchecked(i as u32));
        }
        page
    }

    pub fn get_accumulated_fees(env: Env) -> Result<i128, ContractError> {
        get_accumulated_fees(&env)
    }

    pub fn get_accumulated_integrator_fees(env: Env) -> i128 {
        storage::get_accumulated_integrator_fees(&env)
    }

    /// Returns the number of registered admins.
    pub fn get_admin_count(env: Env) -> u32 {
        storage::get_admin_count(&env)
    }

    /// Returns the total number of remittances ever created.
    pub fn get_remittance_count(env: Env) -> u64 {
        storage::get_total_remittance_count(&env)
    }

    /// Returns the cumulative volume of all completed remittances (original amounts).
    pub fn get_total_volume(env: Env) -> i128 {
        storage::get_total_completed_volume(&env)
    }

    /// Returns the total amount currently held in Processing (in-flight) remittances.
    ///
    /// This complements `get_total_volume` (which only counts completed remittances)
    /// by exposing the volume of remittances that have been claimed by an agent but
    /// not yet confirmed as paid out to the recipient.
    pub fn get_in_flight_volume(env: Env) -> i128 {
        storage::get_total_processing_volume(&env)
    }

    /// Checks whether an address currently has admin privileges.
    pub fn is_admin(env: Env, address: Address) -> bool {
        crate::storage::is_admin(&env, &address)
    }

    /// Adds a new admin. Caller must already be an admin.
    pub fn add_admin(env: Env, caller: Address, new_admin: Address) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        if crate::storage::is_admin(&env, &new_admin) {
            return Err(ContractError::AdminAlreadyExists);
        }

        crate::storage::set_admin_role(&env, &new_admin, true);
        assign_role(&env, &new_admin, &Role::Admin);

        emit_admin_added(&env, caller.clone(), new_admin.clone());
        log_add_admin(&env, &caller, &new_admin);

        Ok(())
    }

    /// Removes an admin. Caller must be an admin and at least one admin must remain.
    pub fn remove_admin(
        env: Env,
        caller: Address,
        admin_to_remove: Address,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        if !crate::storage::is_admin(&env, &admin_to_remove) {
            return Err(ContractError::AdminNotFound);
        }

        let count = storage::get_admin_count(&env);
        if count <= 1 {
            return Err(ContractError::CannotRemoveLastAdmin);
        }

        crate::storage::set_admin_role(&env, &admin_to_remove, false);
        remove_role(&env, &admin_to_remove, &Role::Admin);

        // Keep legacy single-admin storage aligned so legacy admin-gated paths remain operable.
        if get_admin(&env)? == admin_to_remove {
            set_admin(&env, &caller);
        }

        emit_admin_removed(&env, caller.clone(), admin_to_remove.clone());
        log_remove_admin(&env, &caller, &admin_to_remove);

        Ok(())
    }

    /// Checks if an address is registered as an agent.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `agent` - Address to check
    ///
    /// # Returns
    ///
    /// * `true` - Address is a registered agent
    /// * `false` - Address is not registered
    pub fn is_agent_registered(env: Env, agent: Address) -> bool {
        is_agent_registered(&env, &agent)
    }

    /// Returns the KYC metadata hash stored for an agent, or `None` if not set.
    pub fn get_agent_kyc_hash(env: Env, agent: Address) -> Option<soroban_sdk::BytesN<32>> {
        get_agent_kyc_hash(&env, &agent)
    }

    /// Retrieves the current platform fee rate.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    ///
    /// # Returns
    ///
    /// * `Ok(u32)` - Platform fee in basis points (1 bps = 0.01%)
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    pub fn get_platform_fee_bps(env: Env) -> Result<u32, ContractError> {
        get_platform_fee_bps(&env)
    }

    /// Returns a detailed fee breakdown for a given amount and optional corridor.
    ///
    /// This function allows callers to preview the exact fee split before creating
    /// a remittance. It supports both global fees and country-specific corridor fees.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `amount` - Transaction amount to calculate fees for (must be positive)
    /// * `from_country` - Optional source country code (ISO 3166-1 alpha-2)
    /// * `to_country` - Optional destination country code (ISO 3166-1 alpha-2)
    ///
    /// # Returns
    ///
    /// * `Ok(FeeBreakdown)` - Complete fee breakdown with:
    ///   - `amount`: Original transaction amount
    ///   - `platform_fee`: Platform fee deducted
    ///   - `protocol_fee`: Treasury/protocol fee deducted
    ///   - `net_amount`: Amount remaining after all fees
    ///   - `corridor`: Optional corridor identifier (populated if country params provided)
    /// * `Err(ContractError::InvalidAmount)` - Amount is zero or negative
    /// * `Err(ContractError::Overflow)` - Arithmetic overflow in calculation
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    ///
    /// # Behavior
    ///
    /// - Callable without authorization (read-only query)
    /// - If both `from_country` and `to_country` are provided:
    ///   - Looks up corridor-specific fee configuration
    ///   - Uses corridor fees if corridor exists, otherwise uses global fees
    ///   - Sets `corridor` field in returned FeeBreakdown
    /// - If countries not provided, uses current global fee strategy
    /// - Fee calculations support Percentage, Flat, and Dynamic fee strategies
    ///
    /// # Examples
    ///
    /// ```ignore
    /// // Check global fees
    /// let breakdown = contract.get_fee_breakdown(&env, 1000_000, None, None)?;
    ///
    /// // Check corridor-specific fees
    /// let breakdown = contract.get_fee_breakdown(
    ///     &env,
    ///     1000_000,
    ///     Some(String::from_str(&env, "US")),
    ///     Some(String::from_str(&env, "MX")),
    /// )?;
    /// ```
    pub fn get_fee_breakdown(
        env: Env,
        amount: i128,
        from_country: Option<String>,
        to_country: Option<String>,
    ) -> Result<FeeBreakdown, ContractError> {
        // Validate amount
        if amount <= 0 {
            return Err(ContractError::InvalidAmount);
        }

        // Try to find corridor if both countries provided
        let corridor_opt = if let (Some(from), Some(to)) = (&from_country, &to_country) {
            get_fee_corridor(&env, from, to)
        } else {
            None
        };

        // Calculate fees with breakdown using corridor if available
        let mut breakdown =
            fee_service::calculate_fees_with_breakdown(&env, amount, None, corridor_opt.as_ref())?;

        // If countries were provided but no corridor exists in storage,
        // still set the corridor field for informational purposes
        if breakdown.corridor.is_none() {
            if let (Some(from), Some(_to)) = (&from_country, &to_country) {
                // Create corridor identifier string
                let corridor_id = from.clone();
                // For now, we'll use the from_country as the corridor ID
                // In a production system with better string handling, this would be "from-to"
                breakdown.corridor = Some(corridor_id);
            }
        }

        Ok(breakdown)
    }

    /// Computes the deterministic settlement hash for a remittance.
    ///
    /// This function allows external systems (banks, anchors, APIs) to compute
    /// the same settlement hash that the contract uses internally. The hash is
    /// computed using the canonical ordering specified in DETERMINISTIC_HASHING_SPEC.md.
    ///
    /// External systems can use this to:
    /// - Pre-compute settlement IDs before submission
    /// - Verify on-chain settlement IDs match expected values
    /// - Enable cross-system reconciliation using deterministic IDs
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `remittance_id` - The remittance ID to compute hash for
    ///
    /// # Returns
    ///
    /// * `Ok(BytesN<32>)` - The 32-byte SHA-256 settlement hash
    /// * `Err(ContractError::RemittanceNotFound)` - Remittance ID does not exist
    ///
    /// # Hash Input Ordering (Canonical)
    ///
    /// 1. remittance_id (u64, big-endian)
    /// 2. sender (Address, XDR-encoded)
    /// 3. agent (Address, XDR-encoded)
    /// 4. amount (i128, big-endian)
    /// 5. fee (i128, big-endian)
    /// 6. expiry (u64, big-endian, 0 if None)
    ///
    /// # Examples
    ///
    /// ```ignore
    /// let settlement_hash = contract.compute_settlement_hash(&env, remittance_id)?;
    /// // External system can verify this matches their computed hash
    /// ```
    pub fn compute_settlement_hash(
        env: Env,
        remittance_id: u64,
    ) -> Result<soroban_sdk::BytesN<32>, ContractError> {
        let remittance = get_remittance(&env, remittance_id)?;
        Ok(compute_settlement_id_from_remittance(&env, &remittance))
    }
    /// Retrieves the stored settlement hash for a given remittance ID.
    ///
    /// This function allows external systems to retrieve and verify the settlement hash
    /// that was stored on-chain when the remittance was settled. External systems that
    /// implement the same hashing algorithm can verify their computed hash against the
    /// stored one.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `remittance_id` - The remittance ID to retrieve the hash for
    ///
    /// # Returns
    ///
    /// * `Ok(BytesN<32>)` - The 32-byte SHA-256 settlement hash if the remittance is settled
    /// * `Err(ContractError::RemittanceNotFound)` - Remittance ID does not exist
    /// * `Err(ContractError::InvalidStatus)` - Remittance has not been settled yet
    ///
    /// # Examples
    ///
    /// ```ignore
    /// let stored_hash = contract.get_settlement_hash(&env, remittance_id)?;
    /// let computed_hash = contract.compute_settlement_hash(&env, remittance_id)?;
    /// assert_eq!(stored_hash, computed_hash);
    /// ```
    pub fn get_settlement_hash(
        env: Env,
        remittance_id: u64,
    ) -> Result<soroban_sdk::BytesN<32>, ContractError> {
        // Check if remittance exists
        let remittance = get_remittance(&env, remittance_id)?;

        // Check if settlement has been executed
        if !has_settlement_hash(&env, remittance_id) {
            return Err(ContractError::InvalidStatus);
        }

        // Return the computed hash (which is deterministic and matches what was stored)
        Ok(compute_settlement_id_from_remittance(&env, &remittance))
    }

    /// Step 1 of 2-step admin transfer (#365).
    ///
    /// The current admin proposes a new admin address. The proposal is stored on-chain
    /// and must be accepted by the proposed address via `accept_admin` before the
    /// transfer takes effect. This prevents accidental or malicious key handover.
    ///
    /// # Authorization
    ///
    /// Requires authentication from the current admin.
    pub fn propose_admin(env: Env, caller: Address, new_admin: Address) -> Result<(), ContractError> {
    require_admin(&env, &caller)?;
    // NEW: add expiry
    let expires_at = env.ledger().timestamp() + ADMIN_NOMINATION_EXPIRY_SECONDS;
    let nomination = crate::storage::AdminNomination {
        nominee: new_admin.clone(),
        expires_at,
        nominator: caller.clone(),
    };
    crate::storage::set_admin_nomination(&env, &nomination);
    // Also keep old key for backward compat but with expiry struct
    crate::storage::set_pending_admin_with_expiry(&env, &new_admin, expires_at);
    Ok(())
    }
/// Cancels a pending admin proposal. Only current admin can call.
/// Fixes #1654 - revokes proposal to compromised key.
pub fn cancel_admin_proposal(env: Env, caller: Address) -> Result<(), ContractError> {
    require_admin(&env, &caller)?;
    crate::storage::clear_pending_admin(&env);
    Ok(())
}
    /// Step 2 of 2-step admin transfer (#365).
    ///
    /// The proposed admin accepts the role. Only callable by the address that was
    /// previously proposed via `propose_admin`. On success the caller becomes the
    /// new admin and the pending proposal is cleared.
    ///
    /// # Authorization
    ///
    /// Requires authentication from the proposed admin address.
    pub fn accept_admin(env: Env) -> Result<(), ContractError> {
    // NEW: check expiry
    let nomination = crate::storage::get_admin_nomination(&env)
        .ok_or(ContractError::NoPendingAdminTransfer)?;
    if env.ledger().timestamp() > nomination.expires_at {
        crate::storage::clear_pending_admin(&env);
        return Err(ContractError::AdminProposalExpired);
    }
    let new_admin = crate::storage::get_pending_admin(&env)
        .ok_or(ContractError::NoPendingAdminTransfer)?;

        new_admin.require_auth();

        let old_admin = get_admin(&env)?;

        // Update legacy admin pointer
        set_admin(&env, &new_admin);

        // Update role-based admin system
        set_admin_role(&env, &old_admin, false);
        set_admin_role(&env, &new_admin, true);

        // Update role assignments
        remove_role(&env, &old_admin, &Role::Admin);
        assign_role(&env, &new_admin, &Role::Admin);

        // `set_admin_role` re-derives admin_count from the admin list, so this
        // transfer cannot leave a stale count even if new_admin was already an admin.

        // Clear the pending proposal
        crate::storage::clear_pending_admin_nomination(&env);

        emit_admin_transfer_accepted(&env, old_admin, new_admin);

        Ok(())
    }

    pub fn pause(env: Env, caller: Address) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        // Delegate to circuit breaker with bypass_checks = true (legacy wrapper)
        circuit_breaker::do_emergency_pause(&env, &caller, PauseReason::MaintenanceWindow, true)
    }

    pub fn unpause(env: Env, caller: Address) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        // Delegate to circuit breaker with bypass_timelock_quorum = true (legacy wrapper)
        circuit_breaker::do_emergency_unpause(&env, &caller, true)
    }

    // ── Circuit Breaker Entry Points ───────────────────────────────────────────

    /// Pauses the contract with a structured reason. Requires Admin role.
    pub fn emergency_pause(
        env: Env,
        caller: Address,
        reason: PauseReason,
    ) -> Result<(), ContractError> {
        circuit_breaker::do_emergency_pause(&env, &caller, reason, false)
    }

    /// Unpauses the contract, enforcing timelock and quorum. Requires Admin role.
    pub fn emergency_unpause(env: Env, caller: Address) -> Result<(), ContractError> {
        circuit_breaker::do_emergency_unpause(&env, &caller, false)
    }

    /// Casts an admin vote to unpause; auto-unpauses when quorum is reached.
    pub fn vote_unpause(env: Env, caller: Address) -> Result<(), ContractError> {
        circuit_breaker::do_vote_unpause(&env, &caller)
    }

    /// Sets the timelock duration (0..=604800 seconds). Requires Admin role.
    pub fn set_pause_timelock(
        env: Env,
        caller: Address,
        seconds: u64,
    ) -> Result<(), ContractError> {
        if seconds > 604800 {
            return Err(ContractError::InvalidTimelockDuration);
        }
        caller.require_auth();
        require_role_admin(&env, &caller)?;
        circuit_breaker_storage::set_timelock_seconds(&env, seconds);
        Ok(())
    }

    /// Sets the unpause quorum (1..=admin_count). Requires Admin role.
    pub fn set_unpause_quorum(
        env: Env,
        caller: Address,
        quorum: u32,
    ) -> Result<(), ContractError> {
        let admin_count = storage::get_admin_count(&env);
        if quorum < 1 || quorum > admin_count {
            return Err(ContractError::InvalidQuorum);
        }
        caller.require_auth();
        require_role_admin(&env, &caller)?;
        circuit_breaker_storage::set_unpause_quorum(&env, quorum);
        Ok(())
    }

    /// Sets the post-unpause cooldown period in seconds (0 disables cooldown).
    ///
    /// During this window after an emergency unpause, per-sender rate limits are
    /// halved to throttle traffic. Max 7 days. Requires Admin role.
    pub fn set_cooldown_period(
        env: Env,
        caller: Address,
        seconds: u64,
    ) -> Result<(), ContractError> {
        if seconds > 604_800 {
            return Err(ContractError::InvalidTimelockDuration);
        }
        caller.require_auth();
        require_role_admin(&env, &caller)?;
        circuit_breaker_storage::set_cooldown_period(&env, seconds);
        Ok(())
    }

    /// Returns the current post-unpause cooldown period in seconds.
    pub fn get_cooldown_period(env: Env) -> u64 {
        circuit_breaker_storage::get_cooldown_period(&env)
    }

    // ── Circuit Breaker View Entry Points ──────────────────────────────────────

    /// Returns a snapshot of the full circuit-breaker state. No auth required.
    pub fn get_circuit_breaker_status(env: Env) -> CircuitBreakerStatus {
        circuit_breaker::build_status(&env)
    }

    /// Returns the pause record for the given sequence number.
    pub fn get_pause_record(env: Env, seq: u64) -> Result<PauseRecord, ContractError> {
        circuit_breaker_storage::get_pause_record_by_seq(&env, seq)
            .ok_or(ContractError::PauseRecordNotFound)
    }

    /// Returns the active pause record, or None when not paused.
    pub fn get_current_pause_record(env: Env) -> Option<PauseRecord> {
        let seq = circuit_breaker_storage::get_active_pause_seq(&env)?;
        circuit_breaker_storage::get_pause_record_by_seq(&env, seq)
    }

    /// Returns the total number of pause events ever recorded.
    pub fn get_pause_history_count(env: Env) -> u64 {
        circuit_breaker_storage::get_pause_sequence(&env)
    }

    // ── Escrow Functions ───────────────────────────────────────────

    // ── Issue #1558 — Time-locked escrow options: implementation plan ─────────
    //
    // Today: `create_escrow` applies one global TTL (`get_escrow_ttl`) as a
    // refund *expiry*. Nothing stops `release_escrow` from paying out
    // immediately, and there is no per-escrow choice of lock duration. ROADMAP.md
    // lists this as pending ("per-tier lock durations").
    //
    // Design:
    //  1. Admin-configured tiers, stored under DataKey::EscrowTier(u32):
    //       #[contracttype] pub struct EscrowTier {
    //           lock_seconds: u64,        // release_escrow blocked until created + lock
    //           expiry_seconds: u64,      // refund-on-expiry after created + expiry (0 = none)
    //           sender_can_cancel_early: bool, // may the sender refund_escrow during the lock?
    //       }
    //     Admin functions: set_escrow_tier(tier_id, tier), remove_escrow_tier(tier_id),
    //     and a public get_escrow_tier(tier_id).
    //     Validation: expiry_seconds == 0 || expiry_seconds > lock_seconds (otherwise
    //     there is no window in which release is possible), and lock_seconds <= a
    //     MAX_ESCROW_LOCK constant (e.g. 365 days). Violations return
    //     ContractError::InvalidTimelockDuration, which already exists (= 78).
    //  2. New `create_escrow_with_tier(sender, recipient, amount, tier_id)`.
    //     `create_escrow` keeps its exact behaviour (global TTL, no lock), so
    //     existing integrators and tests are unaffected.
    //  3. Storage compatibility: `Escrow` is a stored #[contracttype]. Adding
    //     a field would stop existing escrows from decoding after an upgrade.
    //     The lock goes in a separate key, DataKey::EscrowLock(transfer_id) ->
    //     EscrowLock { unlock_at: u64, tier_id: u32, sender_can_cancel_early: bool },
    //     and an absent key means "no lock", which is exactly today's
    //     behaviour. The expiry keeps using the existing `Escrow.expiry` field.
    //  4. Enforcement:
    //     - release_escrow: if a lock exists and now < unlock_at, return the new
    //       ContractError::EscrowLocked (appended after the highest discriminant).
    //     - refund_escrow (sender): during the lock, allowed only when
    //       sender_can_cancel_early. After unlock, same as today.
    //     - process_expired_escrows: unchanged. Expiry is always after unlock
    //       by the validation above, so a locked escrow can never be
    //       expiry-refunded early. Its pause policy (allowed while paused)
    //       stays as it is.
    //  5. Events: new emit_escrow_locked(transfer_id, tier_id, unlock_at),
    //     emitted after the existing emit_escrow_created, whose shape is left
    //     unchanged for indexers.
    //  6. Tests (new src/test_escrow_tiers.rs), using
    //     env.ledger().with_mut(|l| l.timestamp = ..):
    //     - release before unlock -> EscrowLocked; at unlock -> ok.
    // Design notes for escrow tiers and the #1557 dispute plan live in
    // docs/design/ and the tracking GitHub issues; see those for rationale.

    /// Creates an escrow that locks `amount` of `token` (defaults to USDC) until
    /// it is released by an admin or refunded to the sender after expiry.
    ///
    /// #1844: any whitelisted token may be used; non-whitelisted tokens are
    /// rejected with `TokenNotWhitelisted`.
    /// #1846: the same KYC, daily-limit and abuse/rate-limit checks applied by
    /// `create_remittance` are enforced here, so escrow cannot be used to
    /// bypass compliance controls.
    /// #1845: the new escrow ID is appended to the sender and recipient
    /// indexes so it can be listed via `get_escrows_by_sender` /
    /// `get_escrows_by_recipient`.
    pub fn create_escrow(
        env: Env,
        sender: Address,
        recipient: Address,
        amount: i128,
        token: Option<Address>,
    ) -> Result<u64, ContractError> {
        // #1264: Block new escrow creation while the circuit-breaker is active.
        validate_not_paused(&env)?;
        sender.require_auth();

        // #1662: Block during migration to prevent state corruption.
        if crate::storage::is_migration_in_progress(&env) {
            return Err(ContractError::MigrationInProgress);
        }

        // #1662: Blacklisted users must not move funds through escrow.
        if is_user_blacklisted(&env, &sender) {
            return Err(ContractError::UserBlacklisted);
        }
        if is_user_blacklisted(&env, &recipient) {
            return Err(ContractError::UserBlacklisted);
        }

        // #1662: Prevent self-transfers via escrow.
        if sender == recipient {
            return Err(ContractError::InvalidAddress);
        }

        if amount <= 0 {
            return Err(ContractError::InvalidAmount);
        }

        // #1844: Resolve the escrow token, defaulting to USDC, and require it to
        // be whitelisted before any funds move.
        let escrow_token = match token {
            Some(address) => address,
            None => get_usdc_token(&env)?,
        };
        if !is_token_whitelisted(&env, &escrow_token) {
            return Err(ContractError::TokenNotWhitelisted);
        }

        // #1846: Mirror the compliance checks performed by `create_remittance`.
        if !is_kyc_approved(&env, &sender) {
            return Err(ContractError::KycNotApproved);
        }
        if is_kyc_expired(&env, &sender) {
            return Err(ContractError::KycExpired);
        }

        // #1846: Abuse protection / per-sender rate limit.
        abuse_protection::check_rate_limit(&env, &sender, ActionType::Transfer)?;

        // #1846: Daily send limit, keyed on the token address as the corridor
        // currency so escrow volume counts against the same rolling window.
        let currency = String::from_str(&env, "escrow");
        let country = String::from_str(&env, "escrow");
        enforce_daily_send_limit(&env, &sender, &currency, &country, amount)?;

        let token_client = token::Client::new(&env, &escrow_token);
        token_client.transfer(&sender, &env.current_contract_address(), &amount);

        let counter = get_escrow_counter(&env)?;
        let transfer_id = counter.checked_add(1).ok_or(ContractError::Overflow)?;

        let ttl = crate::storage::get_escrow_ttl(&env)?;
        let expiry = if ttl == 0 {
            None
        } else {
            Some(
                env.ledger()
                    .timestamp()
                    .checked_add(ttl)
                    .ok_or(ContractError::Overflow)?,
            )
        };

        let escrow = Escrow {
            transfer_id,
            sender: sender.clone(),
            recipient: recipient.clone(),
            amount,
            token: escrow_token,
            expiry,
            status: EscrowStatus::Pending,
        };

        set_escrow(&env, transfer_id, &escrow);
        set_escrow_counter(&env, transfer_id);

        // #1855: Track pending escrow volume/count for `health()`.
        crate::storage::add_pending_escrow(&env, amount)?;

        // #1845: Maintain the per-user escrow indexes.
        crate::storage::append_escrow_by_sender(&env, &sender, transfer_id);
        crate::storage::append_escrow_by_recipient(&env, &recipient, transfer_id);

        emit_escrow_created(&env, transfer_id, sender, recipient, amount);

        Ok(transfer_id)
    }

    pub fn release_escrow(env: Env, caller: Address, transfer_id: u64) -> Result<(), ContractError> {
        // #1264: Block escrow release while paused.
        validate_not_paused(&env)?;
        let mut escrow = get_escrow(&env, transfer_id)?;

        require_admin(&env, &caller)?;

        if escrow.status != EscrowStatus::Pending {
            return Err(ContractError::InvalidEscrowStatus);
        }

        // #1847: Re-check the recipient blacklist at release time. A recipient
        // blacklisted after the escrow was created must not receive funds; the
        // sender can still reclaim via `refund_escrow` once the escrow expires.
        if is_user_blacklisted(&env, &escrow.recipient) {
            return Err(ContractError::UserBlacklisted);
        }

        // #1844: Pay out in the token stored on the escrow.
        let token_client = token::Client::new(&env, &escrow.token);
        token_client.transfer(
            &env.current_contract_address(),
            &escrow.recipient,
            &escrow.amount,
        );

        escrow.status = EscrowStatus::Released;
        set_escrow(&env, transfer_id, &escrow);
        crate::storage::remove_pending_escrow(&env, escrow.amount);

        emit_escrow_released(&env, transfer_id, escrow.recipient, escrow.amount, caller);

        Ok(())
    }

    /// Releases a pending escrow to the recipient, authorised by the sender (#1848).
    ///
    /// This is the common "goods/services received, I'm satisfied" path: the
    /// sender can pay out the recipient without waiting for an admin. The
    /// released funds are identical to `release_escrow`; only the authorisation
    /// and the `released_by_sender` flag on the `escrow_released` event differ.
    ///
    /// # Authorization
    ///
    /// Requires authentication from `escrow.sender`.
    ///
    /// # Errors
    /// - `ContractPaused` — the circuit breaker is active
    /// - `EscrowNotFound` — no escrow exists for `transfer_id`
    /// - `InvalidEscrowStatus` — the escrow is not `Pending`
    pub fn sender_release_escrow(env: Env, transfer_id: u64) -> Result<(), ContractError> {
        // #1264: Block escrow release while paused.
        validate_not_paused(&env)?;
        let mut escrow = get_escrow(&env, transfer_id)?;

        escrow.sender.require_auth();

        if escrow.status != EscrowStatus::Pending {
            return Err(ContractError::InvalidEscrowStatus);
        }

        let usdc_token = get_usdc_token(&env)?;
        let token_client = token::Client::new(&env, &usdc_token);
        token_client.transfer(
            &env.current_contract_address(),
            &escrow.recipient,
            &escrow.amount,
        );

        escrow.status = EscrowStatus::Released;
        set_escrow(&env, transfer_id, &escrow);
        crate::storage::remove_pending_escrow(&env, escrow.amount);

        emit_escrow_released(&env, transfer_id, escrow.recipient, escrow.amount, escrow.sender);

        Ok(())
    }

    /// Extends the refund expiry of an existing pending escrow (#1849).
    ///
    /// `update_escrow_ttl` only affects escrows created afterwards; this lets an
    /// existing escrow be given more time (for example while a delivery is
    /// delayed). The new expiry must be strictly later than the current one.
    ///
    /// # Authorization
    ///
    /// Requires authentication from `escrow.recipient`. The sender may also
    /// extend by calling this entry point directly (their own auth is then
    /// required); a joint sender+recipient extension is therefore expressed as
    /// two independent calls, each of which only ever moves the expiry later.
    ///
    /// # Errors
    /// - `ContractPaused` — the circuit breaker is active
    /// - `EscrowNotFound` — no escrow exists for `transfer_id`
    /// - `InvalidEscrowStatus` — the escrow is not `Pending`
    /// - `InvalidAmount` — `new_expiry` is not strictly later than the current expiry
    pub fn extend_escrow_expiry(
        env: Env,
        transfer_id: u64,
        new_expiry: u64,
    ) -> Result<(), ContractError> {
        // #1264: Block escrow mutation while paused.
        validate_not_paused(&env)?;
        let mut escrow = get_escrow(&env, transfer_id)?;

        escrow.recipient.require_auth();

        if escrow.status != EscrowStatus::Pending {
            return Err(ContractError::InvalidEscrowStatus);
        }

        let current_expiry = escrow.expiry.unwrap_or(0);
        if new_expiry <= current_expiry {
            return Err(ContractError::InvalidAmount);
        }

        escrow.expiry = Some(new_expiry);
        set_escrow(&env, transfer_id, &escrow);

        emit_escrow_expiry_extended(
            &env,
            transfer_id,
            current_expiry,
            new_expiry,
            escrow.recipient,
        );

        Ok(())
    }

    pub fn refund_escrow(env: Env, transfer_id: u64) -> Result<(), ContractError> {
        // #1264 PAUSE POLICY: refund_escrow is intentionally allowed while paused —
        // senders must be able to reclaim their own escrow during an incident.
        let mut escrow = get_escrow(&env, transfer_id)?;

        escrow.sender.require_auth();

        if escrow.status != EscrowStatus::Pending {
            return Err(ContractError::InvalidEscrowStatus);
        }

        // #1661: Sender may only reclaim after the escrow has expired.
        // Without this guard the sender can front-run release_escrow and the
        // escrow provides no guarantee to the recipient.
        //
        // #1829: the boundary comes from `is_escrow_expired`, the same answer the
        // batch processor reads. An escrow with no expiry is a permanent lock and
        // is never expired by time — the admin must release it.
        if !crate::storage::is_escrow_expired(&escrow, env.ledger().timestamp()) {
            return Err(ContractError::EscrowNotYetExpired);
        }

        // #1844: Refund in the token stored on the escrow.
        let token_client = token::Client::new(&env, &escrow.token);
        token_client.transfer(
            &env.current_contract_address(),
            &escrow.sender,
            &escrow.amount,
        );

        escrow.status = EscrowStatus::Refunded;
        set_escrow(&env, transfer_id, &escrow);
        crate::storage::remove_pending_escrow(&env, escrow.amount);

        emit_escrow_refunded(&env, transfer_id, escrow.sender, escrow.amount);

        Ok(())
    }

    pub fn get_escrow(env: Env, transfer_id: u64) -> Result<Escrow, ContractError> {
        crate::storage::get_escrow(&env, transfer_id)
    }

    /// Returns a page of escrows created by `sender` (#1845).
    ///
    /// `limit` is capped at 100 items per page. Returns the full `Escrow`
    /// records for the requested window, in creation order.
    pub fn get_escrows_by_sender(
        env: Env,
        sender: Address,
        offset: u32,
        limit: u32,
    ) -> Vec<Escrow> {
        let ids = crate::storage::get_escrows_by_sender_paged(&env, &sender, offset, limit);
        let mut escrows = Vec::new(&env);
        for i in 0..ids.len() {
            let id = ids.get_unchecked(i);
            if let Ok(escrow) = crate::storage::get_escrow(&env, id) {
                escrows.push_back(escrow);
            }
        }
        escrows
    }

    /// Returns a page of escrows addressed to `recipient` (#1845).
    ///
    /// `limit` is capped at 100 items per page. Returns the full `Escrow`
    /// records for the requested window, in creation order.
    pub fn get_escrows_by_recipient(
        env: Env,
        recipient: Address,
        offset: u32,
        limit: u32,
    ) -> Vec<Escrow> {
        let ids = crate::storage::get_escrows_by_recipient_paged(&env, &recipient, offset, limit);
        let mut escrows = Vec::new(&env);
        for i in 0..ids.len() {
            let id = ids.get_unchecked(i);
            if let Ok(escrow) = crate::storage::get_escrow(&env, id) {
                escrows.push_back(escrow);
            }
        }
        escrows
    }

    pub fn get_escrow_ttl(env: Env) -> Result<u64, ContractError> {
        crate::storage::get_escrow_ttl(&env)
    }

    /// Returns the decimals recorded for a whitelisted token (#1852).
    pub fn get_whitelisted_token_decimals(env: Env, token: Address) -> Option<u32> {
        get_token_decimals(&env, &token)
    }

    pub fn update_escrow_ttl(env: Env, caller: Address, ttl: u64) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        validate_escrow_ttl(ttl)?;
        let old = get_escrow_ttl(&env).unwrap_or(0);
        set_escrow_ttl(&env, ttl);
        crate::events::emit_config_updated(
            &env,
            soroban_sdk::symbol_short!("esc_ttl"),
            old,
            ttl,
            caller.clone(),
        );
        Ok(())
    }

    /// Withdraws accumulated platform fees to `to` (#1850).
    ///
    /// - `amount = None` withdraws the entire accumulated balance (legacy behaviour).
    /// - `amount = Some(x)` withdraws exactly `x`, which must satisfy
    ///   `0 < x <= accumulated`; the counter is decremented by `x`.
    ///
    /// Emits `fees_withdrawn` carrying both the withdrawn amount and the
    /// remaining accumulated balance.
    ///
    /// # Authorization
    ///
    /// Admin only.
    pub fn withdraw_fees(
        env: Env,
        caller: Address,
        to: Address,
        amount: Option<i128>,
    ) -> Result<(), ContractError> {
        // #1264: Block fee withdrawal while paused.
        validate_not_paused(&env)?;

        require_admin(&env, &caller)?;

        let accumulated = get_accumulated_fees(&env)?;

        let withdrawn = match amount {
            None => accumulated,
            Some(requested) => {
                if requested <= 0 || requested > accumulated {
                    return Err(ContractError::InvalidAmount);
                }
                requested
            }
        };

        if withdrawn <= 0 {
            return Err(ContractError::InvalidAmount);
        }

        let usdc_token = get_usdc_token(&env)?;
        let token_client = token::Client::new(&env, &usdc_token);
        token_client.transfer(&env.current_contract_address(), &to, &withdrawn);

        let remaining = accumulated
            .checked_sub(withdrawn)
            .ok_or(ContractError::Overflow)?;
        set_accumulated_fees(&env, remaining);

        let token = get_usdc_token(&env)?;
        emit_fees_withdrawn(&env, caller, to, token, withdrawn, remaining);

        Ok(())
    }

    pub fn process_expired_escrows(
        env: Env,
        transfer_ids: Vec<u64>,
    ) -> Result<Vec<u64>, ContractError> {
        // #1264 PAUSE POLICY: process_expired_escrows is intentionally allowed while
        // paused — expiry refunds are a user exit path and must remain available.
        if transfer_ids.len() > get_max_expired_batch_size(&env) {
            return Err(ContractError::InvalidBatchSize);
        }

        let now = env.ledger().timestamp();
        let mut processed_ids = Vec::new(&env);

        for i in 0..transfer_ids.len() {
            let transfer_id = transfer_ids.get_unchecked(i);
            let mut escrow = match crate::storage::get_escrow(&env, transfer_id) {
                Ok(value) => value,
                Err(_) => continue,
            };

            if escrow.status != EscrowStatus::Pending {
                continue;
            }

            // #1829: this used to be `now > expiry` while `refund_escrow` accepted
            // `now >= expiry`, so at exactly `now == expiry` a sender could reclaim
            // by hand but the batch processor walked past the escrow.
            if !crate::storage::is_escrow_expired(&escrow, now) {
                continue;
            }

            // #1844: Refund in the token stored on the escrow.
            let token_client = token::Client::new(&env, &escrow.token);
            token_client.transfer(
                &env.current_contract_address(),
                &escrow.sender,
                &escrow.amount,
            );

            escrow.status = EscrowStatus::Refunded;
            set_escrow(&env, transfer_id, &escrow);

            emit_escrow_refunded(&env, transfer_id, escrow.sender, escrow.amount);
            processed_ids.push_back(transfer_id);
        }

        Ok(processed_ids)
    }

    pub fn is_paused(env: Env) -> bool {
        crate::storage::is_paused(&env)
    }

    pub fn update_rate_limit(env: Env, caller: Address, cooldown_seconds: u64) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        let old = get_rate_limit_cooldown(&env).unwrap_or(0);
        set_rate_limit_cooldown(&env, cooldown_seconds);
        crate::events::emit_config_updated(
            &env,
            soroban_sdk::symbol_short!("rate_lim"),
            old,
            cooldown_seconds,
            caller.clone(),
        );

        Ok(())
    }

    pub fn get_rate_limit_cooldown(env: Env) -> Result<u64, ContractError> {
        get_rate_limit_cooldown(&env)
    }

    pub fn get_last_settlement_time(env: Env, sender: Address) -> Option<u64> {
        get_last_settlement_time(&env, &sender)
    }

    /// Returns a page of remittances created by `sender`.
    ///
    /// Pagination is shard-aware: only the shards that intersect the requested
    /// `[offset, offset + limit)` window are read, so the number of storage
    /// reads is proportional to the page size rather than the total number of
    /// remittances the sender has ever created.
    pub fn get_sender_remittances(
        env: Env,
        sender: Address,
        offset: u32,
        limit: u32,
    ) -> Vec<u64> {
        storage::get_sender_remittances_paged(&env, &sender, offset, limit)
    }

    /// Returns a page of remittances assigned to `agent`.
    ///
    /// Pagination is shard-aware: only the shards that intersect the requested
    /// `[offset, offset + limit)` window are read, so the number of storage
    /// reads is proportional to the page size rather than the total number of
    /// remittances the agent has ever handled.
    pub fn get_agent_remittances(
        env: Env,
        agent: Address,
        offset: u32,
        limit: u32,
    ) -> Vec<u64> {
        storage::get_agent_remittances_paged(&env, &agent, offset, limit)
    }

    /// Returns a page of full remittance records created by `sender` (#1853).
    ///
    /// Unlike [`Self::get_sender_remittances`], which returns only IDs, this
    /// view returns the complete [`Remittance`] records so a history page can
    /// be rendered in a single RPC simulation. `limit` is capped at
    /// `MAX_REMITTANCE_PAGE_SIZE` (100).
    pub fn get_remittance_records_by_sender(
        env: Env,
        sender: Address,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<Remittance>, ContractError> {
        if limit == 0 || limit > MAX_REMITTANCE_PAGE_SIZE {
            return Err(ContractError::InvalidBatchSize);
        }
        Ok(storage::get_remittance_records_by_sender(
            &env, &sender, offset, limit,
        ))
    }

    /// Returns a page of full remittance records assigned to `agent` (#1853).
    ///
    /// Agent-side equivalent of [`Self::get_remittance_records_by_sender`].
    /// `limit` is capped at `MAX_REMITTANCE_PAGE_SIZE` (100).
    pub fn get_remittance_records_by_agent(
        env: Env,
        agent: Address,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<Remittance>, ContractError> {
        if limit == 0 || limit > MAX_REMITTANCE_PAGE_SIZE {
            return Err(ContractError::InvalidBatchSize);
        }
        Ok(storage::get_remittance_records_by_agent(
            &env, &agent, offset, limit,
        ))
    }

    /// Returns every admin-tunable parameter in a single call (#1854).
    ///
    /// Aggregates the individual `get_*` views so admin dashboards and
    /// `ContractHealth` need only one RPC simulation. Read-only.
    pub fn get_config(env: Env) -> types::ContractConfig {
        let rate_limit = crate::rate_limit::get_rate_limit_config(&env).unwrap_or(
            crate::rate_limit::RateLimitConfig {
                max_requests: 100,
                window_seconds: 60,
                enabled: true,
            },
        );
        types::ContractConfig {
            platform_fee_bps: get_platform_fee_bps(&env).unwrap_or(0),
            protocol_fee_bps: get_protocol_fee_bps(&env),
            dispute_window: get_dispute_window(&env),
            processing_timeout: get_processing_timeout(&env),
            escrow_ttl: crate::storage::get_escrow_ttl(&env).unwrap_or(0),
            rate_limit_config: rate_limit,
            min_agent_reputation: get_min_agent_reputation(&env),
            cooldown_period: circuit_breaker_storage::get_cooldown_period(&env),
            treasury: get_treasury(&env).unwrap_or_else(|_| env.current_contract_address()),
            oracle: get_oracle_address(&env),
            min_amount: 0,
            max_amount: i128::MAX,
            max_expired_batch_size: crate::storage::get_max_expired_batch_size(&env),
            is_paused: crate::storage::is_paused(&env),
            admin_count: storage::get_admin_count(&env),
        }
    }

    /// Set daily send limit for a currency/country pair (admin only).
    ///
    /// `limit` must be greater than zero. Zero is rejected to prevent
    /// silently blocking all corridor transfers via an ambiguous no-op limit.
    pub fn set_daily_limit(
        env: Env,
        caller: Address,
        currency: String,
        country: String,
        limit: i128,
    ) -> Result<(), ContractError> {
        if limit <= 0 {
            return Err(ContractError::InvalidAmount);
        }

        require_admin(&env, &caller)?;

        let old_limit = crate::storage::get_daily_limit(&env, &currency, &country)
            .map(|cfg| cfg.limit);
        crate::storage::set_daily_limit(&env, &currency, &country, limit);
        crate::events::emit_daily_limit_updated(&env, currency, country, old_limit, limit, caller.clone());
        Ok(())
    }

    /// Remove a daily send limit for a currency/country corridor (admin only, #1659).
    ///
    /// After this call the corridor is unrestricted — transfers of any amount
    /// are accepted until a new limit is configured via `set_daily_limit`.
    ///
    /// Returns `ContractError::NotFound` when no limit exists for the corridor
    /// so callers can distinguish a successful removal from a no-op.
    pub fn remove_daily_limit(
        env: Env,
        caller: Address,
        currency: String,
        country: String,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        let old_limit = crate::storage::get_daily_limit(&env, &currency, &country)
            .ok_or(ContractError::NotFound)?
            .limit;
        crate::storage::remove_daily_limit(&env, &currency, &country);
        crate::events::emit_daily_limit_removed(&env, currency, country, old_limit, caller.clone());
        Ok(())
    }

    /// Set the maximum batch size for process_expired_remittances (admin only).
    ///
    /// # Arguments
    /// * `caller` - Admin address (must be authenticated)
    /// * `size` - New batch size limit. Must be between 1 and 200.
    ///
    /// # Tradeoffs
    /// Larger batches process more remittances per call but consume more ledger
    /// resources (CPU instructions and memory). Keep below 200 to avoid hitting
    /// Soroban resource limits. The default (50) is a safe starting point.
    pub fn set_max_expired_batch_size(
        env: Env,
        caller: Address,
        size: u32,
    ) -> Result<(), ContractError> {
        if size < 1 || size > 200 {
            return Err(ContractError::InvalidBatchSize);
        }
        require_admin(&env, &caller)?;
        let old = crate::storage::get_max_expired_batch_size(&env) as u64;
        crate::storage::set_max_expired_batch_size(&env, size);
        crate::events::emit_config_updated(
            &env,
            soroban_sdk::symbol_short!("exp_batch"),
            old,
            size as u64,
            caller.clone(),
        );
        Ok(())
    }

    /// Get daily send limit for a currency/country pair.
    pub fn get_daily_limit(env: Env, currency: String, country: String) -> Option<i128> {
        crate::storage::get_daily_limit(&env, &currency, &country).map(|cfg| cfg.limit)
    }

    /// Get a sender's daily limit status for a currency/country corridor.
    ///
    /// Returns `(limit, used, remaining, resets_at)` where:
    /// - `limit` is the configured corridor limit in stroops (0 = no limit set)
    /// - `used` is the rolling 24-hour volume already sent by this sender
    /// - `remaining` is `limit - used` (0 when no limit is configured)
    /// - `resets_at` is the Unix timestamp when the oldest in-window transfer ages
    ///   out of the rolling window and capacity is restored. It is `0` when
    ///   `used == 0` (nothing to reset — the full limit is already available).
    pub fn get_daily_limit_status(
        env: Env,
        sender: Address,
        currency: String,
        country: String,
    ) -> (i128, i128, i128, u64) {
        use crate::config::DAILY_LIMIT_WINDOW_SECONDS;
        use crate::storage::get_user_transfers;

        let now = env.ledger().timestamp();
        let window_start = now.saturating_sub(DAILY_LIMIT_WINDOW_SECONDS);

        let transfers = get_user_transfers(&env, &sender);
        let mut used: i128 = 0;
        let mut oldest_in_window: Option<u64> = None;

        for i in 0..transfers.len() {
            let record = transfers.get_unchecked(i);
            if record.timestamp > window_start
                && record.currency == currency
                && record.country == country
            {
                used = used.saturating_add(record.amount);
                oldest_in_window = match oldest_in_window {
                    Some(oldest) if oldest <= record.timestamp => Some(oldest),
                    _ => Some(record.timestamp),
                };
            }
        }

        let limit = crate::storage::get_daily_limit(&env, &currency, &country)
            .map(|cfg| cfg.limit)
            .unwrap_or(0);

        let remaining = if limit > 0 {
            limit.saturating_sub(used).max(0)
        } else {
            0
        };

        // resets_at: when the oldest in-window transfer exits the 24h window.
        // When nothing has been sent in the window (`used == 0`) the full limit is
        // available, so there is nothing to reset: return 0 rather than a
        // misleading `now + 24h`.
        let resets_at = match oldest_in_window {
            Some(oldest) => oldest.saturating_add(DAILY_LIMIT_WINDOW_SECONDS),
            None => 0,
        };

        (limit, used, remaining, resets_at)
    }

    /// Extend TTLs for critical persistent and instance storage keys (admin only).
    ///
    /// Bumps the TTL of the contract instance and all persistent
    /// remittance/escrow/agent records so they do not expire between backend
    /// scheduler runs.
    ///
    /// This walks the whole protocol in one invocation, so it only suits small
    /// deployments; see [`Self::extend_storage_ttl_page`] (#1827) for the
    /// bounded version.
    ///
    /// # Parameters
    /// - `caller`: Admin address (must be authorised)
    /// - `extend_by_ledgers`: Number of ledgers to extend TTL by (max 3_110_400 ≈ 1 year)
    ///
    /// # Returns
    /// `Ok(())` on success, or a `ContractError` if the caller is not an admin.
    pub fn extend_storage_ttl(
        env: Env,
        caller: Address,
        extend_by_ledgers: u32,
    ) -> Result<(), ContractError> {
        // `require_admin` already performs `caller.require_auth()`; do not call it again.
        require_admin(&env, &caller)?;
        crate::storage::extend_critical_ttls(&env, extend_by_ledgers);
        Ok(())
    }

    pub fn get_version(env: Env) -> soroban_sdk::String {
        soroban_sdk::String::from_str(&env, env!("CARGO_PKG_VERSION"))
    }

    /// Returns the current health status of the contract.
    ///
    /// Reports initialization state, pause status, admin count, total remittances
    /// created, and accumulated platform fees. Safe to call at any time.
    pub fn health(env: Env) -> health::HealthStatus {
        health::health(&env)
    }

    /// Batch settle multiple remittances with net settlement optimization.
    ///
    /// This function processes multiple remittances in a single transaction and applies
    /// net settlement logic to offset opposing transfers between the same parties.
    /// Only the net difference is executed on-chain, reducing total token transfers.
    ///
    /// # Benefits
    /// - Reduces on-chain transfer count by offsetting opposing flows
    /// - Preserves all fees and accounting integrity
    /// - Deterministic and order-independent results
    /// - Gas-efficient batch processing
    ///
    /// # Example
    /// If batch contains:
    /// - Remittance 1: A -> B: 100 USDC (fee: 2)
    /// - Remittance 2: B -> A: 90 USDC (fee: 1.8)
    ///
    /// Result: Single transfer of 10 USDC from A to B, total fees: 3.8
    ///
    /// # Parameters
    /// - `entries`: Vector of BatchSettlementEntry containing remittance IDs to settle,
    ///   plus the optional proof and recipient-details hash required by proof-gated or
    ///   recipient-verified remittances (#1626)
    ///
    /// # Returns
    /// BatchSettlementResult with list of successfully settled remittance IDs
    ///
    /// # Validation
    /// Each entry runs the same pipeline as `confirm_payout`: pre-confirm KYC/eligibility
    /// hook, proof verification when the settlement config requires it, and the
    /// recipient-hash check.
    ///
    /// # Errors
    /// - ContractPaused: Contract is in paused state
    /// - InvalidAmount: Batch size exceeds MAX_BATCH_SIZE or is empty
    /// - RemittanceNotFound: One or more remittance IDs don't exist
    /// - InvalidStatus: One or more remittances are not in Pending status
    /// - DuplicateSettlement: Duplicate remittance IDs in batch
    /// - MissingProof / InvalidProof: Proof-gated entry without a valid proof
    /// - MissingRecipientHash / RecipientHashMismatch: Recipient-hash check failed
    /// - Overflow: Arithmetic overflow in calculations
    pub fn batch_settle_with_netting(
        env: Env,
        agent: Address,
        entries: Vec<BatchSettlementEntry>,
    ) -> Result<BatchSettlementResult, ContractError> {
        if is_paused(&env) {
            return Err(ContractError::ContractPaused);
        }

        // #1667: Block netting settlements during migration to prevent state corruption.
        if crate::storage::is_migration_in_progress(&env) {
            return Err(ContractError::MigrationInProgress);
        }

        // SR-122: Require caller authentication. batch_settle_with_netting is an
        // admin-only reconciliation path; only a registered, Settler-role agent or
        // the contract admin may invoke it.
        agent.require_auth();

        // Validate batch size
        let batch_size = entries.len();
        if batch_size == 0 {
            return Err(ContractError::InvalidBatchSize);
        }
        if batch_size > MAX_BATCH_SIZE {
            return Err(ContractError::InvalidBatchSize);
        }

        // SR-122: Validate the caller is either admin or a registered Settler-role agent.
        let is_admin_caller = storage::is_admin(&env, &agent);
        if !is_admin_caller {
            crate::storage::require_agent_authorized(&env, &agent)?;
            require_role_settler(&env, &agent)?;
        }

        // Load all remittances and validate
        let mut remittances = Vec::new(&env);
        let mut seen_ids = Vec::new(&env);
        // #1620: netting is only valid within a single token denomination.
        let mut batch_token: Option<Address> = None;

        for i in 0..batch_size {
            let entry = entries.get_unchecked(i);
            let remittance_id = entry.remittance_id;

            // Check for duplicate IDs in batch
            for j in 0..seen_ids.len() {
                if seen_ids.get_unchecked(j) == remittance_id {
                    return Err(ContractError::DuplicateSettlement);
                }
            }
            seen_ids.push_back(remittance_id);

            // Load and validate remittance
            let remittance = get_remittance(&env, remittance_id)?;

            // SR-122: Enforce that only the assigned agent (or admin) may settle each entry.
            if !is_admin_caller && remittance.agent != agent {
                return Err(ContractError::Unauthorized);
            }

            // Verify remittance is pending or processing
            if remittance.status != RemittanceStatus::Pending
                && remittance.status != RemittanceStatus::Processing
            {
                return Err(ContractError::InvalidStatus);
            }

            // Check for duplicate settlement execution
            if has_settlement_hash(&env, remittance_id) {
                return Err(ContractError::DuplicateSettlement);
            }

            // Check expiry
            if let Some(expiry_time) = remittance.expiry {
                let current_time = env.ledger().timestamp();
                if current_time > expiry_time {
                    return Err(ContractError::SettlementExpired);
                }
            }

            // #1620: Reject mixed-token batches — netting across different
            // denominations would pay agents in the wrong asset.
            match &batch_token {
                None => batch_token = Some(remittance.token.clone()),
                Some(token) => {
                    if *token != remittance.token {
                        return Err(ContractError::MixedTokenBatch);
                    }
                }
            }

            // SR-122: Enforce per-agent daily withdrawal cap for each entry.
            storage::check_and_record_agent_withdrawal(&env, &remittance.agent, remittance.amount)?;

            remittances.push_back(remittance);
        }

        // Compute net settlements.
        // Gas note: netting offsets opposing flows so fewer token transfer calls are executed.
        let netting_result = compute_net_settlements(&env, &remittances)?;
        let net_transfers = netting_result.net_transfers;

        // Validate net settlement calculations
        validate_net_settlement(&remittances, &net_transfers)?;

        // Batch read storage values once
        // #1620: settle in the remittance token, not the contract's default USDC.
        let settlement_token = match batch_token {
            Some(token) => token,
            None => get_usdc_token(&env)?,
        };
        let mut current_fees = get_accumulated_fees(&env)?;

        let token_client = token::Client::new(&env, &settlement_token);

        // Execute net transfers
        for i in 0..net_transfers.len() {
            let transfer = net_transfers.get_unchecked(i);

            // Determine actual sender and recipient based on net_amount sign
            let (from, to, amount) = if transfer.net_amount > 0 {
                // Positive: party_a -> party_b
                (
                    transfer.party_a.clone(),
                    transfer.party_b.clone(),
                    transfer.net_amount,
                )
            } else if transfer.net_amount < 0 {
                // Negative: party_b -> party_a
                (
                    transfer.party_b.clone(),
                    transfer.party_a.clone(),
                    -transfer.net_amount,
                )
            } else {
                // Zero: complete offset, no transfer needed
                continue;
            };

            // Calculate payout amount (net amount minus fees)
            let payout_amount = amount
                .checked_sub(transfer.total_fees)
                .ok_or(ContractError::Overflow)?;

            // Execute the net transfer from contract to recipient
            token_client.transfer(&env.current_contract_address(), &to, &payout_amount);

            // Accumulate fees in memory with overflow check
            current_fees = current_fees
                .checked_add(transfer.total_fees)
                .ok_or(ContractError::Overflow)?;
        }

        // #1622: The integrator share of each remittance's fee is credited to the
        // integrator balance below, so it must not also stay in the platform
        // accumulated_fees pot. Deduct it here so the two shares sum to exactly the
        // total fees collected and the contract never owes more than it holds.
        let mut integrator_fees_total = 0i128;
        for i in 0..remittances.len() {
            let remittance = remittances.get_unchecked(i);
            if storage::get_remittance_integrator(&env, remittance.id).is_some() {
                integrator_fees_total = integrator_fees_total
                    .checked_add(remittance.fee / 10)
                    .ok_or(ContractError::Overflow)?;
            }
        }
        current_fees = current_fees
            .checked_sub(integrator_fees_total)
            .ok_or(ContractError::Overflow)?;

        // #1664: Emit one net_settlement event that lists every participating
        // remittance ID.  Doing it here (after the net-transfer loop, before the
        // per-remittance bookkeeping loop) means all IDs are collected and the
        // event is emitted once per batch rather than once per net-transfer pair.
        {
            let mut participating_ids = Vec::new(&env);
            for k in 0..remittances.len() {
                participating_ids.push_back(remittances.get_unchecked(k).id);
            }
            emit_net_settlement(&env, &participating_ids);
        }

        // Write accumulated fees once at the end
        // For batch settlement, check if accumulation would exceed MAX_FEES
        if current_fees > MAX_FEES {
            // Flush current accumulated fees and write new total
            trigger_flush(&env, &usdc_token, current_fees)?;
            storage::set_accumulated_fees_for_token(&env, &usdc_token, 0);
        } else {
            storage::set_accumulated_fees_for_token(&env, &usdc_token, current_fees);
        }

        // #1665: Complete each remittance through the canonical bookkeeping steps so
        // that agent stats, treasury protocol fee, integrator accrual, idempotency
        // cleanup, cooldown recording and rate-limit timestamps match the single-item
        // confirm_payout path.  The net token transfers were already executed above, so
        // we only perform state transitions and accounting here (no second transfer).
        let mut settled_ids = Vec::new(&env);

        for i in 0..remittances.len() {
            let mut remittance = remittances.get_unchecked(i);

            // SR-122 / SR-125: set settlement hash before status change (optimistic lock),
            // then route the status update through the canonical state machine.
            set_settlement_hash(&env, remittance.id);

            // Transition through Processing if still Pending, then to Completed.
            if remittance.status == RemittanceStatus::Pending {
                crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Processing)?;
                storage::add_processing_volume(&env, remittance.amount)?;
            }
            crate::transitions::transition_status(&env, &mut remittance, RemittanceStatus::Completed)?;
            storage::sub_processing_volume(&env, remittance.amount)?;
            storage::add_completed_volume(&env, remittance.amount)?;
            set_remittance(&env, remittance.id, &remittance);

            // #1665a: Update agent reputation stats (was missing from netting path).
            let mut stats = crate::storage::get_agent_stats(&env, &remittance.agent);
            stats.total_settlements += 1;
            stats.total_settlement_time += env
                .ledger()
                .timestamp()
                .saturating_sub(remittance.created_at);
            stats.last_active_timestamp = env.ledger().timestamp();
            let successful = stats.total_settlements.saturating_sub(stats.failed_settlements);
            stats.success_rate_bps = successful
                .saturating_mul(10000)
                .checked_div(stats.total_settlements)
                .unwrap_or(10000);
            crate::storage::set_agent_stats(&env, &remittance.agent, &stats);

            // #1665b: Accrue treasury protocol fee from the per-remittance platform fee.
            // The net token transfer above already paid the net amount to the recipient;
            // we still owe the treasury its slice of each individual remittance's fee.
            let fee_breakdown = fee_service::breakdown_from_platform_fee(
                &env,
                remittance.amount,
                remittance.fee,
                remittance.protocol_fee,
            )?;
            let protocol_fee = fee_breakdown.protocol_fee;
            if protocol_fee > 0 {
                let token_client_inner = token::Client::new(&env, &settlement_token);
                let treasury = get_treasury(&env)?;
                token_client_inner.transfer(
                    &env.current_contract_address(),
                    &treasury,
                    &protocol_fee,
                );
            }

            // #1665c: Accrue integrator share (10% of platform fee) if applicable.
            if let Some(intg) = storage::get_remittance_integrator(&env, remittance.id) {
                let integrator_share = remittance.fee / 10;
                if integrator_share > 0 {
                    storage::add_integrator_balance(&env, &intg, integrator_share);
                }
            }

            // #1665d: Record the Settlement action for cooldown tracking.
            record_action(&env, &remittance.agent, ActionType::Settlement);

            // #1665e: Update last settlement time for sender rate limiting.
            set_last_settlement_time(&env, &remittance.sender, env.ledger().timestamp());

            // #1665f: Cleanup idempotency record on terminal state.
            if let Some(idem_key) = storage::take_remittance_idempotency_key(&env, remittance.id) {
                storage::remove_idempotency_record(&env, &idem_key);
            }

            // #1666: `payout_amount` previously computed here was never read; removed.
            emit_remittance_completed(&env, remittance.id, remittance.sender, remittance.agent);

            settled_ids.push_back(remittance.id);
        }

        Ok(BatchSettlementResult { settled_ids })
    }

    /// Creates multiple remittances in one transaction (#590).
    ///
    /// # Deprecated
    ///
    /// This is a legacy alias of [`Self::batch_create_remittances`] and is
    /// scheduled for removal in a future release. It is kept only for ABI
    /// compatibility with existing integrators.
    ///
    /// Note that this alias emits an additional `("batch", "created")` event
    /// that the canonical `batch_create_remittances` entrypoint does not emit.
    /// New integrations should call `batch_create_remittances` directly to
    /// avoid relying on this extra event.
    #[deprecated(
        note = "use `batch_create_remittances` instead; this alias will be removed in a future release"
    )]
    pub fn create_batch_remittance(
        env: Env,
        sender: Address,
        entries: Vec<BatchCreateEntry>,
    ) -> Result<Vec<u64>, ContractError> {
        let ids = Self::batch_create_remittances(env.clone(), sender.clone(), entries)?;
        env.events().publish(
            (soroban_sdk::symbol_short!("batch"), soroban_sdk::symbol_short!("created")),
            (sender, ids.len()),
        );
        Ok(ids)
    }

    /// Confirms payouts for multiple remittances in one transaction (#590).
    ///
    /// Each entry carries an optional proof and optional recipient-details hash
    /// so that proof-gated or recipient-hashed remittances can participate in a
    /// batch without failing the whole batch (#1668).
    pub fn confirm_batch_payout(
        env: Env,
        agent: Address,
        entries: Vec<BatchPayoutEntry>,
    ) -> Result<Vec<u64>, ContractError> {
        // #1264 PAUSE POLICY: pause is enforced inside confirm_payout_inner → validate_confirm_payout_request.
        let batch_size = entries.len();
        if batch_size == 0 || batch_size > MAX_BATCH_SIZE {
            return Err(ContractError::InvalidBatchSize);
        }
        // Perform the per-agent abuse-protection gate-check once for the whole batch.
        // Individual items skip it via check_abuse=false to avoid intra-batch false
        // positives when all payouts occur at the same ledger timestamp.
        abuse_protection::check_rate_limit(&env, &agent, ActionType::Settlement)?;
        check_cooldown(&env, &agent, ActionType::Settlement)?;

        let mut confirmed = Vec::new(&env);
        for i in 0..batch_size {
            let entry = entries.get_unchecked(i);
            Self::confirm_payout_inner(
                env.clone(),
                agent.clone(),
                entry.remittance_id,
                entry.proof,
                entry.recipient_details_hash,
                false,
            )?;
            confirmed.push_back(entry.remittance_id);
        }
        env.events().publish(
            (soroban_sdk::symbol_short!("batch"), soroban_sdk::symbol_short!("paid")),
            confirmed.len(),
        );
        Ok(confirmed)
    }

    /// Sets the minimum agent reputation threshold (#591). Admin only.
    pub fn set_min_agent_reputation(env: Env, caller: Address, threshold: u32) -> Result<(), ContractError> {
        if threshold > 100 { return Err(ContractError::InvalidReputationScore); }
        require_admin(&env, &caller)?;
        let old = storage::get_min_agent_reputation(&env) as u64;
        storage::set_min_agent_reputation(&env, threshold);
        crate::events::emit_config_updated(
            &env,
            soroban_sdk::symbol_short!("min_rep"),
            old,
            threshold as u64,
            caller.clone(),
        );
        Ok(())
    }

    /// Returns the current minimum agent reputation threshold.
    pub fn get_min_agent_reputation(env: Env) -> u32 {
        storage::get_min_agent_reputation(&env)
    }

    /// Check if a token is whitelisted.
    pub fn is_token_whitelisted(env: Env, token: Address) -> bool {
        crate::storage::is_token_whitelisted(&env, &token)
    }

    /// Get all whitelisted tokens.
    ///
    /// Returns a vector of all token addresses that are currently whitelisted.
    /// This is a public view function that can be called by anyone.
    pub fn get_whitelisted_tokens(env: Env) -> Vec<Address> {
        crate::storage::get_all_whitelisted_tokens(&env)
    }

    /// Update rate limit configuration. Only admins can call this.
    ///
    /// # Parameters
    /// - `caller`: Admin address (must be authorized)
    /// - `max_requests`: Maximum number of requests allowed per window
    /// - `window_seconds`: Time window in seconds
    /// - `enabled`: Whether rate limiting is enabled
    ///
    /// # Errors
    /// - `InvalidRateLimitConfig` — when `enabled` is true and `max_requests`
    ///   or `window_seconds` is zero, or `window_seconds` exceeds
    ///   `MAX_RATE_LIMIT_WINDOW_SECONDS` (1 day).
    ///
    /// # Example
    /// ```ignore
    /// // Set rate limit to 50 requests per 30 seconds
    /// contract.update_rate_limit_config(&admin, 50, 30, true)?;
    /// ```
    pub fn update_rate_limit_config(
        env: Env,
        caller: Address,
        max_requests: u32,
        window_seconds: u64,
        enabled: bool,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        // #1832: read the outgoing values before they are overwritten, so the
        // event can carry both sides of the change. A contract that has never
        // had a rate limit configured has no previous values to report.
        let previous = crate::rate_limit::get_rate_limit_config(&env)
            .map(|c| (c.max_requests, c.window_seconds, c.enabled))
            .unwrap_or((0, 0, false));

        let config = RateLimitConfig {
            max_requests,
            window_seconds,
            enabled,
        };

        set_rate_limit_config(&env, config);

        // #1832: every other admin setter announces itself. This one changed
        // the limits silently, so neither an indexer nor the admin audit log
        // could see a limit move.
        crate::events::emit_rate_limit_config_updated(
            &env,
            caller,
            previous,
            (max_requests, window_seconds, enabled),
        );

        Ok(())
    }

    /// Get current rate limit configuration
    ///
    /// # Returns
    /// Tuple of (max_requests, window_seconds, enabled)
    pub fn get_rate_limit_config(env: Env) -> Result<(u32, u64, bool), ContractError> {
        let config = crate::rate_limit::get_rate_limit_config(&env)?;
        Ok((config.max_requests, config.window_seconds, config.enabled))
    }

    /// Get rate limit status for a specific address
    ///
    /// # Parameters
    /// - `address`: Address to check
    ///
    /// # Returns
    /// Tuple of (current_requests, max_requests, window_seconds)
    pub fn get_rate_limit_status(
        env: Env,
        address: Address,
    ) -> Result<(u32, u32, u64), ContractError> {
        crate::rate_limit::get_rate_limit_status(&env, &address)
    }

    /// Reclaims storage rent for an address's expired sliding-window rate-limit
    /// entries ahead of their natural TTL expiry. Permissionless: anyone may call
    /// this for any address, since it only removes entries that already have zero
    /// active requests in the current window and cannot affect that address's
    /// limits. Mitigates the storage-growth griefing vector where an attacker
    /// spins up many addresses to inflate contract storage cheaply.
    pub fn cleanup_rate_limit_entries(env: Env, address: Address) {
        let window_seconds = crate::rate_limit::get_rate_limit_config(&env)
            .map(|config| config.window_seconds)
            .unwrap_or(crate::config::DEFAULT_RATE_LIMIT_WINDOW_SECONDS);
        crate::rate_limit::cleanup_stale_entries(&env, &address, window_seconds);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Protocol Fee Management
    // ═══════════════════════════════════════════════════════════════════════════

    /// Updates the protocol fee (Admin only, max 200 bps)
    pub fn update_protocol_fee(
        env: Env,
        caller: Address,
        fee_bps: u32,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        set_protocol_fee_bps(&env, fee_bps)?;
        emit_protocol_fee_updated(&env, caller, fee_bps);
        Ok(())
    }

    /// Updates the platform fee for a whitelisted token (Admin only).
    pub fn update_token_fee(
        env: Env,
        caller: Address,
        token: Address,
        fee_bps: u32,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        if !is_token_whitelisted(&env, &token) {
            return Err(ContractError::TokenNotWhitelisted);
        }
        set_token_fee_bps(&env, &token, fee_bps)?;
        emit_token_fee_updated(&env, caller, token.clone(), fee_bps);
        Ok(())
    }

    /// Gets the configured platform fee for a whitelisted token.
    pub fn get_token_fee_bps(env: Env, token: Address) -> Option<u32> {
        get_token_fee_bps(&env, &token)
    }

    /// Updates the treasury address (Admin only)
    pub fn update_treasury(
        env: Env,
        caller: Address,
        treasury: Address,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        if treasury == env.current_contract_address() {
            return Err(ContractError::InvalidAddress);
        }
        let old_treasury = get_treasury(&env).ok();
        set_treasury(&env, &treasury);
        emit_treasury_updated(&env, caller, old_treasury, treasury);
        Ok(())
    }

    /// Gets the current protocol fee in basis points
    pub fn get_protocol_fee_bps(env: Env) -> u32 {
        get_protocol_fee_bps(&env)
    }

    /// Gets the treasury address
    pub fn get_treasury(env: Env) -> Result<Address, ContractError> {
        get_treasury(&env)
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Role-Based Authorization Functions
    // ═══════════════════════════════════════════════════════════════════════════

    /// Assigns a role to an address (Admin only)
    pub fn assign_role(
        env: Env,
        caller: Address,
        address: Address,
        role: Role,
    ) -> Result<(), ContractError> {
        caller.require_auth();
        require_role_admin(&env, &caller)?;
        assign_role(&env, &address, &role);
        Ok(())
    }

    /// Removes a role from an address (Admin only)
    pub fn remove_role(
        env: Env,
        caller: Address,
        address: Address,
        role: Role,
    ) -> Result<(), ContractError> {
        caller.require_auth();
        require_role_admin(&env, &caller)?;
        remove_role(&env, &address, &role);
        Ok(())
    }

    /// Checks if an address has a specific role
    pub fn has_role(env: Env, address: Address, role: Role) -> bool {
        has_role(&env, &address, &role)
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Fee Strategy Management
    // ═══════════════════════════════════════════════════════════════════════════

    /// Updates the fee strategy (Admin only)
    ///
    /// Allows switching between different fee calculation methods:
    /// - Percentage: Fee based on basis points (e.g., 250 = 2.5%)
    /// - Flat: Fixed fee amount regardless of transaction size
    /// - Dynamic: Tiered fee that decreases for larger amounts
    ///
    /// # Arguments
    /// * `caller` - Admin address (must be authorized)
    /// * `strategy` - New fee strategy to apply
    ///
    /// # Examples
    /// ```ignore
    /// // Set 2.5% percentage fee
    /// contract.update_fee_strategy(&admin, FeeStrategy::Percentage(250))?;
    ///
    /// // Set flat 100 USDC fee
    /// contract.update_fee_strategy(&admin, FeeStrategy::Flat(100_0000000))?;
    ///
    /// // Set dynamic tiered fee starting at 4%
    /// contract.update_fee_strategy(&admin, FeeStrategy::Dynamic(400))?;
    /// ```
    pub fn update_fee_strategy(
        env: Env,
        caller: Address,
        strategy: FeeStrategy,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        set_fee_strategy(&env, &strategy);
        Ok(())
    }

    /// Gets the current fee strategy
    pub fn get_fee_strategy(env: Env) -> FeeStrategy {
        get_fee_strategy(&env)
    }

    /// Calculates fee breakdown for a given amount
    ///
    /// Returns detailed breakdown of all fees that would be applied to a transaction.
    /// Useful for displaying fee information to users before they commit to a transaction.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `amount` - Transaction amount to calculate fees for
    ///
    /// # Returns
    ///
    /// Complete fee breakdown including platform fee, protocol fee, and net amount
    pub fn calculate_fee_breakdown(env: Env, amount: i128) -> Result<FeeBreakdown, ContractError> {
        fee_service::calculate_fees_with_breakdown(&env, amount, None, None)
    }

    /// Returns the frozen fee breakdown for an existing remittance.
    pub fn breakdown_from_platform_fee(
        env: Env,
        remittance_id: u64,
    ) -> Result<FeeBreakdown, ContractError> {
        let remittance = get_remittance(&env, remittance_id)?;
        fee_service::breakdown_from_platform_fee(
            &env,
            remittance.amount,
            remittance.fee,
            remittance.protocol_fee,
        )
    }

    /// Calculates fee breakdown with corridor-specific configuration
    ///
    /// Applies country-to-country fee rules for cross-border transactions.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `amount` - Transaction amount
    /// * `corridor` - Corridor configuration with country codes and fee rules
    ///
    /// # Returns
    ///
    /// Fee breakdown using corridor-specific rates
    pub fn fee_breakdown_corridor(
        env: Env,
        amount: i128,
        corridor: FeeCorridor,
    ) -> Result<FeeBreakdown, ContractError> {
        fee_service::calculate_fees_with_breakdown(&env, amount, None, Some(&corridor))
    }

    /// Sets a fee corridor configuration for a country pair
    ///
    /// Allows admin to configure specific fee rules for cross-border corridors.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `corridor` - Corridor configuration with country codes and fee rules
    ///
    /// # Authorization
    ///
    /// Requires admin authentication
    pub fn set_fee_corridor(
        env: Env,
        caller: Address,
        corridor: FeeCorridor,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        storage::set_fee_corridor(&env, &corridor);
        Ok(())
    }

    /// Gets a fee corridor configuration for a country pair
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `from_country` - Source country code (ISO 3166-1 alpha-2)
    /// * `to_country` - Destination country code (ISO 3166-1 alpha-2)
    ///
    /// # Returns
    ///
    /// Corridor configuration if exists, None otherwise
    pub fn get_fee_corridor(
        env: Env,
        from_country: String,
        to_country: String,
    ) -> Option<FeeCorridor> {
        storage::get_fee_corridor(&env, &from_country, &to_country)
    }

    /// Removes a fee corridor configuration
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `from_country` - Source country code
    /// * `to_country` - Destination country code
    ///
    /// # Authorization
    ///
    /// Requires admin authentication
    pub fn remove_fee_corridor(
        env: Env,
        caller: Address,
        from_country: String,
        to_country: String,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        storage::remove_fee_corridor(&env, &from_country, &to_country);
        Ok(())
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Corridor Volume Cap
    // ═══════════════════════════════════════════════════════════════════════════

    /// Configures the cumulative volume cap for a corridor (admin only).
    ///
    /// `max_volume` is the maximum cumulative volume allowed per window and
    /// `window_seconds` the window length. The window starts at the current
    /// ledger timestamp.
    pub fn set_corridor_volume_cap(
        env: Env,
        caller: Address,
        currency: String,
        country: String,
        max_volume: i128,
        window_seconds: u64,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        if max_volume <= 0 || window_seconds == 0 {
            return Err(ContractError::InvalidAmount);
        }
        let cap = storage::CorridorVolumeCap {
            max_volume,
            window_seconds,
            window_start: env.ledger().timestamp(),
        };
        storage::set_corridor_volume_cap(&env, &currency, &country, &cap);
        Ok(())
    }

    /// Returns the accumulated corridor volume within the current window.
    pub fn get_corridor_volume(env: Env, currency: String, country: String) -> i128 {
        storage::get_corridor_volume_accumulated(&env, &currency, &country)
    }

    /// Records corridor volume, enforcing the configured cap (admin only).
    ///
    /// Returns `ContractError::DailySendLimitExceeded` when the cap would be
    /// exceeded within the current window.
    pub fn record_corridor_volume(
        env: Env,
        caller: Address,
        currency: String,
        country: String,
        amount: i128,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        storage::check_and_increment_corridor_volume(&env, &currency, &country, amount)
    }

    /// Advances the corridor volume window to the current ledger timestamp and
    /// resets the accumulator (admin only).
    pub fn advance_corridor_window(
        env: Env,
        caller: Address,
        currency: String,
        country: String,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;
        storage::reset_corridor_volume_window(&env, &currency, &country);
        Ok(())
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Transfer State Registry (Read-Only for Indexers)
    // ═══════════════════════════════════════════════════════════════════════════

    /// Gets the current state of a transfer (read-only for indexers)
    pub fn get_transfer_state(env: Env, transfer_id: u64) -> Option<RemittanceStatus> {
        get_remittance(&env, transfer_id).ok().map(|r| r.status)
    }

    // ========== Asset Verification Functions ==========

    /// Stores or updates asset verification data (admin only).
    ///
    /// This function is called by the off-chain verification service to store
    /// verification results on-chain. The backend service performs checks against
    /// Stellar Expert, stellar.toml, anchor registries, and transaction history.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `asset_code` - Asset code (e.g., "USDC")
    /// * `issuer` - Issuer address
    /// * `status` - Verification status (Verified, Unverified, Suspicious)
    /// * `reputation_score` - Score from 0-100
    /// * `trustline_count` - Number of trustlines
    /// * `has_toml` - Whether asset has valid stellar.toml
    /// * `token_contract` - Optional token contract address to associate with this record.
    ///   When provided, `create_remittance` can look up the verification status by token
    ///   address so that suspicious-asset checks are automatically enforced (SR-124).
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Verification data stored successfully
    /// * `Err(ContractError::NotInitialized)` - Contract not initialized
    /// * `Err(ContractError::InvalidReputationScore)` - Score not in 0-100 range
    ///
    /// # Authorization
    ///
    /// Requires authentication from a registered admin.
    pub fn set_asset_verification(
        env: Env,
        caller: Address,
        asset_code: String,
        issuer: Address,
        status: VerificationStatus,
        reputation_score: u32,
        trustline_count: u64,
        has_toml: bool,
        token_contract: Option<Address>,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        if reputation_score > 100 {
            return Err(ContractError::InvalidReputationScore);
        }

        let verification = AssetVerification {
            asset_code: asset_code.clone(),
            issuer: issuer.clone(),
            status,
            reputation_score,
            last_verified: env.ledger().timestamp(),
            trustline_count,
            has_toml,
        };

        set_asset_verification(&env, &verification);

        // SR-124: If the admin supplies the token contract address, record the reverse
        // mapping so create_remittance can look up this record by token address.
        if let Some(ref token_addr) = token_contract {
            storage::set_token_asset_info(&env, token_addr, &asset_code, &issuer);
        }

        Ok(())
    }

    /// Retrieves asset verification data.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `asset_code` - Asset code to look up
    /// * `issuer` - Issuer address
    ///
    /// # Returns
    ///
    /// * `Ok(AssetVerification)` - The verification record
    /// * `Err(ContractError::AssetNotFound)` - Asset not found in verification database
    pub fn get_asset_verification(
        env: Env,
        asset_code: String,
        issuer: Address,
    ) -> Result<AssetVerification, ContractError> {
        get_asset_verification(&env, &asset_code, &issuer)
    }

    /// Checks if an asset has verification data stored.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `asset_code` - Asset code to check
    /// * `issuer` - Issuer address
    ///
    /// # Returns
    ///
    /// * `true` - Asset has verification data
    /// * `false` - Asset not found in verification database
    pub fn has_asset_verification(env: Env, asset_code: String, issuer: Address) -> bool {
        has_asset_verification(&env, &asset_code, &issuer)
    }

    /// Validates that an asset is safe to use (not suspicious).
    ///
    /// This can be called before creating remittances to ensure the asset
    /// being used is not flagged as suspicious.
    ///
    /// # Arguments
    ///
    /// * `env` - The contract execution environment
    /// * `asset_code` - Asset code to validate
    /// * `issuer` - Issuer address
    ///
    /// # Returns
    ///
    /// * `Ok(())` - Asset is safe to use
    /// * `Err(ContractError::SuspiciousAsset)` - Asset is flagged as suspicious
    /// * `Err(ContractError::AssetNotFound)` - Asset not in verification database
    pub fn validate_asset_safety(
        env: Env,
        asset_code: String,
        issuer: Address,
    ) -> Result<(), ContractError> {
        let verification = get_asset_verification(&env, &asset_code, &issuer)?;

        if verification.status == VerificationStatus::Suspicious {
            return Err(ContractError::SuspiciousAsset);
        }

        Ok(())
    }

    // === Transaction Controller Functions ===

    /// Execute a complete transaction with validation, KYC, contract call, and anchor operations
    pub fn execute_transaction(
        env: Env,
        user: Address,
        agent: Address,
        amount: i128,
        expiry: Option<u64>,
    ) -> Result<TransactionRecord, ContractError> {
        TransactionController::execute_transaction(&env, user, agent, amount, expiry)
    }

    /// Get transaction status and details
    pub fn get_transaction_status(
        env: Env,
        remittance_id: u64,
    ) -> Result<TransactionRecord, ContractError> {
        TransactionController::get_transaction_status(&env, remittance_id)
    }

    /// Retry a failed transaction
    pub fn retry_transaction(
        env: Env,
        remittance_id: u64,
    ) -> Result<TransactionRecord, ContractError> {
        TransactionController::retry_transaction(&env, remittance_id)
    }

    // === User Management Functions ===

    /// Adds a user to the blacklist.
    ///
    /// Requires authentication from the configured admin.
    ///
    /// # Deprecated
    /// Thin wrapper over `set_blacklist_status`. Scheduled for removal in the
    /// next ABI version — use `set_blacklist_status(caller, user, true)` instead.
    #[deprecated(note = "use set_blacklist_status(caller, user, true); removed in the next ABI version")]
    pub fn blacklist_user(env: Env, caller: Address, user: Address) -> Result<(), ContractError> {
        Self::set_blacklist_status(&env, caller, user, true)
    }

    /// Removes a user from the blacklist.
    ///
    /// Requires authentication from the configured admin.
    ///
    /// # Deprecated
    /// Thin wrapper over `set_blacklist_status`. Scheduled for removal in the
    /// next ABI version — use `set_blacklist_status(caller, user, false)` instead.
    #[deprecated(note = "use set_blacklist_status(caller, user, false); removed in the next ABI version")]
    pub fn remove_from_blacklist(env: Env, caller: Address, user: Address) -> Result<(), ContractError> {
        Self::set_blacklist_status(&env, caller, user, false)
    }

    /// Set user blacklist status (admin only)
    ///
    /// # Deprecated
    /// Thin wrapper over `set_blacklist_status`. Scheduled for removal in the
    /// next ABI version — use `set_blacklist_status(caller, user, blacklisted)` instead.
    #[deprecated(note = "use set_blacklist_status(caller, user, blacklisted); removed in the next ABI version")]
    pub fn set_user_blacklisted(
        env: Env,
        caller: Address,
        user: Address,
        blacklisted: bool,
    ) -> Result<(), ContractError> {
        Self::set_blacklist_status(&env, caller, user, blacklisted)
    }

    /// Check if user is blacklisted
    pub fn is_user_blacklisted(env: Env, user: Address) -> bool {
        is_user_blacklisted(&env, &user)
    }

    /// Set user KYC approval status (admin only)
    pub fn set_kyc_approved(
        env: Env,
        caller: Address,
        user: Address,
        approved: bool,
        expiry: u64,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        // #1677: An approval must not already be expired when it is granted.
        if approved && expiry <= env.ledger().timestamp() {
            return Err(ContractError::InvalidExpiry);
        }

        set_kyc_approved(&env, &user, approved);
        if approved {
            set_kyc_expiry(&env, &user, expiry);
        } else {
            // Revoking clears any stored expiry so a stale timestamp cannot linger.
            clear_kyc_expiry(&env, &user);
        }

        // #1677: Emit an audit event for every KYC change.
        emit_kyc_updated(&env, user, approved, Some(expiry), caller.clone());
        Ok(())
    }

    /// Bulk KYC approval/revocation (#1857).
    ///
    /// Applies the same validation as [`Self::set_kyc_approved`] to every entry
    /// *before* any state is written, so a single invalid entry reverts the
    /// whole batch. Emits one `kyc/updated` event per user.
    ///
    /// # Arguments
    /// * `caller` - Admin address (must be authorised)
    /// * `entries` - `(user, approved, expiry)` tuples; max `MAX_KYC_BATCH_SIZE`
    ///
    /// # Errors
    /// - `Unauthorized` — caller is not an admin
    /// - `InvalidBatchSize` — empty batch or larger than `MAX_KYC_BATCH_SIZE`
    /// - `InvalidExpiry` — an approval entry has `expiry <= now`
    pub fn batch_set_kyc_approved(
        env: Env,
        caller: Address,
        entries: Vec<(Address, bool, u64)>,
    ) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        let len = entries.len();
        if len == 0 || len > MAX_KYC_BATCH_SIZE {
            return Err(ContractError::InvalidBatchSize);
        }

        let now = env.ledger().timestamp();

        // Validate every entry before mutating any state.
        for i in 0..len {
            let (_, approved, expiry) = entries.get_unchecked(i);
            if approved && expiry <= now {
                return Err(ContractError::InvalidExpiry);
            }
        }

        // Apply all updates and emit one event per user.
        for i in 0..len {
            let (user, approved, expiry) = entries.get_unchecked(i);
            set_kyc_approved(&env, &user, approved);
            if approved {
                set_kyc_expiry(&env, &user, expiry);
            } else {
                clear_kyc_expiry(&env, &user);
            }
            emit_kyc_updated(&env, user, approved, Some(expiry), caller.clone());
        }

        Ok(())
    }

    /// Check if user KYC is approved
    pub fn is_kyc_approved(env: Env, user: Address) -> bool {
        is_kyc_approved(&env, &user) && !is_kyc_expired(&env, &user)
    }

    /// Adds a token to the whitelist (#1852).
    ///
    /// Before whitelisting, the address is probed with SEP-41 `decimals()` so
    /// that an account address or a non-token contract is rejected up front
    /// rather than failing later during a remittance. The probed decimals are
/// persisted for amount validation.
    ///
    /// # Errors
    /// - `Unauthorized` — caller is not an admin
    /// - `TokenNotSep41` — the address does not implement SEP-41
    pub fn add_whitelisted_token(env: Env, caller: Address, token: Address) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        if is_token_whitelisted(&env, &token) {
            return Ok(());
        }

        // Probe the SEP-41 interface. A non-token address (account or plain
        // contract) has no `decimals` export, so the call traps and we map it
        // to a clear error instead of whitelisting a broken address.
        let token_client = token::Client::new(&env, &token);
        let decimals = match token_client.try_decimals() {
            Ok(Ok(value)) => value,
            _ => return Err(ContractError::TokenNotSep41),
        };

        set_token_decimals(&env, &token, decimals);
        set_token_whitelisted(&env, &token, true);

        emit_token_whitelisted(&env, token, caller.clone());
        Ok(())
    }

    /// Remove a token from the whitelist. Only admins can call this.
    pub fn remove_whitelisted_token(env: Env, caller: Address, token: Address) -> Result<(), ContractError> {
        require_admin(&env, &caller)?;

        if !is_token_whitelisted(&env, &token) {
            return Err(ContractError::TokenNotWhitelisted);
        }

        set_token_whitelisted(&env, &token, false);

        emit_token_removed_from_whitelist(&env, token.clone(), caller.clone());
        log_remove_whitelisted_token(&env, &token);

        Ok(())
    }

    // ═══════════════════════════════════════════════════════════════════════════════
    // Migration Functions
    // ═══════════════════════════════════════════════════════════════════════════

    /// Exports a complete snapshot of all contract state for migration purposes.
    ///
    /// Sets the `MigrationInProgress` flag, which blocks `create_remittance` and
    /// `confirm_payout` until the migration is complete. The returned snapshot
    /// includes a SHA-256 verification hash that must be supplied back to
    /// `import_migration_batch` for integrity verification.
    ///
    /// # Authorization
    /// Admin only — caller must authenticate.
    ///
    /// # Returns
    /// `MigrationSnapshot` containing all instance and persistent state.
    ///
    /// # Errors
    /// - `NotInitialized` — contract not yet initialized
    /// - `Unauthorized` — caller is not an admin
    /// - `MigrationInProgress` — a migration is already active
    pub fn export_migration_snapshot(
        env: Env,
        caller: Address,
    ) -> Result<MigrationSnapshot, ContractError> {
        // Require initialized contract (check admin count instead of legacy admin)
        if storage::get_admin_count(&env) == 0 {
            return Err(ContractError::NotInitialized);
        }

        // Admin auth
        require_admin(&env, &caller)?;

        // Prevent double-export
        if crate::storage::is_migration_in_progress(&env) {
            return Err(ContractError::MigrationInProgress);
        }

        // Lock normal operations
        crate::storage::set_migration_in_progress(&env, true);

        migration::export_state(&env)
    }

    /// Imports a single batch of remittances produced by `export_migration_snapshot`.
    ///
    /// Each batch carries its own `batch_hash` which is verified before any data is
    /// written. Batches must be imported strictly in order (0, 1, 2, …): a batch is
    /// only accepted when its `batch_number` equals the next expected index, so
    /// out-of-order imports and replays are rejected with `InvalidMigrationBatch`.
    /// The `MigrationInProgress` flag is cleared only once every batch in
    /// `0..total_batches` has been imported.
    ///
    /// # Authorization
    /// Admin only — caller must authenticate.
    ///
    /// # Parameters
    /// - `batch` — `MigrationBatch` produced by the off-chain export tooling.
    ///
    /// # Errors
    /// - `NotInitialized` — contract not yet initialized
    /// - `Unauthorized` — caller is not an admin
    /// - `InvalidMigrationHash` — batch hash verification failed
    /// - `InvalidMigrationBatch` — batch_number ≥ total_batches, batch_number is not
    ///   the next expected batch (out of order), or the batch was already imported
    pub fn import_migration_batch(
        env: Env,
        caller: Address,
        batch: MigrationBatch,
    ) -> Result<(), ContractError> {
        // Require initialized contract (check admin count instead of legacy admin)
        if storage::get_admin_count(&env) == 0 {
            return Err(ContractError::NotInitialized);
        }

        // Admin auth
        require_admin(&env, &caller)?;

        // Validate batch metadata
        if batch.batch_number >= batch.total_batches {
            return Err(ContractError::InvalidMigrationBatch);
        }

        // Capture before move
        let batch_number = batch.batch_number;
        let total_batches = batch.total_batches;

        // Enforce ordering: the batch must be exactly the next expected index.
        // This rejects both out-of-order imports and replays of already-imported
        // batches (a replay has batch_number < next expected).
        let next_expected = crate::storage::get_migration_next_batch(&env);
        if batch_number != next_expected {
            return Err(ContractError::InvalidMigrationBatch);
        }

        // Delegate to migration module (performs hash verification + import)
        migration::import_batch(&env, batch)?;

        // Record the imported batch and advance the expected index.
        crate::storage::set_migration_batch_imported(&env, batch_number);
        let imported = next_expected.checked_add(1).ok_or(ContractError::Overflow)?;
        crate::storage::set_migration_next_batch(&env, imported);

        // Clear the lock only once every batch has been imported.
        if imported >= total_batches {
            crate::storage::set_migration_in_progress(&env, false);
        }

        Ok(())
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Multi-Signature Admin Operations  (#253)
    // ═══════════════════════════════════════════════════════════════════════════

    /// Configure the M-of-N threshold and TTL for pending admin operations.
    ///
    /// `threshold` must be ≥ 1.  `ttl_seconds` is the lifetime of a pending operation
    /// before it expires.  Defaults before first call: threshold=1, ttl=86400 s.
    ///
    /// Only callable directly while the current threshold is 1. Once a threshold > 1
    /// has been configured, this returns `MultisigQuorumRequired` — use
    /// `propose_multisig_config` instead so that changing the quorum guard itself
    /// requires quorum.
    ///
    /// Authorization: admin only.
    pub fn set_multisig_config(
        env: Env,
        caller: Address,
        threshold: u32,
        ttl_seconds: u64,
    ) -> Result<(), ContractError> {
        multisig::set_multisig_config(&env, caller, threshold, ttl_seconds)
    }

    /// Propose a change to the multisig threshold/TTL themselves.
    ///
    /// Required once the current threshold is > 1 — goes through the same
    /// propose/approve quorum flow (requiring the *current* threshold's worth of
    /// approvals) as any other high-impact operation, closing the loophole where a
    /// single admin could otherwise weaken the quorum protection unilaterally.
    ///
    /// Authorization: admin only; proposer must `require_auth`.
    pub fn propose_multisig_config(
        env: Env,
        proposer: Address,
        new_threshold: u32,
        new_ttl_seconds: u64,
    ) -> Result<u64, ContractError> {
        multisig::propose_multisig_config(&env, proposer, new_threshold, new_ttl_seconds)
    }

    /// Propose a high-impact admin operation.
    ///
    /// The proposer is automatically counted as the first approval.  If threshold == 1
    /// the operation executes immediately.
    ///
    /// * `operation_type` — which operation to perform
    /// * `fee_bps`        — new fee in bps (only used for `UpdateFee`)
    /// * `withdraw_to`    — recipient address (only used for `WithdrawFees`)
    ///
    /// Returns the `operation_id` of the newly created pending operation.
    ///
    /// Authorization: admin only; proposer must `require_auth`.
    pub fn propose_operation(
        env: Env,
        proposer: Address,
        operation_type: AdminOperationType,
        fee_bps: u32,
        withdraw_to: Option<Address>,
    ) -> Result<u64, ContractError> {
        multisig::propose_operation(&env, proposer, operation_type, fee_bps, withdraw_to)
    }

    /// Approve a pending admin operation.
    ///
    /// When total approvals reach the configured threshold the operation executes
    /// automatically and is removed from storage.
    ///
    /// Authorization: admin only; approver must `require_auth`.
    pub fn approve_operation(
        env: Env,
        approver: Address,
        operation_id: u64,
    ) -> Result<(), ContractError> {
        multisig::approve_operation(&env, approver, operation_id)
    }

    /// Expire a pending operation whose TTL has elapsed.
    ///
    /// Cleans up storage and emits an `msig/expired` event.  Anyone may call this.
    pub fn expire_operation(env: Env, operation_id: u64) -> Result<(), ContractError> {
        multisig::expire_operation(&env, operation_id)
    }

    /// Retrieve a pending operation by ID.
    pub fn get_pending_operation(
        env: Env,
        operation_id: u64,
    ) -> Result<PendingOperation, ContractError> {
        multisig::get_operation(&env, operation_id)
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Contract Upgrade Governance (M-of-N admin + 48h timelock)
    // ═══════════════════════════════════════════════════════════════════════════

    /// Propose replacing the contract's WASM code with a new hash.
    ///
    /// Requires at least `MIN_ADMINS_FOR_UPGRADE` registered admins. The proposer
    /// counts as the first approval. Once a majority of admins approve, a
    /// `TIMELOCK_SECONDS` (48h) delay starts before `execute_upgrade` can run.
    ///
    /// Authorization: admin only; caller must `require_auth`.
    pub fn propose_upgrade(
        env: Env,
        caller: Address,
        wasm_hash: BytesN<32>,
    ) -> Result<BytesN<32>, ContractError> {
        contract_upgrade::propose_upgrade(&env, caller, wasm_hash)
    }

    /// Approve a pending contract upgrade proposal.
    ///
    /// Each admin may approve once. When approvals reach a majority of the
    /// registered admin set, the 48-hour timelock starts.
    ///
    /// Authorization: admin only; caller must `require_auth`.
    pub fn approve_upgrade(
        env: Env,
        caller: Address,
        proposal_id: BytesN<32>,
    ) -> Result<(), ContractError> {
        contract_upgrade::approve_upgrade(&env, caller, proposal_id)
    }

    /// Execute an approved upgrade once its timelock has elapsed.
    ///
    /// Actually replaces the contract's on-chain WASM code via
    /// `env.deployer().update_current_contract_wasm(...)`.
    ///
    /// Authorization: admin only; caller must `require_auth`.
    pub fn execute_upgrade(
        env: Env,
        caller: Address,
        proposal_id: BytesN<32>,
    ) -> Result<(), ContractError> {
        contract_upgrade::execute_upgrade(&env, caller, proposal_id)
    }

    /// Cancel a pending or approved (but not yet executed) upgrade proposal.
    ///
    /// Authorization: admin only; caller must `require_auth`.
    pub fn cancel_upgrade(
        env: Env,
        caller: Address,
        proposal_id: BytesN<32>,
    ) -> Result<(), ContractError> {
        contract_upgrade::cancel_upgrade(&env, caller, proposal_id)
    }

    /// Preview what an upgrade to `new_wasm_hash` would do, without changing
    /// any state. Read-only.
    pub fn simulate_upgrade(
        env: Env,
        new_wasm_hash: BytesN<32>,
    ) -> Result<UpgradeSimulationResult, ContractError> {
        contract_upgrade::simulate_upgrade(&env, new_wasm_hash)
    }

    // ── DAO Governance ────────────────────────────────────────────────────────

    /// One-time migration from single-admin to multi-admin DAO governance.
    ///
    /// Only the legacy admin may call this.  Sets the initial quorum, timelock,
    /// and proposal TTL without requiring a proposal.
    pub fn migrate_to_governance(
        env: Env,
        caller: Address,
        quorum: u32,
        timelock_seconds: u64,
        proposal_ttl_seconds: u64,
    ) -> Result<(), ContractError> {
        caller.require_auth();
        governance::do_migrate(&env, &caller, quorum, timelock_seconds, proposal_ttl_seconds)
    }

    /// Creates a new governance proposal.
    ///
    /// Returns the new proposal's unique ID.
    pub fn propose(
        env: Env,
        proposer: Address,
        action: ProposalAction,
    ) -> Result<u64, ContractError> {
        proposer.require_auth();
        governance::do_propose(&env, &proposer, action)
    }

    /// Casts an approval vote on a pending proposal.
    pub fn vote(env: Env, voter: Address, proposal_id: u64) -> Result<(), ContractError> {
        voter.require_auth();
        governance::do_vote(&env, &voter, proposal_id)
    }

    /// Executes an approved proposal after the timelock has elapsed.
    pub fn execute(
        env: Env,
        executor: Address,
        proposal_id: u64,
    ) -> Result<(), ContractError> {
        executor.require_auth();
        governance::do_execute(&env, &executor, proposal_id)
    }

    /// Transitions an expired proposal to Expired state and removes it from storage.
    ///
    /// Can be called by any address once the proposal TTL has elapsed.
    pub fn expire_proposal(env: Env, proposal_id: u64) -> Result<(), ContractError> {
        governance::do_expire(&env, proposal_id)
    }

    /// Deletes already-executed or already-expired proposals to reclaim storage.
    pub fn cleanup_expired_proposals(
        env: Env,
        caller: Address,
        proposal_ids: Vec<u64>,
    ) -> Result<(), ContractError> {
        caller.require_auth();
        governance::cleanup_expired_proposals(&env, &caller, proposal_ids)
    }

    /// Returns the full proposal record for a given ID.
    pub fn get_proposal(env: Env, proposal_id: u64) -> Result<Proposal, ContractError> {
        storage::get_proposal(&env, proposal_id)
    }

    /// Returns the current governance quorum threshold.
    pub fn get_quorum(env: Env) -> u32 {
        storage::get_governance_quorum(&env)
    }

    /// Returns the current governance timelock in seconds.
    pub fn get_timelock_seconds(env: Env) -> u64 {
        storage::get_governance_timelock(&env)
    }

    /// Returns the list of current admin addresses.
    pub fn get_admin_list(env: Env) -> Vec<Address> {
        storage::get_admin_list(&env)
    }

    /// Returns the governance configuration (quorum, timelock, proposal TTL).
    pub fn get_governance_config(env: Env) -> GovernanceConfig {
        GovernanceConfig {
            quorum: storage::get_governance_quorum(&env),
            timelock_seconds: storage::get_governance_timelock(&env),
            proposal_ttl_seconds: storage::get_proposal_ttl(&env),
        }
    }
}
