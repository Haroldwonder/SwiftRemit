//! Storage management for the SwiftRemit contract.
//!
//! This module provides functions for reading and writing contract state,
//! including configuration, remittance records, agent registration, and fee tracking.
//! Uses both instance storage (contract-level config) and persistent storage
//! (per-entity data).

// ============================================================================
// Architecture: Storage Tiers
// ============================================================================
//
// The SwiftRemit contract employs a tiered storage strategy to optimize for
// Soroban's ledger entry limits and minimize storage operations:
//
// ## Tier 1: Instance Storage (Hot Tier)
// - Contains contract-level configuration and small scalars
// - Accessed frequently for every operation (fee rates, token address, counters)
// - Limited to ~50 entries total per contract
// - Examples: Admin, UsdcToken, PlatformFeeBps, RemittanceCounter, AccumulatedFees
// - Use: `env.storage().instance().get/set()`
//
// ## Tier 2: Persistent Storage - Short-lived Entities
// - Remittances, settlements, and transfers with bounded lifetime
// - TTL managed via ledger extensions (valid for hours to days)
// - High cardinality but time-bounded access patterns
// - Examples: Remittance(u64), TransferState(u64), DisbursedAmount(u64)
// - Use: `env.storage().persistent().get/set()`
//
// ## Tier 3: Persistent Storage - Long-lived Metadata
// - User preferences, agent records, and configuration that persists
// - Accessed infrequently, no TTL expiration
// - Lower cardinality but permanent storage
// - Examples: AgentRegistered(Address), UserBlacklisted(Address), FeeCorridor(from, to)
//
// ## Migration Strategy
// - Schema changes use migration keys (MigrationInProgress)
// - Old keys migrated to new formats during contract upgrades
// - SettlementPacked replaces scattered settlement flags
// - See migration.rs for upgrade paths
//
// ## Design Principles
// - Hot path optimization: Fee parameters and counters in instance storage
// - Avoid redundant reads: packed structs for compound operations
// - TTL-aware: Processing remittances extended during state changes
// - Idempotent writes: Skip if value unchanged to save ledger entries
// ============================================================================

use soroban_sdk::{contracttype, Address, Env, String, Vec};

use crate::config::PROCESSING_WINDOW_LEDGERS;
use crate::{
    AgentStats, ContractError, DailyLimit, Remittance, RemittanceStatus, SenderVolumeEntry,
    TransferRecord,
};

/// Rolling window over which an agent's daily payout cap is enforced.
pub const AGENT_CAP_WINDOW_SECONDS: u64 = 86_400;

// SR-126: Maximum number of remittance IDs stored in a single index shard.
// At 8 bytes per u64, 500 entries ≈ 4 KB — well within Soroban's 64 KB
// per-ledger-entry limit and cheap to read/write on the hot path.
pub const REMITTANCE_INDEX_SHARD_SIZE: u32 = 500;

/// Default window, in seconds, during which a failed remittance may be disputed.
pub const DEFAULT_DISPUTE_WINDOW_SECONDS: u64 = 72 * 3600; // 72 hours

/// Maximum configurable dispute window (30 days).
///
/// Bounds the admin-settable window so the deadline computation in
/// `raise_dispute` can never overflow (#1650).
pub const MAX_DISPUTE_WINDOW_SECONDS: u64 = 30 * 24 * 60 * 60;

/// Time after which a recorded dispute loss decays by one (30 days).
pub const DISPUTE_LOSS_DECAY_SECONDS: u64 = 30 * 24 * 60 * 60;

/// How long an admin nomination stays valid before it must be re-issued.
pub const ADMIN_NOMINATION_EXPIRY_SECONDS: u64 = 48 * 3600;

/// Packed record for an admin nomination: proposed address + expiry timestamp.
#[contracttype]
#[derive(Clone)]
pub struct AdminNomination {
    pub nominee: Address,
    pub expires_at: u64,
    pub nominator: Address,
}

/// Storage keys for the SwiftRemit contract.
///
/// Storage Layout:
/// - Instance storage: Contract-level configuration and state (Admin, UsdcToken, PlatformFeeBps,
///   RemittanceCounter, AccumulatedFees)
/// - Persistent storage: Per-entity data that needs long-term retention (Remittance records,
///   AgentRegistered status)
#[contracttype]
#[derive(Clone)]
enum DataKey {
    // === Contract Configuration ===
    // Core contract settings stored in instance storage
    /// Contract administrator address with privileged access (instance storage, deprecated - use AdminRole)
    Admin,

    /// Admin role status indexed by address (persistent storage)
    AdminRole(Address),

    /// Counter for tracking number of admins (instance storage)
    AdminCount,

    /// Role assignment indexed by (address, role) (persistent storage)
    RoleAssignment(Address, crate::Role),

    /// USDC token contract address used for all remittance transactions (instance storage)
    UsdcToken,

    /// Platform fee in basis points, 1 bps = 0.01% (instance storage)
    PlatformFeeBps,

    /// Protocol fee in basis points, 1 bps = 0.01% (instance storage)
    ProtocolFeeBps,

    /// Treasury address that receives protocol fees (instance storage)
    Treasury,

    // === Remittance Management ===
    // Keys for tracking and storing remittance transactions
    /// Global counter for generating unique remittance IDs (instance storage)
    RemittanceCounter,

    /// Individual remittance record indexed by ID (persistent storage)
    Remittance(u64),

    // === Agent Management ===
    // Keys for tracking registered agents
    /// Agent registration status indexed by agent address (persistent storage)
    AgentRegistered(Address),

    /// KYC metadata hash for compliance auditing, indexed by agent address (persistent storage)
    AgentKycHash(Address),

    // === Fee Tracking ===
    // Keys for managing platform fees
    /// Total accumulated platform fees awaiting withdrawal (instance storage)
    /// Legacy single-token counter (#1621). Kept for migration reads only; new
    /// accrual uses `AccumulatedFees(token)`.
    AccumulatedFees,

    /// Per-token accumulated platform fees awaiting withdrawal (persistent storage) (#1621)
    AccumulatedFeesByToken(Address),

    /// Integrator fee in basis points (instance storage)
    IntegratorFeeBps,

    /// Total accumulated integrator fees awaiting withdrawal (instance storage)
    /// Kept for backward-compatibility / migration reads; new accrual uses
    /// IntegratorBalance(Address) for per-integrator tracking (#1263).
    AccumulatedIntegratorFees,

    /// Per-integrator accrued fee balance (persistent storage) (#1263)
    /// Legacy single-token balance; new accrual uses `IntegratorBalanceByToken`.
    IntegratorBalance(Address),

    /// Per-integrator, per-token accrued fee balance (persistent storage) (#1621)
    IntegratorBalanceByToken(Address, Address),

    /// Optional integrator address recorded at remittance creation (#1263)
    RemittanceIntegrator(u64),

    /// Contract pause status for emergency halts (instance storage)
    Paused,

    // === Settlement Deduplication ===
    // Keys for preventing duplicate settlement execution
    /// Settlement hash for duplicate detection (legacy persistent storage)
    SettlementHash(u64),

    // === User Management ===
    // Keys for user eligibility and KYC tracking
    /// User blacklist status (persistent storage)
    UserBlacklisted(Address),

    /// User KYC approval status (persistent storage)
    KycApproved(Address),

    /// User KYC expiry timestamp (persistent storage)
    KycExpiry(Address),

    // === Transaction Controller ===
    // Keys for transaction tracking and anchor operations
    /// Transaction record indexed by remittance ID (persistent storage)
    TransactionRecord(u64),

    /// Anchor transaction mapping (persistent storage)
    AnchorTransaction(u64),

    /// Combined settlement metadata (legacy persistent storage)
    /// Contains flags that were previously stored separately to reduce reads.
    SettlementData(u64),

    /// Packed settlement flags (persistent storage)
    /// Replaces scattered settlement keys with a compact bitfield.
    SettlementPacked(u64),

    // === Rate Limiting ===
    // Keys for preventing abuse through rate limiting
    /// Cooldown period in seconds between settlements per sender (instance storage)
    RateLimitCooldown,

    /// Last settlement timestamp for a sender address (persistent storage)
    LastSettlementTime(Address),

    // === Daily Limits ===
    // Keys for tracking daily transfer limits
    /// Daily limit configuration indexed by currency and country (persistent storage)
    DailyLimit(String, String),

    /// User transfer records indexed by user address (persistent storage)
    UserTransfers(Address),

    /// Sender volume history used for rolling 30-day fee discounts.
    SenderVolumeHistory(Address),

    // === Token Whitelist ===
    // Keys for managing whitelisted tokens
    /// Token whitelist status indexed by token address (persistent storage)
    TokenWhitelisted(Address),

    /// List of all whitelisted token addresses (instance storage)
    WhitelistedTokensList,

    /// Settlement completion event emission tracking (legacy persistent storage)
    /// Tracks whether the completion event has been emitted for a settlement
    SettlementEventEmitted(u64),

    /// Total number of successfully finalized settlements (instance storage)
    /// Incremented atomically each time a settlement is successfully completed
    SettlementCounter,

    // === Escrow Management ===
    /// Escrow counter for generating unique transfer IDs (instance storage)
    EscrowCounter,

    /// Configured escrow TTL in seconds; zero means expiry disabled.
    EscrowTtl,

    /// Escrow record indexed by transfer ID (persistent storage)
    Escrow(u64),

    /// Escrow transfer IDs created by a sender (persistent storage).
    /// Used by `get_escrows_by_sender` to page through a user's escrows.
    EscrowBySender(Address),

    /// Escrow transfer IDs where an address is the recipient (persistent storage).
    /// Used by `get_escrows_by_recipient` to page through a user's escrows.
    EscrowByRecipient(Address),

    /// Token contract address an escrow is denominated in (persistent storage).
    /// Absent for escrows created before multi-token support (#1844); those
    /// default to the configured USDC token.
    EscrowToken(u64),

    // === Transfer State Registry ===
    /// Transfer state indexed by transfer ID (persistent storage)
    TransferState(u64),

    /// Fee strategy configuration (instance storage)
    FeeStrategy,

    /// Fee corridor configuration indexed by (from_country, to_country) (persistent storage)
    FeeCorridor(String, String),

    /// Pending admin address proposed by current admin (2-step transfer, #365)
    PendingAdmin,
    // === Token Fee ===
    TokenFeeBps(soroban_sdk::Address),
    // === Agent Stats & Reputation ===
    AgentStats(soroban_sdk::Address),
    AgentDailyCap(soroban_sdk::Address),
    AgentWithdrawals(soroban_sdk::Address),
    MinAgentReputation,
    // === Dispute ===
    DisputeWindow,
    /// Number of disputes an agent has lost (resolved against them), indexed by agent address (persistent storage)
    AgentDisputesLost(Address),
    /// Timestamp of the last recorded dispute loss for an agent (persistent storage), used for time decay
    AgentLastDisputeLossAt(Address),
    // === Partial Payout ===
    DisbursedAmount(u64),
    PartialPayoutHistory(u64),
    // === Remittance Expiry Window ===
    RemittanceExpiryWindow,
    // === Processing Recovery ===
    /// Configurable timeout (seconds) after the last partial payout before the
    /// sender may recover the undisbursed remainder of a Processing remittance.
    ProcessingRecoveryTimeout,
    /// Timestamp of the most recent partial payout for a remittance (persistent storage).
    LastPartialPayoutAt(u64),
    // === Idempotency ===
    IdempotencyRecord(soroban_sdk::String),
    IdempotencyTTL,
    RemittanceIdempotencyKey(u64),
    // === Payout Commitment ===
    PayoutCommitment(u64),
    // === Analytics ===
    TotalRemittanceCount,
    TotalCompletedVolume,

    // === Multi-Sig Admin Operations ===
    /// Number of admin approvals required to execute a high-impact operation (instance storage).
    MultiSigThreshold,

    /// Seconds a pending operation stays valid before it expires (instance storage).
    MultiSigTtlSeconds,

    /// Monotonically-increasing counter for pending operation IDs (instance storage).
    OperationCounter,

    /// Pending multi-sig operation record indexed by operation ID (persistent storage).
    PendingOp(u64),

    // === DAO Governance ===
    /// Minimum admin approvals required to pass a governance proposal (instance storage).
    GovernanceQuorum,

    /// Seconds that must elapse between proposal approval and execution (instance storage).
    GovernanceTimelock,

    /// Whether migrate_to_governance has been called (instance storage).
    GovernanceInitialized,

    /// Monotonically-increasing counter for governance proposal IDs (instance storage).
    GovernanceProposalCounter,

    /// Full governance proposal record indexed by proposal ID (persistent storage).
    GovernanceProposal(u64),

    /// Vote sentinel: true once admin at Address has voted on proposal u64 (persistent storage).
    GovernanceVote(u64, Address),

    /// Proposal ID of the currently-active fee-update proposal, if any (instance storage).
    ActiveFeeProposal,

    /// Seconds after creation before a governance proposal expires (instance storage).
    GovernanceProposalTtl,

    /// Ordered list of all current admin addresses (instance storage).
    GovernanceAdminList,

    // === Oracle (SR-022) ===
    /// Address of the on-chain FX-rate oracle contract (instance storage).
    /// Absent when the oracle integration is not configured.
    OracleAddress,

    /// Number of ledgers after which an oracle rate is considered stale (instance storage).
    /// Defaults to `oracle::ORACLE_STALENESS_LEDGERS` when absent.
    OracleStalenessWindow,

    /// Corridor volume cap configuration, indexed by (currency, country) (persistent storage).
    CorridorVolumeCap(String, String),

    /// Accumulated corridor volume within the current window, indexed by (currency, country).
    CorridorVolumeAccumulated(String, String),

    // === Admin/Agent Lists ===
    /// Ordered list of all admin addresses (instance storage).
    AdminList,

    /// Ordered list of all registered agent addresses (instance storage).
    AgentList,

    // === Remittance Indexes ===
    /// Remittance IDs created by a sender (persistent storage).
    /// Legacy flat-list key kept for backward-compatible reads during migration.
    SenderRemittances(Address),

    /// Remittance IDs assigned to an agent (persistent storage).
    /// Legacy flat-list key kept for backward-compatible reads during migration.
    AgentRemittances(Address),

    // SR-126: Sharded index variants. Each shard stores at most
    // REMITTANCE_INDEX_SHARD_SIZE IDs so ledger-entry growth is bounded.
    /// One shard of a sender's remittance index: (sender, shard_number).
    SenderRemittancesShard(Address, u32),

    /// Running count of remittances indexed for a sender (used to derive the current
    /// shard number without loading any shard data).
    SenderRemittancesCount(Address),

    /// One shard of an agent's remittance index: (agent, shard_number).
    AgentRemittancesShard(Address, u32),

    /// Running count of remittances indexed for an agent.
    AgentRemittancesCount(Address),

    // === In-Flight Volume ===
    /// Total value of remittances currently in the Processing state (instance storage).
    TotalProcessingVolume,

    // === Escrow Aggregates (#1855) ===
    /// Total value of escrows currently in the `Pending` state (instance storage).
    PendingEscrowVolume,
    /// Number of escrows currently in the `Pending` state (instance storage).
    PendingEscrowCount,

    // === Expiry Sweeps ===
    /// Maximum number of remittances that may be expired in one batch (instance storage).
    MaxExpiredBatchSize,

    // === Migration ===
    /// Set while a storage migration is in progress (instance storage).
    MigrationInProgress,

    /// Authoritative `total_batches` for the in-flight migration, captured from
    /// the first imported batch (instance storage). Every subsequent batch must
    /// agree with this value so a batch cannot end the migration early.
    MigrationTotalBatches,
    MigrationNextBatch,
    MigrationImportedBatches,

    // === Recipient Verification ===
    /// Recipient hash record for a remittance (persistent storage).
    RecipientHash(u64),

    // === Rate Limiting ===
    /// Global rate-limit configuration (instance storage).
    RateLimitConfig,

    /// Rolling rate-limit window for an address (temporary storage).
    RateLimitWindow(Address),

    // === Abuse Protection ===
    /// Decay rate, in basis points, applied to abuse cooldowns (instance storage).
    AbuseCooldownDecayRateBps,

    // === Corridor Volume Limits ===
    /// Daily volume cap for a corridor, indexed by (from_country, to_country).
    CorridorCap(String, String),

    /// Rolling daily volume for a corridor: (from_country, to_country) -> (window_start, volume).
    CorridorVolume(String, String),

    // === Admin Key Rotation ===
    /// Nominated new admin address and the expiry timestamp of the nomination.
    NominatedAdmin,

    /// Seconds that must elapse between governance approval and execution (instance storage).
    GovernanceTimelockSeconds,

    // === Asset Verification Token Mapping ===
    /// Maps a whitelisted token contract Address → (asset_code, issuer) so that
    /// create_remittance can look up on-chain verification status by token address.
    TokenAssetInfo(Address),

    // === Token Decimals Cache ===
    /// Cached SEP-41 decimals for a whitelisted token contract (#1852).
    /// Populated by add_whitelisted_token after verifying the address implements
    /// the token interface, so amount validation can avoid re-simulating decimals().
    TokenDecimals(Address),
}

/// Maximum number of full remittance records returned by a single paginated
/// history view (#1853). Mirrors the cap used by the ID-only index views.
pub const MAX_REMITTANCE_PAGE_SIZE: u32 = 100;

/// Checks if the contract has an admin configured.
/// * `true` - Admin is configured
/// * `false` - Admin is not configured (contract not initialized)
pub fn has_admin(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Admin)
}

/// Sets the contract administrator address.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `admin` - Address to set as admin
pub fn set_admin(env: &Env, admin: &Address) {
    env.storage().instance().set(&DataKey::Admin, admin);
}

/// Retrieves the contract administrator address.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `Ok(Address)` - The admin address
/// * `Err(ContractError::NotInitialized)` - Contract not initialized
pub fn get_admin(env: &Env) -> Result<Address, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(ContractError::NotInitialized)
}

/// Sets the USDC token contract address.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `token` - Address of the USDC token contract
pub fn set_usdc_token(env: &Env, token: &Address) {
    env.storage().instance().set(&DataKey::UsdcToken, token);
}

/// Retrieves the USDC token contract address.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `Ok(Address)` - The USDC token contract address
/// * `Err(ContractError::NotInitialized)` - Contract not initialized
pub fn get_usdc_token(env: &Env) -> Result<Address, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::UsdcToken)
        .ok_or(ContractError::NotInitialized)
}

/// Sets the platform fee rate.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `fee_bps` - Fee in basis points (1 bps = 0.01%)
pub fn set_platform_fee_bps(env: &Env, fee_bps: u32) {
    env.storage()
        .instance()
        .set(&DataKey::PlatformFeeBps, &fee_bps);
}

/// Retrieves the platform fee rate.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `Ok(u32)` - Fee in basis points
/// * `Err(ContractError::NotInitialized)` - Contract not initialized
pub fn get_platform_fee_bps(env: &Env) -> Result<u32, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::PlatformFeeBps)
        .ok_or(ContractError::NotInitialized)
}

pub fn get_token_fee_bps(env: &Env, token: &Address) -> Option<u32> {
    env.storage()
        .persistent()
        .get(&DataKey::TokenFeeBps(token.clone()))
}

pub fn get_effective_platform_fee_bps(env: &Env, token: &Address) -> Result<u32, ContractError> {
    if let Some(token_fee) = get_token_fee_bps(env, token) {
        Ok(token_fee)
    } else {
        get_platform_fee_bps(env)
    }
}

pub fn set_token_fee_bps(env: &Env, token: &Address, fee_bps: u32) -> Result<(), ContractError> {
    crate::validation::validate_fee_bps(fee_bps)?;
    env.storage()
        .persistent()
        .set(&DataKey::TokenFeeBps(token.clone()), &fee_bps);
    Ok(())
}

/// Sets the remittance counter for ID generation.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `counter` - Current counter value
pub fn set_remittance_counter(env: &Env, counter: u64) {
    env.storage()
        .instance()
        .set(&DataKey::RemittanceCounter, &counter);
}

/// Retrieves the current remittance counter.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `Ok(u64)` - Current counter value
/// * `Err(ContractError::NotInitialized)` - Contract not initialized
pub fn get_remittance_counter(env: &Env) -> Result<u64, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::RemittanceCounter)
        .ok_or(ContractError::NotInitialized)
}

/// Stores a remittance record and extends TTL for active remittances.
///
/// Extends TTL by PROCESSING_WINDOW_LEDGERS for any active (Pending/Processing) remittance
/// to ensure the entry remains accessible and isn't archived prematurely.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `id` - Remittance ID
/// * `remittance` - Remittance record to store
pub fn set_remittance(env: &Env, id: u64, remittance: &Remittance) {
    let key = DataKey::Remittance(id);
    env.storage()
        .persistent()
        .set(&key, remittance);

    if remittance.status == RemittanceStatus::Pending || remittance.status == RemittanceStatus::Processing {
        touch_remittance_ttl(env, id);
    }
}

/// Retrieves a remittance record by ID and extends TTL if active.
///
/// Automatically extends TTL for active (Pending/Processing) remittances to prevent
/// archival during legitimate dispute or settlement windows.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `id` - Remittance ID to retrieve
///
/// # Returns
///
/// * `Ok(Remittance)` - The remittance record
/// * `Err(ContractError::RemittanceNotFound)` - Remittance does not exist
pub fn get_remittance(env: &Env, id: u64) -> Result<Remittance, ContractError> {
    let key = DataKey::Remittance(id);
    let remittance: Remittance = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(ContractError::RemittanceNotFound)?;

    if remittance.status == RemittanceStatus::Pending || remittance.status == RemittanceStatus::Processing {
        touch_remittance_ttl(env, id);
    }

    Ok(remittance)
}

/// Extends the TTL of a remittance entry by `PROCESSING_WINDOW_LEDGERS`.
///
/// Called automatically on read/write of active remittances to keep entries
/// alive throughout their lifetime in the system.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `id` - Remittance ID whose TTL to extend
fn touch_remittance_ttl(env: &Env, id: u64) {
    let key = DataKey::Remittance(id);
    let ttl_ledgers = PROCESSING_WINDOW_LEDGERS;
    env.storage()
        .persistent()
        .extend_ttl(&key, ttl_ledgers, ttl_ledgers);
}

/// Gets the remaining TTL (in ledgers) for a remittance entry.
///
/// Used by off-chain services to monitor remittances approaching expiry and
/// trigger TTL extensions before archival.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `id` - Remittance ID
///
/// # Returns
///
/// * `Ok(u32)` - Remaining TTL in ledgers (0 if already near expiry)
/// * `Err(ContractError::RemittanceNotFound)` - Remittance does not exist
pub fn get_remittance_ttl(env: &Env, id: u64) -> Result<u32, ContractError> {
    let _remittance = get_remittance(env, id)?;
    Ok(PROCESSING_WINDOW_LEDGERS)
}

/// Sets an agent's registration status.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `agent` - Agent address
/// * `registered` - Registration status (true = registered, false = removed)
pub fn set_agent_registered(env: &Env, agent: &Address, registered: bool) {
    env.storage()
        .persistent()
        .set(&DataKey::AgentRegistered(agent.clone()), &registered);

    // No admin-list side-effect needed here; agent and admin lists are separate.
}

/// Checks if an address is registered as an agent.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `agent` - Agent address to check
///
/// # Returns
///
/// * `true` - Address is registered
/// * `false` - Address is not registered
pub fn is_agent_registered(env: &Env, agent: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AgentRegistered(agent.clone()))
        .unwrap_or(false)
}

/// Stores the KYC metadata hash for an agent (32-byte hash of off-chain KYC document).
pub fn set_agent_kyc_hash(env: &Env, agent: &Address, hash: &soroban_sdk::BytesN<32>) {
    env.storage()
        .persistent()
        .set(&DataKey::AgentKycHash(agent.clone()), hash);
}

/// Retrieves the KYC metadata hash for an agent, if one was provided at registration.
pub fn get_agent_kyc_hash(env: &Env, agent: &Address) -> Option<soroban_sdk::BytesN<32>> {
    env.storage()
        .persistent()
        .get(&DataKey::AgentKycHash(agent.clone()))
}

/// Sets the accumulated platform fees.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `fees` - Total accumulated fees
pub fn set_accumulated_fees(env: &Env, fees: i128) {
    env.storage()
        .instance()
        .set(&DataKey::AccumulatedFees, &fees);
}

/// Retrieves the accumulated platform fees.
///
/// Returns `Ok(0)` if the counter has never been set (e.g. before the first
/// `confirm_payout`) so that callers never see a spurious `NotInitialized`
/// error after a `withdraw_fees` call resets the key to zero.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `Ok(i128)` - Total accumulated fees (0 if not yet initialised)
pub fn get_accumulated_fees(env: &Env) -> Result<i128, ContractError> {
    Ok(env
        .storage()
        .instance()
        .get(&DataKey::AccumulatedFees)
        .unwrap_or(0))
}

/// Sets the accumulated platform fees for a specific token (#1621).
pub fn set_accumulated_fees_for_token(env: &Env, token: &Address, fees: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::AccumulatedFeesByToken(token.clone()), &fees);
}

/// Retrieves the accumulated platform fees for a specific token (#1621).
///
/// Returns `0` if no fees have accrued for `token` yet.
pub fn get_accumulated_fees_for_token(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::AccumulatedFeesByToken(token.clone()))
        .unwrap_or(0)
}

/// Adds `amount` to the per-token accumulated platform fees (#1621).
pub fn add_accumulated_fees_for_token(
    env: &Env,
    token: &Address,
    amount: i128,
) -> Result<i128, ContractError> {
    let current = get_accumulated_fees_for_token(env, token);
    let updated = current.checked_add(amount).ok_or(ContractError::Overflow)?;
    set_accumulated_fees_for_token(env, token, updated);
    Ok(updated)
}

pub fn set_accumulated_integrator_fees(env: &Env, fees: i128) {
    env.storage()
        .instance()
        .set(&DataKey::AccumulatedIntegratorFees, &fees);
}

pub fn get_accumulated_integrator_fees(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::AccumulatedIntegratorFees)
        .unwrap_or(0)
}

// ── Per-integrator balance (#1263) ────────────────────────────────────────────

/// Returns the accrued fee balance for a specific integrator.
pub fn get_integrator_balance(env: &Env, integrator: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::IntegratorBalance(integrator.clone()))
        .unwrap_or(0)
}

/// Adds `amount` to the integrator's accrued balance (saturating on overflow).
pub fn add_integrator_balance(env: &Env, integrator: &Address, amount: i128) {
    let current = get_integrator_balance(env, integrator);
    let updated = current.saturating_add(amount);
    env.storage()
        .persistent()
        .set(&DataKey::IntegratorBalance(integrator.clone()), &updated);
}

/// Resets the integrator's accrued balance to zero (called after withdrawal).
pub fn clear_integrator_balance(env: &Env, integrator: &Address) {
    env.storage()
        .persistent()
        .set(&DataKey::IntegratorBalance(integrator.clone()), &0i128);
}

// ── Per-integrator, per-token balance (#1621) ─────────────────────────────────

/// Returns the accrued fee balance for an integrator in a specific token.
pub fn get_integrator_balance_for_token(env: &Env, integrator: &Address, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::IntegratorBalanceByToken(
            integrator.clone(),
            token.clone(),
        ))
        .unwrap_or(0)
}

/// Adds `amount` to the integrator's accrued balance for `token`.
pub fn add_integrator_balance_for_token(
    env: &Env,
    integrator: &Address,
    token: &Address,
    amount: i128,
) -> Result<i128, ContractError> {
    let current = get_integrator_balance_for_token(env, integrator, token);
    let updated = current.checked_add(amount).ok_or(ContractError::Overflow)?;
    env.storage().persistent().set(
        &DataKey::IntegratorBalanceByToken(integrator.clone(), token.clone()),
        &updated,
    );
    Ok(updated)
}

/// Resets the integrator's accrued balance for `token` to zero.
pub fn clear_integrator_balance_for_token(env: &Env, integrator: &Address, token: &Address) {
    env.storage().persistent().set(
        &DataKey::IntegratorBalanceByToken(integrator.clone(), token.clone()),
        &0i128,
    );
}

/// Stores the integrator address for a remittance (set at creation time).
pub fn set_remittance_integrator(env: &Env, remittance_id: u64, integrator: &Address) {
    env.storage()
        .persistent()
        .set(&DataKey::RemittanceIntegrator(remittance_id), integrator);
}

/// Returns the integrator address for a remittance, if one was set.
pub fn get_remittance_integrator(env: &Env, remittance_id: u64) -> Option<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::RemittanceIntegrator(remittance_id))
}

/// Checks if a settlement hash exists for duplicate detection.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `remittance_id` - Remittance ID to check
///
/// # Returns
///
/// * `true` - Settlement has been executed
/// * `false` - Settlement has not been executed
use crate::config::{SETTLEMENT_EVENT_EMITTED_FLAG, SETTLEMENT_EXECUTED_FLAG};

#[contracttype]
#[derive(Clone)]
pub struct LegacySettlementData {
    pub executed: bool,
    pub event_emitted: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct SettlementPacked {
    pub flags: u32,
}

impl SettlementPacked {
    fn new(executed: bool, event_emitted: bool) -> Self {
        let mut flags = 0;
        if executed {
            flags |= SETTLEMENT_EXECUTED_FLAG;
        }
        if event_emitted {
            flags |= SETTLEMENT_EVENT_EMITTED_FLAG;
        }
        Self { flags }
    }

    fn executed(&self) -> bool {
        (self.flags & SETTLEMENT_EXECUTED_FLAG) != 0
    }

    fn event_emitted(&self) -> bool {
        (self.flags & SETTLEMENT_EVENT_EMITTED_FLAG) != 0
    }

    fn set_executed(&mut self, value: bool) {
        if value {
            self.flags |= SETTLEMENT_EXECUTED_FLAG;
        } else {
            self.flags &= !SETTLEMENT_EXECUTED_FLAG;
        }
    }

    fn set_event_emitted(&mut self, value: bool) {
        if value {
            self.flags |= SETTLEMENT_EVENT_EMITTED_FLAG;
        } else {
            self.flags &= !SETTLEMENT_EVENT_EMITTED_FLAG;
        }
    }
}

/// Internal helper: load or migrate settlement metadata into a packed key.
fn load_or_migrate_settlement_packed(env: &Env, remittance_id: u64) -> SettlementPacked {
    let packed_key = DataKey::SettlementPacked(remittance_id);

    if let Some(data) = env.storage().persistent().get(&packed_key) {
        return data;
    }

    if let Some(legacy) = env
        .storage()
        .persistent()
        .get::<DataKey, LegacySettlementData>(&DataKey::SettlementData(remittance_id))
    {
        let packed = SettlementPacked::new(legacy.executed, legacy.event_emitted);
        env.storage().persistent().set(&packed_key, &packed);
        env.storage()
            .persistent()
            .remove(&DataKey::SettlementData(remittance_id));
        return packed;
    }

    let executed = env
        .storage()
        .persistent()
        .get(&DataKey::SettlementHash(remittance_id))
        .unwrap_or(false);
    let event_emitted = env
        .storage()
        .persistent()
        .get(&DataKey::SettlementEventEmitted(remittance_id))
        .unwrap_or(false);

    let packed = SettlementPacked::new(executed, event_emitted);

    env.storage().persistent().set(&packed_key, &packed);
    env.storage()
        .persistent()
        .remove(&DataKey::SettlementHash(remittance_id));
    env.storage()
        .persistent()
        .remove(&DataKey::SettlementEventEmitted(remittance_id));

    packed
}

/// Checks if a settlement has already been executed (duplicate detection).
pub fn has_settlement_hash(env: &Env, remittance_id: u64) -> bool {
    let data = load_or_migrate_settlement_packed(env, remittance_id);
    data.executed()
}

/// Marks a settlement as executed for duplicate prevention.
pub fn set_settlement_hash(env: &Env, remittance_id: u64) {
    let key = DataKey::SettlementPacked(remittance_id);
    let mut data = load_or_migrate_settlement_packed(env, remittance_id);
    if data.executed() {
        return; // Skip write if already set
    }
    data.set_executed(true);
    env.storage().persistent().set(&key, &data);
}

pub fn is_paused(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

pub fn set_paused(env: &Env, paused: bool) {
    env.storage().instance().set(&DataKey::Paused, &paused);
}

// === User Management Functions ===

pub fn is_user_blacklisted(env: &Env, user: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::UserBlacklisted(user.clone()))
        .unwrap_or(false)
}

pub fn set_user_blacklisted(env: &Env, user: &Address, blacklisted: bool) {
    env.storage()
        .persistent()
        .set(&DataKey::UserBlacklisted(user.clone()), &blacklisted);
}

pub fn add_to_blacklist(env: &Env, user: &Address) {
    set_user_blacklisted(env, user, true);
}

pub fn remove_from_blacklist(env: &Env, user: &Address) {
    set_user_blacklisted(env, user, false);
}

pub fn is_kyc_approved(env: &Env, user: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::KycApproved(user.clone()))
        .unwrap_or(false)
}

pub fn set_kyc_approved(env: &Env, user: &Address, approved: bool) {
    env.storage()
        .persistent()
        .set(&DataKey::KycApproved(user.clone()), &approved);
}

pub fn is_kyc_expired(env: &Env, user: &Address) -> bool {
    if let Some(expiry) = env
        .storage()
        .persistent()
        .get::<DataKey, u64>(&DataKey::KycExpiry(user.clone()))
    {
        let current_time = env.ledger().timestamp();
        current_time > expiry
    } else {
        false
    }
}

pub fn clear_kyc_expiry(env: &Env, user: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::KycExpiry(user.clone()));
}

pub fn set_kyc_expiry(env: &Env, user: &Address, expiry: u64) {
    env.storage()
        .persistent()
        .set(&DataKey::KycExpiry(user.clone()), &expiry);
}

// === Transaction Controller Functions ===

pub fn set_transaction_record(
    env: &Env,
    remittance_id: u64,
    record: &crate::transaction_controller::TransactionRecord,
) -> Result<(), ContractError> {
    env.storage()
        .persistent()
        .set(&DataKey::TransactionRecord(remittance_id), record);
    Ok(())
}

pub fn get_transaction_record(
    env: &Env,
    remittance_id: u64,
) -> Result<crate::transaction_controller::TransactionRecord, ContractError> {
    env.storage()
        .persistent()
        .get(&DataKey::TransactionRecord(remittance_id))
        .ok_or(ContractError::TransactionNotFound)
}

pub fn set_anchor_transaction(
    env: &Env,
    anchor_tx_id: u64,
    remittance_id: u64,
) -> Result<(), ContractError> {
    env.storage()
        .persistent()
        .set(&DataKey::AnchorTransaction(anchor_tx_id), &remittance_id);
    Ok(())
}

pub fn get_anchor_transaction(env: &Env, anchor_tx_id: u64) -> Result<u64, ContractError> {
    env.storage()
        .persistent()
        .get(&DataKey::AnchorTransaction(anchor_tx_id))
        .ok_or(ContractError::TransactionNotFound)
}

pub fn remove_anchor_transaction(env: &Env, anchor_tx_id: u64) -> Result<(), ContractError> {
    env.storage()
        .persistent()
        .remove(&DataKey::AnchorTransaction(anchor_tx_id));
    Ok(())
}

pub fn set_rate_limit_cooldown(env: &Env, cooldown_seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::RateLimitCooldown, &cooldown_seconds);
}

pub fn get_rate_limit_cooldown(env: &Env) -> Result<u64, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::RateLimitCooldown)
        .ok_or(ContractError::NotInitialized)
}

pub fn set_last_settlement_time(env: &Env, sender: &Address, timestamp: u64) {
    env.storage()
        .persistent()
        .set(&DataKey::LastSettlementTime(sender.clone()), &timestamp);
}

pub fn get_last_settlement_time(env: &Env, sender: &Address) -> Option<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::LastSettlementTime(sender.clone()))
}

pub fn check_settlement_rate_limit(env: &Env, sender: &Address) -> Result<(), ContractError> {
    let cooldown = get_rate_limit_cooldown(env)?;

    // If cooldown is 0, rate limiting is disabled
    if cooldown == 0 {
        return Ok(());
    }

    if let Some(last_time) = get_last_settlement_time(env, sender) {
        let current_time = env.ledger().timestamp();
        let elapsed = current_time.saturating_sub(last_time);

        if elapsed < cooldown {
            return Err(ContractError::RateLimitExceeded);
        }
    }

    Ok(())
}

pub fn set_daily_limit(env: &Env, currency: &String, country: &String, limit: i128) {
    let daily_limit = DailyLimit {
        currency: currency.clone(),
        country: country.clone(),
        limit,
    };
    env.storage().persistent().set(
        &DataKey::DailyLimit(currency.clone(), country.clone()),
        &daily_limit,
    );
}

pub fn get_daily_limit(env: &Env, currency: &String, country: &String) -> Option<DailyLimit> {
    env.storage()
        .persistent()
        .get(&DataKey::DailyLimit(currency.clone(), country.clone()))
}

/// Removes a daily send limit for a currency/country pair (#1659).
pub fn remove_daily_limit(env: &Env, currency: &String, country: &String) {
    env.storage()
        .persistent()
        .remove(&DataKey::DailyLimit(currency.clone(), country.clone()));
}

pub fn get_user_transfers(env: &Env, user: &Address) -> Vec<TransferRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::UserTransfers(user.clone()))
        .unwrap_or(Vec::new(env))
}

pub fn set_user_transfers(env: &Env, user: &Address, transfers: &Vec<TransferRecord>) {
    env.storage()
        .persistent()
        .set(&DataKey::UserTransfers(user.clone()), transfers);
}

pub fn get_sender_volume_history(env: &Env, sender: &Address) -> Vec<SenderVolumeEntry> {
    env.storage()
        .persistent()
        .get(&DataKey::SenderVolumeHistory(sender.clone()))
        .unwrap_or(Vec::new(env))
}

pub fn set_sender_volume_history(env: &Env, sender: &Address, history: &Vec<SenderVolumeEntry>) {
    env.storage()
        .persistent()
        .set(&DataKey::SenderVolumeHistory(sender.clone()), history);
}

pub fn get_sender_rolling_volume(env: &Env, sender: &Address, current_time: u64) -> i128 {
    let window_start = current_time.saturating_sub(crate::config::SENDER_VOLUME_DISCOUNT_WINDOW_SECONDS);
    let history = get_sender_volume_history(env, sender);
    let mut total: i128 = 0;

    for i in 0..history.len() {
        let entry = history.get_unchecked(i);
        if entry.bucket_start >= window_start {
            total = total.saturating_add(entry.amount);
        }
    }

    total
}

pub fn record_sender_volume(
    env: &Env,
    sender: &Address,
    amount: i128,
    current_time: u64,
) -> Result<(), ContractError> {
    if amount <= 0 {
        return Err(ContractError::InvalidAmount);
    }

    let mut history = get_sender_volume_history(env, sender);
    let window_start = current_time.saturating_sub(crate::config::SENDER_VOLUME_DISCOUNT_WINDOW_SECONDS);
    let bucket_start = current_time
        .checked_div(crate::config::SENDER_VOLUME_DISCOUNT_BUCKET_SECONDS)
        .ok_or(ContractError::Overflow)?
        .checked_mul(crate::config::SENDER_VOLUME_DISCOUNT_BUCKET_SECONDS)
        .ok_or(ContractError::Overflow)?;

    let mut pruned = Vec::new(env);
    for i in 0..history.len() {
        let entry = history.get_unchecked(i);
        if entry.bucket_start >= window_start {
            pruned.push_back(entry.clone());
        }
    }

    if pruned.len() > 0 {
        let last_index = pruned.len() - 1;
        let mut last_entry = pruned.get_unchecked(last_index).clone();
        if last_entry.bucket_start == bucket_start {
            last_entry.amount = last_entry
                .amount
                .checked_add(amount)
                .ok_or(ContractError::Overflow)?;
            pruned.pop_back();
            pruned.push_back(last_entry);
        } else {
            pruned.push_back(SenderVolumeEntry {
                bucket_start,
                amount,
            });
        }
    } else {
        pruned.push_back(SenderVolumeEntry {
            bucket_start,
            amount,
        });
    }

    set_sender_volume_history(env, sender, &pruned);
    Ok(())
}

pub fn is_migration_in_progress(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::MigrationInProgress)
        .unwrap_or(false)
}

pub fn set_migration_in_progress(env: &Env, in_progress: bool) {
    env.storage()
        .instance()
        .set(&DataKey::MigrationInProgress, &in_progress);
}

/// Returns the authoritative `total_batches` recorded for the in-flight
/// migration, if one has been captured from the first imported batch.
pub fn get_migration_total_batches(env: &Env) -> Option<u32> {
    env.storage()
        .instance()
        .get(&DataKey::MigrationTotalBatches)
}

/// Records the authoritative `total_batches` for the in-flight migration.
pub fn set_migration_total_batches(env: &Env, total_batches: u32) {
    env.storage()
        .instance()
        .set(&DataKey::MigrationTotalBatches, &total_batches);
}

/// Clears the recorded `total_batches` (called when the migration completes or
/// is rolled back).
pub fn clear_migration_total_batches(env: &Env) {
    env.storage()
        .instance()
        .remove(&DataKey::MigrationTotalBatches);
}

pub fn get_migration_next_batch(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MigrationNextBatch)
        .unwrap_or(0)
}

pub fn set_migration_next_batch(env: &Env, next: u32) {
    env.storage()
        .instance()
        .set(&DataKey::MigrationNextBatch, &next);
}

pub fn set_migration_batch_imported(env: &Env, batch_number: u32) {
    let mut imported: Vec<u32> = env
        .storage()
        .instance()
        .get(&DataKey::MigrationImportedBatches)
        .unwrap_or_else(|| Vec::new(env));
    imported.push_back(batch_number);
    env.storage()
        .instance()
        .set(&DataKey::MigrationImportedBatches, &imported);
}

// === Admin Role Management ===

pub fn is_admin(env: &Env, address: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AdminRole(address.clone()))
        .unwrap_or(false)
}

pub fn set_admin_role(env: &Env, address: &Address, is_admin: bool) {
    env.storage()
        .persistent()
        .set(&DataKey::AdminRole(address.clone()), &is_admin);
    if is_admin {
        add_admin_to_list(env, address);
    } else {
        remove_admin_from_list(env, address);
    }
    // Every role change flows through here, so deriving the cached count from
    // the admin list keeps it correct for transfers as well as add/remove.
    sync_admin_count(env);
}

pub fn get_admin_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::AdminCount)
        .unwrap_or(0)
}

pub fn set_admin_count(env: &Env, count: u32) {
    env.storage().instance().set(&DataKey::AdminCount, &count);
}

/// Recomputes the cached admin count from the authoritative admin list.
pub fn sync_admin_count(env: &Env) {
    set_admin_count(env, get_admin_list(env).len());
}

pub fn require_admin(env: &Env, address: &Address) -> Result<(), ContractError> {
    address.require_auth();

    if !is_admin(env, address) {
        return Err(ContractError::Unauthorized);
    }

    Ok(())
}

// === Token Whitelist Management ===

pub fn is_token_whitelisted(env: &Env, token: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::TokenWhitelisted(token.clone()))
        .unwrap_or(false)
}

pub fn set_token_whitelisted(env: &Env, token: &Address, whitelisted: bool) {
    let was_whitelisted = is_token_whitelisted(env, token);

    env.storage()
        .persistent()
        .set(&DataKey::TokenWhitelisted(token.clone()), &whitelisted);

    // Update the list of whitelisted tokens
    let mut tokens: Vec<Address> = env
        .storage()
        .instance()
        .get(&DataKey::WhitelistedTokensList)
        .unwrap_or(Vec::new(env));

    if whitelisted && !was_whitelisted {
        // Add token to list if not already present
        let mut found = false;
        for i in 0..tokens.len() {
            if tokens.get_unchecked(i) == *token {
                found = true;
                break;
            }
        }
        if !found {
            tokens.push_back(token.clone());
        }
    } else if !whitelisted && was_whitelisted {
        // Remove token from list
        let mut new_tokens = Vec::new(env);
        for i in 0..tokens.len() {
            let t = tokens.get_unchecked(i);
            if t != *token {
                new_tokens.push_back(t);
            }
        }
        tokens = new_tokens;
    }

    env.storage()
        .instance()
        .set(&DataKey::WhitelistedTokensList, &tokens);
}

pub fn get_all_whitelisted_tokens(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::WhitelistedTokensList)
        .unwrap_or(Vec::new(env))
}

/// Stores the cached SEP-41 decimals for a whitelisted token (#1852).
pub fn set_token_decimals(env: &Env, token: &Address, decimals: u32) {
    env.storage()
        .persistent()
        .set(&DataKey::TokenDecimals(token.clone()), &decimals);
}

/// Returns the cached SEP-41 decimals for a whitelisted token, if known (#1852).
pub fn get_token_decimals(env: &Env, token: &Address) -> Option<u32> {
    env.storage()
        .persistent()
        .get(&DataKey::TokenDecimals(token.clone()))
}

/// Removes the cached decimals for a token (called when it is de-whitelisted).
pub fn remove_token_decimals(env: &Env, token: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::TokenDecimals(token.clone()));
}

/// Associates a token contract address with its (asset_code, issuer) tuple so that
/// create_remittance can resolve the asset-verification record by token address.
/// Called by set_asset_verification when the admin registers verification data.
pub fn set_token_asset_info(
    env: &Env,
    token: &Address,
    asset_code: &soroban_sdk::String,
    issuer: &Address,
) {
    env.storage()
        .persistent()
        .set(&DataKey::TokenAssetInfo(token.clone()), &(asset_code.clone(), issuer.clone()));
}

/// Retrieves the (asset_code, issuer) tuple for a token contract address.
/// Returns None if no mapping has been registered.
pub fn get_token_asset_info(
    env: &Env,
    token: &Address,
) -> Option<(soroban_sdk::String, Address)> {
    env.storage()
        .persistent()
        .get(&DataKey::TokenAssetInfo(token.clone()))
}

// === Settlement Event Emission Tracking ===

/// Checks if the settlement completion event has been emitted for a remittance.
///
/// This function is used to ensure exactly-once event emission per finalized settlement,
/// preventing duplicate events in cases of re-entry, retries, or repeated calls.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `remittance_id` - The unique ID of the remittance/settlement
///
/// # Returns
///
/// * `true` - Event has been emitted for this settlement
/// * `false` - Event has not been emitted yet
pub fn has_settlement_event_emitted(env: &Env, remittance_id: u64) -> bool {
    let data = load_or_migrate_settlement_packed(env, remittance_id);
    data.event_emitted()
}

/// Marks that the settlement completion event has been emitted for a remittance.
///
/// This function should be called immediately after emitting the settlement completion
/// event to prevent duplicate emissions. It provides a persistent record that the
/// event was successfully emitted.
///
/// # Arguments
///
/// * `env` - The contract execution environment
/// * `remittance_id` - The unique ID of the remittance/settlement
///
/// # Guarantees
///
/// - Idempotent: Can be called multiple times safely
/// - Persistent: Survives contract upgrades and restarts
/// - Deterministic: Always produces the same result for the same input
pub fn set_settlement_event_emitted(env: &Env, remittance_id: u64) {
    let key = DataKey::SettlementPacked(remittance_id);
    let mut data = load_or_migrate_settlement_packed(env, remittance_id);
    if data.event_emitted() {
        return; // Skip write if already set
    }
    data.set_event_emitted(true);
    env.storage().persistent().set(&key, &data);
}

#[cfg(feature = "benchmarks")]
pub fn bench_settlement_scattered_write(
    env: &Env,
    remittance_id: u64,
    executed: bool,
    event_emitted: bool,
) {
    env.storage()
        .persistent()
        .set(&DataKey::SettlementHash(remittance_id), &executed);
    env.storage().persistent().set(
        &DataKey::SettlementEventEmitted(remittance_id),
        &event_emitted,
    );
}

#[cfg(feature = "benchmarks")]
pub fn bench_settlement_scattered_read(env: &Env, remittance_id: u64) -> (bool, bool) {
    let executed = env
        .storage()
        .persistent()
        .get(&DataKey::SettlementHash(remittance_id))
        .unwrap_or(false);
    let event_emitted = env
        .storage()
        .persistent()
        .get(&DataKey::SettlementEventEmitted(remittance_id))
        .unwrap_or(false);
    (executed, event_emitted)
}

#[cfg(feature = "benchmarks")]
pub fn bench_settlement_packed_write(
    env: &Env,
    remittance_id: u64,
    executed: bool,
    event_emitted: bool,
) {
    let key = DataKey::SettlementPacked(remittance_id);
    let packed = SettlementPacked::new(executed, event_emitted);
    env.storage().persistent().set(&key, &packed);
}

#[cfg(feature = "benchmarks")]
pub fn bench_settlement_packed_read(env: &Env, remittance_id: u64) -> SettlementPacked {
    env.storage()
        .persistent()
        .get(&DataKey::SettlementPacked(remittance_id))
        .unwrap_or(SettlementPacked::new(false, false))
}

// === Settlement Counter ===

/// Retrieves the total number of successfully finalized settlements.
///
/// This function performs an O(1) read directly from instance storage without
/// iteration or recomputation. The counter is incremented atomically each time
/// a settlement is successfully finalized.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `u64` - Total number of settlements processed (defaults to 0 if not initialized)
///
/// # Performance
///
/// - O(1) constant-time operation
/// - Single storage read
/// - No iteration or computation
///
/// # Guarantees
///
/// - Read-only: Cannot modify storage
/// - Deterministic: Always returns same value for same state
/// - Consistent: Reflects all successfully finalized settlements
pub fn get_settlement_counter(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::SettlementCounter)
        .unwrap_or(0)
}

/// Increments the settlement counter atomically.
///
/// This function should only be called after a settlement is successfully finalized
/// and all state transitions are committed. It increments the counter by 1 and
/// stores the new value in instance storage.
///
/// # Arguments
///
/// * `env` - The contract execution environment
///
/// # Returns
///
/// * `Ok(())` - Counter incremented successfully
/// * `Err(ContractError::SettlementCounterOverflow)` - Counter would overflow u64::MAX
///
/// # Guarantees
///
/// - Atomic: Increment and store happen together
/// - Internal-only: Not exposed as public contract function
/// - Deterministic: Always increments by exactly 1
/// - Consistent: Only called after successful finalization
pub fn increment_settlement_counter(env: &Env) -> Result<(), ContractError> {
    let current = get_settlement_counter(env);
    let new_count = current
        .checked_add(1)
        .ok_or(ContractError::SettlementCounterOverflow)?;
    env.storage()
        .instance()
        .set(&DataKey::SettlementCounter, &new_count);
    Ok(())
}

// === Escrow Management ===

pub fn get_escrow_counter(env: &Env) -> Result<u64, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::EscrowCounter)
        .ok_or(ContractError::NotInitialized)
}

pub fn set_escrow_counter(env: &Env, counter: u64) {
    env.storage()
        .instance()
        .set(&DataKey::EscrowCounter, &counter);
}

pub fn get_agent_stats(env: &Env, agent: &Address) -> AgentStats {
    env.storage()
        .persistent()
        .get(&DataKey::AgentStats(agent.clone()))
        .unwrap_or(AgentStats {
            total_settlements: 0,
            failed_settlements: 0,
            total_settlement_time: 0,
            dispute_count: 0,
            success_rate_bps: 10000,
            last_active_timestamp: 0,
            disputes_resolved: 0,
            disputes_won: 0,
            disputes_lost: 0,
        })
}

pub fn set_agent_stats(env: &Env, agent: &Address, stats: &AgentStats) {
    env.storage()
        .persistent()
        .set(&DataKey::AgentStats(agent.clone()), stats);
}

/// Number of settlement attempts: successes plus failures.
///
/// `total_settlements` only counts successful settlements, so failures must be
/// added to obtain the denominator for success ratios (#1647).
pub fn settlement_attempts(stats: &AgentStats) -> u32 {
    stats
        .total_settlements
        .saturating_add(stats.failed_settlements)
}

/// Success rate in basis points (0–10000) over all settlement attempts.
///
/// An agent with no attempts yet is treated as 100% (10000 bps).
pub fn compute_success_rate_bps(stats: &AgentStats) -> u32 {
    let attempts = settlement_attempts(stats);
    if attempts == 0 {
        return 10000;
    }
    stats
        .total_settlements
        .saturating_mul(10000)
        .checked_div(attempts)
        .unwrap_or(0)
}

pub fn compute_agent_reputation(stats: &AgentStats) -> u32 {
    let attempts = settlement_attempts(stats);
    let success_score = if attempts == 0 {
        100
    } else {
        stats
            .total_settlements
            .saturating_mul(100)
            .checked_div(attempts)
            .unwrap_or(0)
    };

    let avg_time = if stats.total_settlements == 0 {
        0
    } else {
        stats.total_settlement_time / (stats.total_settlements as u64)
    };
    let time_score: u32 = if avg_time <= 3600 {
        100
    } else if avg_time <= 7200 {
        80
    } else if avg_time <= 14400 {
        60
    } else if avg_time <= 28800 {
        40
    } else if avg_time <= 43200 {
        20
    } else {
        0
    };

    let dispute_score: u32 = match stats.dispute_count {
        0 => 100,
        1 => 75,
        2 => 50,
        3 => 25,
        _ => 0,
    };

    let weighted = success_score.saturating_mul(50u32)
        + time_score.saturating_mul(25u32)
        + dispute_score.saturating_mul(25u32);
    let score = weighted.checked_add(50u32).unwrap_or(weighted) / 100u32;
    score.min(100)
}

/// Protocol default escrow TTL (seconds) used when the configured global TTL is
/// 0 (#1843). Guarantees every escrow has a sender exit path via
/// `refund_escrow` / `process_expired_escrows`.
pub const DEFAULT_ESCROW_TTL: u64 = 86_400;

pub fn get_escrow_ttl(env: &Env) -> Result<u64, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::EscrowTtl)
        .ok_or(ContractError::NotInitialized)
}

pub fn set_escrow_ttl(env: &Env, ttl: u64) {
    env.storage().instance().set(&DataKey::EscrowTtl, &ttl);
}

/// Whether `escrow` has reached its expiry at `now` (#1829).
///
/// One definition for both the manual refund path and the batch processor: the
/// boundary is inclusive, so an escrow is expired from the moment
/// `now == expiry`. An escrow with no expiry never expires by time — only an
/// admin can release it.
pub fn is_escrow_expired(escrow: &crate::Escrow, now: u64) -> bool {
    match escrow.expiry {
        Some(expiry) => now >= expiry,
        None => false,
    }
}

pub fn get_escrow(env: &Env, transfer_id: u64) -> Result<crate::Escrow, ContractError> {
    env.storage()
        .persistent()
        .get(&DataKey::Escrow(transfer_id))
        .ok_or(ContractError::EscrowNotFound)
}

pub fn set_escrow(env: &Env, transfer_id: u64, escrow: &crate::Escrow) {
    env.storage()
        .persistent()
        .set(&DataKey::Escrow(transfer_id), escrow);
}

// === Pending Escrow Aggregates (#1855) ===

/// Returns the total value of escrows currently in the `Pending` state.
pub fn get_pending_escrow_volume(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::PendingEscrowVolume)
        .unwrap_or(0)
}

/// Returns the number of escrows currently in the `Pending` state.
pub fn get_pending_escrow_count(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::PendingEscrowCount)
        .unwrap_or(0)
}

/// Records a newly created pending escrow in the aggregate counters.
pub fn add_pending_escrow(env: &Env, amount: i128) -> Result<(), ContractError> {
    let volume = get_pending_escrow_volume(env)
        .checked_add(amount)
        .ok_or(ContractError::Overflow)?;
    let count = get_pending_escrow_count(env)
        .checked_add(1)
        .ok_or(ContractError::Overflow)?;
    env.storage()
        .instance()
        .set(&DataKey::PendingEscrowVolume, &volume);
    env.storage()
        .instance()
        .set(&DataKey::PendingEscrowCount, &count);
    Ok(())
}

/// Removes a settled (released or refunded) escrow from the aggregate counters.
pub fn remove_pending_escrow(env: &Env, amount: i128) {
    let volume = get_pending_escrow_volume(env).saturating_sub(amount);
    let count = get_pending_escrow_count(env).saturating_sub(1);
    env.storage()
        .instance()
        .set(&DataKey::PendingEscrowVolume, &volume);
    env.storage()
        .instance()
        .set(&DataKey::PendingEscrowCount, &count);
}

// === Escrow Per-User Indexes (#1845) ===

fn page_u64(env: &Env, values: Vec<u64>, offset: u32, limit: u32) -> Vec<u64> {
    let mut page = Vec::new(env);
    let len = values.len();
    if offset >= len {
        return page;
    }
    let end = offset.saturating_add(limit).min(len);
    for index in offset..end {
        if let Some(value) = values.get(index) {
            page.push_back(value);
        }
    }
    page
}

/// Returns the escrow transfer IDs created by `sender`, in creation order.
pub fn get_escrows_by_sender(env: &Env, sender: &Address) -> Vec<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::EscrowBySender(sender.clone()))
        .unwrap_or_else(|| Vec::new(env))
}

pub fn get_escrows_by_sender_paged(
    env: &Env,
    sender: &Address,
    offset: u32,
    limit: u32,
) -> Vec<u64> {
    page_u64(env, get_escrows_by_sender(env, sender), offset, limit)
}

/// Appends `transfer_id` to the sender's escrow index.
pub fn append_escrow_by_sender(env: &Env, sender: &Address, transfer_id: u64) {
    let key = DataKey::EscrowBySender(sender.clone());
    let mut ids: Vec<u64> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));
    ids.push_back(transfer_id);
    env.storage().persistent().set(&key, &ids);
}

/// Returns the escrow transfer IDs where `recipient` is the recipient, in creation order.
pub fn get_escrows_by_recipient(env: &Env, recipient: &Address) -> Vec<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::EscrowByRecipient(recipient.clone()))
        .unwrap_or_else(|| Vec::new(env))
}

pub fn get_escrows_by_recipient_paged(
    env: &Env,
    recipient: &Address,
    offset: u32,
    limit: u32,
) -> Vec<u64> {
    page_u64(env, get_escrows_by_recipient(env, recipient), offset, limit)
}

/// Appends `transfer_id` to the recipient's escrow index.
pub fn append_escrow_by_recipient(env: &Env, recipient: &Address, transfer_id: u64) {
    let key = DataKey::EscrowByRecipient(recipient.clone());
    let mut ids: Vec<u64> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));
    ids.push_back(transfer_id);
    env.storage().persistent().set(&key, &ids);
}

// === Escrow Token Field (#1844) ===

/// Returns the token an escrow is denominated in.
///
/// Escrows created before multi-token support (#1844) have no stored token;
/// those records are treated as USDC, which is the historical default.
pub fn get_escrow_token(env: &Env, transfer_id: u64) -> Result<Address, ContractError> {
    if let Some(token) = env
        .storage()
        .persistent()
        .get::<DataKey, Address>(&DataKey::EscrowToken(transfer_id))
    {
        return Ok(token);
    }
    get_usdc_token(env)
}

/// Stores the token an escrow is denominated in.
pub fn set_escrow_token(env: &Env, transfer_id: u64, token: &Address) {
    env.storage()
        .persistent()
        .set(&DataKey::EscrowToken(transfer_id), token);
}

// === Role-Based Authorization ===

/// Assigns a role to an address
pub fn assign_role(env: &Env, address: &Address, role: &crate::Role) {
    env.storage().persistent().set(
        &DataKey::RoleAssignment(address.clone(), role.clone()),
        &true,
    );
}

/// Removes a role from an address
pub fn remove_role(env: &Env, address: &Address, role: &crate::Role) {
    env.storage()
        .persistent()
        .remove(&DataKey::RoleAssignment(address.clone(), role.clone()));
}

/// Checks if an address has a specific role
pub fn has_role(env: &Env, address: &Address, role: &crate::Role) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::RoleAssignment(address.clone(), role.clone()))
        .unwrap_or(false)
}

/// Requires that the caller has Admin role
pub fn require_role_admin(env: &Env, address: &Address) -> Result<(), ContractError> {
    if !has_role(env, address, &crate::Role::Admin) {
        return Err(ContractError::Unauthorized);
    }
    Ok(())
}

/// Requires that an agent address is registered and authenticated for agent-led actions.
pub fn require_agent_authorized(env: &Env, address: &Address) -> Result<(), ContractError> {
    if !is_agent_registered(env, address) {
        return Err(ContractError::AgentNotRegistered);
    }
    address.require_auth();
    Ok(())
}

/// Requires that the caller has Settler role
pub fn require_role_settler(env: &Env, address: &Address) -> Result<(), ContractError> {
    if !has_role(env, address, &crate::Role::Settler) {
        return Err(ContractError::Unauthorized);
    }
    Ok(())
}

// === Transfer State Registry ===

/// Gets the current state of a transfer
pub fn get_transfer_state(env: &Env, transfer_id: u64) -> Option<crate::TransferState> {
    env.storage()
        .persistent()
        .get(&DataKey::TransferState(transfer_id))
}

/// Sets the transfer state with validation
pub fn set_transfer_state(
    env: &Env,
    transfer_id: u64,
    new_state: crate::TransferState,
) -> Result<(), ContractError> {
    // Get current state if exists
    if let Some(current_state) = get_transfer_state(env, transfer_id) {
        // Validate transition
        if !current_state.can_transition_to(&new_state) {
            return Err(ContractError::InvalidStateTransition);
        }
        // Skip write if same state (storage-efficient)
        if current_state == new_state {
            return Ok(());
        }
    }

    // Write new state
    env.storage()
        .persistent()
        .set(&DataKey::TransferState(transfer_id), &new_state);

    Ok(())
}

// === Fee Strategy Management ===

/// Gets the current fee strategy
pub fn get_fee_strategy(env: &Env) -> crate::FeeStrategy {
    env.storage()
        .instance()
        .get(&DataKey::FeeStrategy)
        .unwrap_or(crate::FeeStrategy::Percentage(250)) // Default: 2.5%
}

/// Sets the fee strategy (admin only)
pub fn set_fee_strategy(env: &Env, strategy: &crate::FeeStrategy) {
    env.storage()
        .instance()
        .set(&DataKey::FeeStrategy, strategy);
}

// === Protocol Fee Management ===

/// Maximum protocol fee (200 bps = 2%)
pub const MAX_PROTOCOL_FEE_BPS: u32 = 200;

/// Gets the protocol fee in basis points
pub fn get_protocol_fee_bps(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::ProtocolFeeBps)
        .unwrap_or(0)
}

/// Sets the protocol fee in basis points (max 200 bps)
pub fn set_protocol_fee_bps(env: &Env, fee_bps: u32) -> Result<(), ContractError> {
    if fee_bps > MAX_PROTOCOL_FEE_BPS {
        return Err(ContractError::InvalidFeeBps);
    }
    env.storage()
        .instance()
        .set(&DataKey::ProtocolFeeBps, &fee_bps);
    Ok(())
}

/// Gets the treasury address
pub fn get_treasury(env: &Env) -> Result<Address, ContractError> {
    env.storage()
        .instance()
        .get(&DataKey::Treasury)
        .ok_or(ContractError::NotInitialized)
}

/// Sets the treasury address
pub fn set_treasury(env: &Env, treasury: &Address) {
    env.storage().instance().set(&DataKey::Treasury, treasury);
}

// === Fee Corridor Management ===

/// Sets a fee corridor configuration for a country pair
pub fn set_fee_corridor(env: &Env, corridor: &crate::fee_service::FeeCorridor) {
    let key = DataKey::FeeCorridor(corridor.from_country.clone(), corridor.to_country.clone());
    env.storage().persistent().set(&key, corridor);
}

/// Gets a fee corridor configuration for a country pair
pub fn get_fee_corridor(
    env: &Env,
    from_country: &String,
    to_country: &String,
) -> Option<crate::fee_service::FeeCorridor> {
    let key = DataKey::FeeCorridor(from_country.clone(), to_country.clone());
    env.storage().persistent().get(&key)
}

/// Removes a fee corridor configuration
pub fn remove_fee_corridor(env: &Env, from_country: &String, to_country: &String) {
    let key = DataKey::FeeCorridor(from_country.clone(), to_country.clone());
    env.storage().persistent().remove(&key);
}

// === Idempotency Protection ===

/// Gets an idempotency record if it exists and hasn't expired
pub fn get_idempotency_record(env: &Env, key: &String) -> Option<crate::IdempotencyRecord> {
    let storage_key = DataKey::IdempotencyRecord(key.clone());
    let record: Option<crate::IdempotencyRecord> = env.storage().persistent().get(&storage_key);

    if let Some(rec) = record {
        let current_time = env.ledger().timestamp();
        if current_time < rec.expires_at {
            return Some(rec);
        }
    }
    None
}

/// Stores an idempotency record
pub fn set_idempotency_record(env: &Env, key: &String, record: &crate::IdempotencyRecord) {
    let storage_key = DataKey::IdempotencyRecord(key.clone());
    env.storage().persistent().set(&storage_key, record);
}

/// Gets the configured TTL for idempotency records (default: 86400 seconds = 24 hours)
pub fn get_idempotency_ttl(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::IdempotencyTTL)
        .unwrap_or(86400)
}

/// Sets the idempotency TTL (admin only)
pub fn set_idempotency_ttl(env: &Env, ttl_seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::IdempotencyTTL, &ttl_seconds);
}

/// Removes an idempotency record (called on terminal state transition)
pub fn remove_idempotency_record(env: &Env, key: &String) {
    env.storage()
        .persistent()
        .remove(&DataKey::IdempotencyRecord(key.clone()));
}

/// Gets an idempotency record without TTL filtering (used for cleanup).
pub fn get_idempotency_record_raw(env: &Env, key: &String) -> Option<crate::IdempotencyRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::IdempotencyRecord(key.clone()))
}

/// Gets the runtime max expired batch size (falls back to compile-time constant).
pub fn get_max_expired_batch_size(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MaxExpiredBatchSize)
        .unwrap_or(crate::config::MAX_EXPIRED_BATCH_SIZE)
}

/// Sets the runtime max expired batch size.
pub fn set_max_expired_batch_size(env: &Env, size: u32) {
    env.storage()
        .instance()
        .set(&DataKey::MaxExpiredBatchSize, &size);
}

/// Stores the reverse mapping: remittance_id -> idempotency key
pub fn set_remittance_idempotency_key(env: &Env, remittance_id: u64, key: &String) {
    env.storage()
        .persistent()
        .set(&DataKey::RemittanceIdempotencyKey(remittance_id), key);
}

/// Retrieves and removes the reverse mapping, returning the key if present
pub fn take_remittance_idempotency_key(env: &Env, remittance_id: u64) -> Option<String> {
    let storage_key = DataKey::RemittanceIdempotencyKey(remittance_id);
    let key: Option<String> = env.storage().persistent().get(&storage_key);
    if key.is_some() {
        env.storage().persistent().remove(&storage_key);
    }
    key
}

/// Stores the payout commitment for a remittance.
pub fn set_payout_commitment(env: &Env, remittance_id: u64, commitment: &soroban_sdk::BytesN<32>) {    env.storage()
        .persistent()
        .set(&DataKey::PayoutCommitment(remittance_id), commitment);
}

/// Retrieves the payout commitment for a remittance, if any.
pub fn get_payout_commitment(env: &Env, remittance_id: u64) -> Option<soroban_sdk::BytesN<32>> {
    env.storage()
        .persistent()
        .get(&DataKey::PayoutCommitment(remittance_id))
}

// === Analytics Counters ===

/// Returns the total number of remittances ever created.
pub fn get_total_remittance_count(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::TotalRemittanceCount)
        .unwrap_or(0)
}

/// Increments the total remittance count by 1.
pub fn increment_remittance_count(env: &Env) -> Result<(), ContractError> {
    let current = get_total_remittance_count(env);
    let next = current.checked_add(1).ok_or(ContractError::Overflow)?;
    env.storage()
        .instance()
        .set(&DataKey::TotalRemittanceCount, &next);
    Ok(())
}

/// Returns the cumulative volume of completed remittances (original amounts, before fees).
pub fn get_total_completed_volume(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::TotalCompletedVolume)
        .unwrap_or(0)
}

/// Adds `amount` to the cumulative completed volume.
pub fn add_completed_volume(env: &Env, amount: i128) -> Result<(), ContractError> {
    let current = get_total_completed_volume(env);
    let next = current.checked_add(amount).ok_or(ContractError::Overflow)?;
    env.storage()
        .instance()
        .set(&DataKey::TotalCompletedVolume, &next);
    Ok(())
}

// ═══════════════════════════════════════════════════════════════════════════
// Multi-Sig Storage Functions
// ═══════════════════════════════════════════════════════════════════════════

pub fn get_multisig_threshold(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MultiSigThreshold)
        .unwrap_or(1)
}

pub fn set_multisig_threshold(env: &Env, threshold: u32) {
    env.storage()
        .instance()
        .set(&DataKey::MultiSigThreshold, &threshold);
}

pub fn get_multisig_ttl_seconds(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::MultiSigTtlSeconds)
        .unwrap_or(86400)
}

pub fn set_multisig_ttl_seconds(env: &Env, ttl: u64) {
    env.storage()
        .instance()
        .set(&DataKey::MultiSigTtlSeconds, &ttl);
}

pub fn next_operation_id(env: &Env) -> u64 {
    let current: u64 = env
        .storage()
        .instance()
        .get(&DataKey::OperationCounter)
        .unwrap_or(0);
    let next = current + 1;
    env.storage()
        .instance()
        .set(&DataKey::OperationCounter, &next);
    next
}

pub fn get_pending_operation(env: &Env, op_id: u64) -> Option<crate::PendingOperation> {
    env.storage()
        .persistent()
        .get(&DataKey::PendingOp(op_id))
}

pub fn set_pending_operation(env: &Env, op: &crate::PendingOperation) {
    env.storage()
        .persistent()
        .set(&DataKey::PendingOp(op.id), op);
}

pub fn remove_pending_operation(env: &Env, op_id: u64) {
    env.storage()
        .persistent()
        .remove(&DataKey::PendingOp(op_id));
}

// ═══════════════════════════════════════════════════════════════════════════
// DAO Governance Storage Functions
// ═══════════════════════════════════════════════════════════════════════════

pub fn get_governance_quorum(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::GovernanceQuorum)
        .unwrap_or(1)
}

pub fn set_governance_quorum(env: &Env, quorum: u32) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceQuorum, &quorum);
}

pub fn get_governance_timelock(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::GovernanceTimelock)
        .unwrap_or(0)
}

pub fn set_governance_timelock(env: &Env, seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceTimelock, &seconds);
}

pub fn is_governance_initialized(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::GovernanceInitialized)
        .unwrap_or(false)
}

pub fn set_governance_initialized(env: &Env) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceInitialized, &true);
}

pub fn next_proposal_id(env: &Env) -> u64 {
    let current: u64 = env
        .storage()
        .instance()
        .get(&DataKey::GovernanceProposalCounter)
        .unwrap_or(0);
    let next = current + 1;
    env.storage()
        .instance()
        .set(&DataKey::GovernanceProposalCounter, &next);
    next
}

pub fn get_proposal(env: &Env, proposal_id: u64) -> Result<crate::Proposal, ContractError> {
    env.storage()
        .persistent()
        .get(&DataKey::GovernanceProposal(proposal_id))
        .ok_or(ContractError::ProposalNotFound)
}

pub fn set_proposal(env: &Env, proposal: &crate::Proposal) {
    env.storage()
        .persistent()
        .set(&DataKey::GovernanceProposal(proposal.id), proposal);
}

pub fn delete_proposal(env: &Env, proposal_id: u64) {
    env.storage()
        .persistent()
        .remove(&DataKey::GovernanceProposal(proposal_id));
}

pub fn has_governance_voted(env: &Env, proposal_id: u64, voter: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::GovernanceVote(proposal_id, voter.clone()))
        .unwrap_or(false)
}

pub fn record_governance_vote(env: &Env, proposal_id: u64, voter: &Address) {
    env.storage()
        .persistent()
        .set(&DataKey::GovernanceVote(proposal_id, voter.clone()), &true);
}

pub fn get_active_fee_proposal(env: &Env) -> Option<u64> {
    env.storage()
        .instance()
        .get(&DataKey::ActiveFeeProposal)
        .unwrap_or(None)
}

pub fn set_active_fee_proposal(env: &Env, proposal_id: Option<u64>) {
    env.storage()
        .instance()
        .set(&DataKey::ActiveFeeProposal, &proposal_id);
}

pub fn get_proposal_ttl(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::GovernanceProposalTtl)
        .unwrap_or(604_800) // default 7 days
}

pub fn set_proposal_ttl(env: &Env, ttl_seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::GovernanceProposalTtl, &ttl_seconds);
}

pub fn get_admin_list(env: &Env) -> soroban_sdk::Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::GovernanceAdminList)
        .unwrap_or_else(|| soroban_sdk::Vec::new(env))
}

pub fn add_admin_to_list(env: &Env, admin: &Address) {
    let mut list = get_admin_list(env);
    for i in 0..list.len() {
        if list.get_unchecked(i) == *admin {
            return; // already present
        }
    }
    list.push_back(admin.clone());
    env.storage()
        .instance()
        .set(&DataKey::GovernanceAdminList, &list);
}

pub fn remove_admin_from_list(env: &Env, admin: &Address) {
    let list = get_admin_list(env);
    let mut new_list = soroban_sdk::Vec::new(env);
    for i in 0..list.len() {
        let addr = list.get_unchecked(i);
        if addr != *admin {
            new_list.push_back(addr);
        }
    }
    env.storage()
        .instance()
        .set(&DataKey::GovernanceAdminList, &new_list);
}

// ═══════════════════════════════════════════════════════════════════════════
// Oracle Storage Functions (SR-022)
// ═══════════════════════════════════════════════════════════════════════════

/// Stores the oracle contract address in instance storage.
pub fn set_oracle_address(env: &Env, oracle: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::OracleAddress, oracle);
}

/// Retrieves the oracle contract address, returning `None` if not configured.
pub fn get_oracle_address(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::OracleAddress)
}

/// Removes the oracle address (disables oracle integration).
pub fn clear_oracle_address(env: &Env) {
    env.storage().instance().remove(&DataKey::OracleAddress);
}

/// Stores the oracle staleness window (in ledgers) in instance storage.
pub fn set_oracle_staleness_window(env: &Env, ledgers: u32) {
    env.storage()
        .instance()
        .set(&DataKey::OracleStalenessWindow, &ledgers);
}

/// Retrieves the oracle staleness window; returns `None` if not explicitly configured.
pub fn get_oracle_staleness_window(env: &Env) -> Option<u32> {
    env.storage()
        .instance()
        .get(&DataKey::OracleStalenessWindow)
}

// ═══════════════════════════════════════════════════════════════════════════
// Corridor Volume Cap Storage Functions
// ═══════════════════════════════════════════════════════════════════════════

/// Configuration for a corridor volume cap.
#[derive(Clone)]
#[soroban_sdk::contracttype]
pub struct CorridorVolumeCap {
    pub max_volume: i128,
    pub window_seconds: u64,
    pub window_start: u64,
}

/// Stores the corridor volume cap configuration.
pub fn set_corridor_volume_cap(
    env: &Env,
    currency: &String,
    country: &String,
    cap: &CorridorVolumeCap,
) {
    env.storage()
        .persistent()
        .set(&DataKey::CorridorVolumeCap(currency.clone(), country.clone()), cap);
}

/// Retrieves the corridor volume cap, if configured.
pub fn get_corridor_volume_cap(
    env: &Env,
    currency: &String,
    country: &String,
) -> Option<CorridorVolumeCap> {
    env.storage()
        .persistent()
        .get(&DataKey::CorridorVolumeCap(currency.clone(), country.clone()))
}

/// Returns accumulated corridor volume within the current window.
pub fn get_corridor_volume_accumulated(
    env: &Env,
    currency: &String,
    country: &String,
) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::CorridorVolumeAccumulated(currency.clone(), country.clone()))
        .unwrap_or(0)
}

/// Increments corridor volume and resets if the window has elapsed.
///
/// Returns `Err(ContractError::DailySendLimitExceeded)` if the cap would be exceeded.
pub fn check_and_increment_corridor_volume(
    env: &Env,
    currency: &String,
    country: &String,
    amount: i128,
) -> Result<(), ContractError> {
    let cap = match get_corridor_volume_cap(env, currency, country) {
        Some(c) => c,
        None => return Ok(()), // No cap configured for this corridor.
    };

    let now = env.ledger().timestamp();
    let window_end = cap.window_start.saturating_add(cap.window_seconds);

    let current_volume = if now >= window_end {
        // Window has elapsed — reset the accumulator and persist the new window
        // start so the cap keeps being enforced in subsequent windows instead of
        // degrading to a per-transaction cap.
        let mut updated_cap = cap.clone();
        updated_cap.window_start = now;
        set_corridor_volume_cap(env, currency, country, &updated_cap);
        0i128
    } else {
        get_corridor_volume_accumulated(env, currency, country)
    };

    let new_volume = current_volume
        .checked_add(amount)
        .ok_or(ContractError::Overflow)?;

    if new_volume > cap.max_volume {
        return Err(ContractError::DailySendLimitExceeded);
    }

    env.storage()
        .persistent()
        .set(
            &DataKey::CorridorVolumeAccumulated(currency.clone(), country.clone()),
            &new_volume,
        );

    Ok(())
}

/// Resets the corridor volume accumulator and starts a new window at `now`.
///
/// Used by the admin/test entrypoints to advance the window explicitly.
pub fn reset_corridor_volume_window(env: &Env, currency: &String, country: &String) {
    if let Some(mut cap) = get_corridor_volume_cap(env, currency, country) {
        cap.window_start = env.ledger().timestamp();
        set_corridor_volume_cap(env, currency, country, &cap);
    }
    env.storage()
        .persistent()
        .set(
            &DataKey::CorridorVolumeAccumulated(currency.clone(), country.clone()),
            &0i128,
        );
}

// ═══════════════════════════════════════════════════════════════════════════
// Restored accessors
//
// These helpers were dropped from this module by an earlier bad merge
// (879410eb) while their callers in lib.rs, migration.rs, governance.rs and
// recipient_verification.rs were left in place, which broke the build.
// ═══════════════════════════════════════════════════════════════════════════

pub fn add_agent_to_list(env: &Env, agent: &Address) {
    let mut list = get_agent_list(env);
    for i in 0..list.len() { if list.get_unchecked(i) == *agent { return; } }
    list.push_back(agent.clone());
    env.storage().instance().set(&DataKey::AgentList, &list);
}

/// Adds `amount` to the disbursed total for a remittance.
pub fn add_disbursed_amount(env: &Env, remittance_id: u64, amount: i128) -> Result<(), ContractError> {
    let current = get_disbursed_amount(env, remittance_id);
    let next = current.checked_add(amount).ok_or(ContractError::Overflow)?;
    env.storage()
        .persistent()
        .set(&DataKey::DisbursedAmount(remittance_id), &next);
    Ok(())
}

/// Adds `amount` to the in-flight processing volume when a remittance enters Processing.
pub fn add_processing_volume(env: &Env, amount: i128) -> Result<(), ContractError> {
    let current = get_total_processing_volume(env);
    let next = current.checked_add(amount).ok_or(ContractError::Overflow)?;
    env.storage()
        .instance()
        .set(&DataKey::TotalProcessingVolume, &next);
    Ok(())
}

/// Appends a remittance ID to the agent's persistent remittance index.
///
/// SR-126: Writes are sharded — at most `REMITTANCE_INDEX_SHARD_SIZE` IDs
/// are stored per ledger entry, so the write cost stays O(shard_size) rather
/// than O(total IDs ever created by this agent).
pub fn append_agent_remittance(env: &Env, agent: &Address, remittance_id: u64) {
    let count_key = DataKey::AgentRemittancesCount(agent.clone());
    let count: u32 = env
        .storage()
        .persistent()
        .get(&count_key)
        .unwrap_or(0);

    let shard_index = count / REMITTANCE_INDEX_SHARD_SIZE;
    let shard_key = DataKey::AgentRemittancesShard(agent.clone(), shard_index);

    let mut shard: soroban_sdk::Vec<u64> = env
        .storage()
        .persistent()
        .get(&shard_key)
        .unwrap_or_else(|| soroban_sdk::Vec::new(env));

    shard.push_back(remittance_id);
    env.storage().persistent().set(&shard_key, &shard);

    env.storage().persistent().set(&count_key, &(count + 1));
}

/// Appends a partial payout record to the remittance's disbursement history.
pub fn append_partial_payout_record(
    env: &Env,
    remittance_id: u64,
    record: crate::PartialPayoutRecord,
) {
    let mut history: Vec<crate::PartialPayoutRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::PartialPayoutHistory(remittance_id))
        .unwrap_or_else(|| Vec::new(env));
    history.push_back(record);
    env.storage()
        .persistent()
        .set(&DataKey::PartialPayoutHistory(remittance_id), &history);

    // Track when the last partial payout happened so the sender can recover
    // the undisbursed remainder once the recovery timeout elapses (#1673).
    set_last_partial_payout_at(env, remittance_id, env.ledger().timestamp());
}

/// Appends a remittance ID to the sender's persistent remittance index.
///
/// SR-126: Writes are sharded — at most `REMITTANCE_INDEX_SHARD_SIZE` IDs
/// are stored per ledger entry, so the write cost stays O(shard_size) rather
/// than O(total IDs ever created by this sender).
pub fn append_sender_remittance(env: &Env, sender: &Address, remittance_id: u64) {
    let count_key = DataKey::SenderRemittancesCount(sender.clone());
    let count: u32 = env
        .storage()
        .persistent()
        .get(&count_key)
        .unwrap_or(0);

    let shard_index = count / REMITTANCE_INDEX_SHARD_SIZE;
    let shard_key = DataKey::SenderRemittancesShard(sender.clone(), shard_index);

    let mut shard: soroban_sdk::Vec<u64> = env
        .storage()
        .persistent()
        .get(&shard_key)
        .unwrap_or_else(|| soroban_sdk::Vec::new(env));

    shard.push_back(remittance_id);
    env.storage().persistent().set(&shard_key, &shard);

    env.storage().persistent().set(&count_key, &(count + 1));
}

/// Checks and records an agent withdrawal against the rolling cap.
/// Returns `Err(ContractError::DailySendLimitExceeded)` if the cap would be breached.
pub fn check_and_record_agent_withdrawal(
    env: &Env,
    agent: &Address,
    amount: i128,
) -> Result<(), ContractError> {
    let cap = get_agent_daily_cap(env, agent);
    if cap == 0 {
        return Ok(()); // no cap configured
    }

    let now = env.ledger().timestamp();
    let window_start = now.saturating_sub(AGENT_CAP_WINDOW_SECONDS);

    let records: Vec<TransferRecord> = env
        .storage()
        .persistent()
        .get(&DataKey::AgentWithdrawals(agent.clone()))
        .unwrap_or(Vec::new(env));

    let mut pruned = Vec::new(env);
    let mut rolling: i128 = 0;

    for i in 0..records.len() {
        let r = records.get_unchecked(i);
        if r.timestamp > window_start {
            rolling = rolling.checked_add(r.amount).ok_or(ContractError::Overflow)?;
            pruned.push_back(r);
        }
    }

    let next = rolling.checked_add(amount).ok_or(ContractError::Overflow)?;
    if next > cap {
        return Err(ContractError::DailySendLimitExceeded);
    }

    let empty_str = soroban_sdk::String::from_str(env, "");
    pruned.push_back(TransferRecord {
        timestamp: now,
        amount,
        currency: empty_str.clone(),
        country: empty_str,
    });
    env.storage()
        .persistent()
        .set(&DataKey::AgentWithdrawals(agent.clone()), &pruned);

    Ok(())
}

/// Clears the admin nomination.
pub fn clear_admin_nomination(env: &Env) {
    env.storage()
        .instance()
        .remove(&DataKey::NominatedAdmin);
}

/// Clears the pending admin proposal.
pub fn clear_pending_admin(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingAdmin);
    env.storage().instance().remove(&DataKey::NominatedAdmin);
}

pub fn clear_pending_admin_nomination(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingAdmin);
    env.storage().instance().remove(&DataKey::NominatedAdmin);
}

/// Alias for clear_pending_admin_nomination for backward compatibility.
pub fn clear_pending_admin_nomination_alias(env: &Env) {
    clear_pending_admin_nomination(env)
}

/// Extend TTLs for critical instance and persistent storage keys.
///
/// Called by the `extend_storage_ttl` admin function (and the backend scheduler)
/// to prevent data loss from TTL expiry.
///
/// Storage key TTL strategy:
/// - **Instance storage** (Admin, UsdcToken, PlatformFeeBps, counters, fees):
///   Extended via `env.storage().instance().extend_ttl()`.
/// - **Persistent storage** (Remittances, AgentRegistered, DailyLimit, UserTransfers):
///   Each key must be extended individually; this function bumps the remittance
///   counter range and agent-related keys that are known at call time.
///
/// # Arguments
/// * `env` - Contract environment
/// * `extend_by_ledgers` - Number of ledgers to extend TTL by (capped at 3_110_400)
pub fn extend_critical_ttls(env: &Env, extend_by_ledgers: u32) {
    // Cap at ~1 year of ledgers (5-second ledger time)
    let ledgers = extend_by_ledgers.min(3_110_400);

    // Bump instance storage (covers all instance-stored keys as a group)
    env.storage()
        .instance()
        .extend_ttl(ledgers, ledgers);

    // Bump persistent remittance records up to the current counter
    let counter = env
        .storage()
        .instance()
        .get::<DataKey, u64>(&DataKey::RemittanceCounter)
        .unwrap_or(0);

    // #1826: IDs are assigned as `counter + 1` in `create_remittance`, so the live
    // range is `1..=counter`. `0..counter` checked a record that never exists and
    // left the newest remittance — the one most likely to still be pending — out.
    for id in 1..=counter {
        let key = DataKey::Remittance(id);
        if env.storage().persistent().has(&key) {
            env.storage()
                .persistent()
                .extend_ttl(&key, ledgers, ledgers);
        }
    }

    // #1828: escrows hold funds in the contract. An archived `Escrow(id)` makes
    // `release_escrow` and `refund_escrow` fail with the funds already locked, so
    // they are extended alongside the remittances. Escrow IDs are `counter + 1` too.
    let escrow_counter = get_escrow_counter(env).unwrap_or(0);
    for id in 1..=escrow_counter {
        extend_escrow_ttl_if_pending(env, id, ledgers);
    }

    // Bump per-agent persistent keys so agents never lose their registration status.
    let agents = get_agent_list(env);
    for i in 0..agents.len() {
        let agent = agents.get_unchecked(i);

        let key = DataKey::AgentRegistered(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }

        let key = DataKey::AgentKycHash(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }

        let key = DataKey::AgentStats(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }

        let key = DataKey::AgentDailyCap(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }
    }
}

/// Largest number of IDs one paginated TTL extension may touch (#1827).
///
/// Every Soroban invocation has a fixed instruction and ledger-entry budget. A
/// sweep over the whole protocol cannot stay inside it once there are a few
/// thousand records, so admins page through the range instead of asking for all
/// of it at once.
pub const TTL_EXTEND_MAX_PAGE: u32 = 100;

/// Extends an escrow's TTL when it is still holding funds.
///
/// A `Released` or `Refunded` escrow is history: it no longer needs to outlive
/// its natural TTL, and skipping it keeps the page's budget for the records that
/// do.
fn extend_escrow_ttl_if_pending(env: &Env, id: u64, ledgers: u32) {
    let key = DataKey::Escrow(id);
    let escrow: Option<crate::Escrow> = env.storage().persistent().get(&key);
    if let Some(escrow) = escrow {
        if escrow.status == crate::EscrowStatus::Pending {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }
    }
}

/// Extends TTLs for one page of persistent records (#1827, #1828).
///
/// Walks `start_id ..= start_id + limit - 1`, extending the remittance and the
/// escrow stored under each ID, and returns the ID to pass as the next
/// `start_id` — or `0` once the end of the range has been reached. `limit` is
/// clamped to `TTL_EXTEND_MAX_PAGE`; a `limit` of 0 is read as one record, so a
/// caller can never ask for a page that makes no progress.
///
/// Remittances in a terminal state (`Completed`, `Cancelled`) are skipped: the
/// money has moved and the record may age out. `Failed` and `Disputed` are kept
/// alive, because both can still be acted on.
///
/// The contract instance is bumped only on the first page, so paging through a
/// large protocol does not pay for it again on every call.
pub fn extend_critical_ttls_page(env: &Env, extend_by_ledgers: u32, start_id: u64, limit: u32) -> u64 {
    // Cap at ~1 year of ledgers (5-second ledger time), as the full sweep does.
    let ledgers = extend_by_ledgers.min(3_110_400);

    if start_id <= 1 {
        env.storage().instance().extend_ttl(ledgers, ledgers);
    }

    let remittance_counter = env
        .storage()
        .instance()
        .get::<DataKey, u64>(&DataKey::RemittanceCounter)
        .unwrap_or(0);
    let escrow_counter = get_escrow_counter(env).unwrap_or(0);
    let last_id = if remittance_counter > escrow_counter { remittance_counter } else { escrow_counter };

    let first = if start_id < 1 { 1 } else { start_id };
    if first > last_id {
        return 0;
    }

    let page = if limit == 0 { 1 } else { limit.min(TTL_EXTEND_MAX_PAGE) };
    // `page` is at most 100, so this cannot overflow a u64 that holds a live ID.
    let end = first + (page as u64) - 1;
    let end = if end > last_id { last_id } else { end };

    for id in first..=end {
        let key = DataKey::Remittance(id);
        let remittance: Option<Remittance> = env.storage().persistent().get(&key);
        if let Some(remittance) = remittance {
            let terminal = remittance.status == RemittanceStatus::Completed
                || remittance.status == RemittanceStatus::Cancelled;
            if !terminal {
                env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
            }
        }
        extend_escrow_ttl_if_pending(env, id, ledgers);
    }

    if end >= last_id {
        0
    } else {
        end + 1
    }
}

/// Extends TTLs for one page of the agent registry (#1827).
///
/// The agent list grows without bound as agents register, so the per-agent keys
/// are paged on their own index. Returns the next `offset`, or `0` when the end
/// of the list has been reached.
pub fn extend_agent_ttls_page(env: &Env, extend_by_ledgers: u32, offset: u32, limit: u32) -> u32 {
    let ledgers = extend_by_ledgers.min(3_110_400);
    let agents = get_agent_list(env);
    if offset >= agents.len() {
        return 0;
    }

    let page = if limit == 0 { 1 } else { limit.min(TTL_EXTEND_MAX_PAGE) };
    let end = (offset + page).min(agents.len());

    for i in offset..end {
        let agent = agents.get_unchecked(i);

        let key = DataKey::AgentRegistered(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }

        let key = DataKey::AgentKycHash(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }

        let key = DataKey::AgentStats(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }

        let key = DataKey::AgentDailyCap(agent.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
        }
    }

    if end >= agents.len() {
        0
    } else {
        end
    }
}

/// The live TTL of a remittance record, for tests (`DataKey` stays private).
#[cfg(test)]
pub fn remittance_ttl(env: &Env, id: u64) -> Option<u32> {
    let key = DataKey::Remittance(id);
    if env.storage().persistent().has(&key) {
        Some(env.storage().persistent().get_ttl(&key))
    } else {
        None
    }
}

/// The live TTL of an escrow record, for tests (`DataKey` stays private).
#[cfg(test)]
pub fn escrow_ttl(env: &Env, id: u64) -> Option<u32> {
    let key = DataKey::Escrow(id);
    if env.storage().persistent().has(&key) {
        Some(env.storage().persistent().get_ttl(&key))
    } else {
        None
    }
}

/// Extends the persistent storage TTL for a remittance record by `ledgers`.
///
/// Called when a remittance transitions to Processing so the escrow entry
/// does not expire before the agent completes the off-chain fiat payout.
pub fn extend_remittance_ttl(env: &Env, remittance_id: u64, ledgers: u32) {
    let key = DataKey::Remittance(remittance_id);
    if env.storage().persistent().has(&key) {
        env.storage().persistent().extend_ttl(&key, ledgers, ledgers);
    }
}

/// Returns the configured abuse cooldown decay rate in basis points.
///
/// The decay rate controls how quickly cooldown periods shrink after violations.
/// A rate of 5000 bps (50%) halves the cooldown each decay step (every 24h).
/// Returns 5000 (50%) by default if not explicitly configured.
pub fn get_abuse_cooldown_decay_rate_bps(env: &Env) -> u128 {
    env.storage()
        .instance()
        .get::<DataKey, u32>(&DataKey::AbuseCooldownDecayRateBps)
        .unwrap_or(5_000) as u128
}

/// Returns the current admin nomination, if any.
pub fn get_admin_nomination(env: &Env) -> Option<AdminNomination> {
    env.storage()
        .instance()
        .get(&DataKey::NominatedAdmin)
}

/// Returns the per-agent daily withdrawal cap (0 = no cap).
pub fn get_agent_daily_cap(env: &Env, agent: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::AgentDailyCap(agent.clone()))
        .unwrap_or(0)
}

// === Agent List Index ===
pub fn get_agent_list(env: &Env) -> soroban_sdk::Vec<Address> {
    env.storage().instance().get(&DataKey::AgentList).unwrap_or_else(|| soroban_sdk::Vec::new(env))
}

/// Returns all remittance IDs for an agent.
///
/// SR-126: Reads across all shards in order. If no sharded data exists, falls
/// back to the legacy flat `AgentRemittances` key so existing on-chain state
/// continues to work during the upgrade.
pub fn get_agent_remittances(env: &Env, agent: &Address) -> soroban_sdk::Vec<u64> {
    let count_key = DataKey::AgentRemittancesCount(agent.clone());
    let count: u32 = env
        .storage()
        .persistent()
        .get(&count_key)
        .unwrap_or(0);

    if count == 0 {
        // Fall back to the legacy flat list in case this address was indexed
        // before SR-126 sharding was deployed.
        return env
            .storage()
            .persistent()
            .get(&DataKey::AgentRemittances(agent.clone()))
            .unwrap_or_else(|| soroban_sdk::Vec::new(env));
    }

    let num_shards = (count + REMITTANCE_INDEX_SHARD_SIZE - 1) / REMITTANCE_INDEX_SHARD_SIZE;
    let mut all_ids: soroban_sdk::Vec<u64> = soroban_sdk::Vec::new(env);
    for shard_index in 0..num_shards {
        let shard_key = DataKey::AgentRemittancesShard(agent.clone(), shard_index);
        let shard: soroban_sdk::Vec<u64> = env
            .storage()
            .persistent()
            .get(&shard_key)
            .unwrap_or_else(|| soroban_sdk::Vec::new(env));
        for i in 0..shard.len() {
            all_ids.push_back(shard.get_unchecked(i));
        }
    }
    all_ids
}

pub fn get_agent_remittances_paged(
    env: &Env,
    agent: &Address,
    offset: u32,
    limit: u32,
) -> soroban_sdk::Vec<u64> {
    page_u64(env, get_agent_remittances(env, agent), offset, limit)
}

/// Returns the current corridor daily cap (0 = no cap configured).
pub fn get_corridor_cap(env: &Env, from_country: &String, to_country: &String) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::CorridorCap(from_country.clone(), to_country.clone()))
        .unwrap_or(0)
}

/// Returns the total amount already disbursed for a remittance.
pub fn get_disbursed_amount(env: &Env, remittance_id: u64) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::DisbursedAmount(remittance_id))
        .unwrap_or(0)
}

/// Returns the configured dispute window in seconds.
pub fn get_dispute_window(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::DisputeWindow)
        .unwrap_or(DEFAULT_DISPUTE_WINDOW_SECONDS)
}

// === Processing Recovery ===

/// Default timeout, in seconds, after the last partial payout before the sender
/// may recover the undisbursed remainder of a Processing remittance.
pub const DEFAULT_PROCESSING_RECOVERY_TIMEOUT_SECONDS: u64 = 7 * 24 * 3600; // 7 days

/// Sets the processing-recovery timeout in seconds (admin only, enforced at call site).
pub fn set_processing_recovery_timeout(env: &Env, seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::ProcessingRecoveryTimeout, &seconds);
}

/// Alias for set_processing_recovery_timeout for backward compatibility.
pub fn set_processing_timeout(env: &Env, seconds: u64) {
    set_processing_recovery_timeout(env, seconds)
}

/// Returns the configured processing-recovery timeout in seconds.
///
/// Falls back to `DEFAULT_PROCESSING_RECOVERY_TIMEOUT_SECONDS` when unset.
pub fn get_processing_recovery_timeout(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::ProcessingRecoveryTimeout)
        .unwrap_or(DEFAULT_PROCESSING_RECOVERY_TIMEOUT_SECONDS)
}

/// Alias for get_processing_recovery_timeout for backward compatibility.
pub fn get_processing_timeout(env: &Env) -> u64 {
    get_processing_recovery_timeout(env)
}

/// Records the timestamp of the most recent partial payout for a remittance.
pub fn set_last_partial_payout_at(env: &Env, remittance_id: u64, timestamp: u64) {
    env.storage()
        .persistent()
        .set(&DataKey::LastPartialPayoutAt(remittance_id), &timestamp);
}

/// Returns the timestamp of the most recent partial payout for a remittance, if any.
pub fn get_last_partial_payout_at(env: &Env, remittance_id: u64) -> Option<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::LastPartialPayoutAt(remittance_id))
}

/// Alias for get_last_partial_payout_at for backward compatibility.
pub fn get_processing_started_at(env: &Env, remittance_id: u64) -> Option<u64> {
    get_last_partial_payout_at(env, remittance_id)
}

/// Alias for set_last_partial_payout_at for backward compatibility.
pub fn set_processing_started_at(env: &Env, remittance_id: u64, timestamp: u64) {
    set_last_partial_payout_at(env, remittance_id, timestamp)
}

// === Min Agent Reputation Threshold ===
pub fn get_min_agent_reputation(env: &Env) -> u32 {
    env.storage().instance().get(&DataKey::MinAgentReputation).unwrap_or(0)
}

/// Returns the full list of partial payout records for a remittance.
pub fn get_partial_payout_history(
    env: &Env,
    remittance_id: u64,
) -> Vec<crate::PartialPayoutRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::PartialPayoutHistory(remittance_id))
        .unwrap_or_else(|| Vec::new(env))
}

/// Returns the pending admin address, if any.
pub fn get_pending_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::PendingAdmin)
}

/// Retrieves the recipient hash record for a remittance, if one was registered.
pub fn get_recipient_hash_record(
    env: &Env,
    remittance_id: u64,
) -> Option<crate::recipient_verification::RecipientHashRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::RecipientHash(remittance_id))
}

/// Returns the global remittance auto-expiry window in seconds (0 = disabled).
pub fn get_remittance_expiry_window(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::RemittanceExpiryWindow)
        .unwrap_or(0)
}

/// Returns all remittance IDs for a sender.
///
/// SR-126: Reads across all shards in order. Falls back to the legacy flat
/// `SenderRemittances` key when no sharded data exists (backward compat).
pub fn get_sender_remittances(env: &Env, sender: &Address) -> soroban_sdk::Vec<u64> {
    let count_key = DataKey::SenderRemittancesCount(sender.clone());
    let count: u32 = env
        .storage()
        .persistent()
        .get(&count_key)
        .unwrap_or(0);

    if count == 0 {
        // Fall back to the legacy flat list for addresses indexed before SR-126.
        return env
            .storage()
            .persistent()
            .get(&DataKey::SenderRemittances(sender.clone()))
            .unwrap_or_else(|| soroban_sdk::Vec::new(env));
    }

    let num_shards = (count + REMITTANCE_INDEX_SHARD_SIZE - 1) / REMITTANCE_INDEX_SHARD_SIZE;
    let mut all_ids: soroban_sdk::Vec<u64> = soroban_sdk::Vec::new(env);
    for shard_index in 0..num_shards {
        let shard_key = DataKey::SenderRemittancesShard(sender.clone(), shard_index);
        let shard: soroban_sdk::Vec<u64> = env
            .storage()
            .persistent()
            .get(&shard_key)
            .unwrap_or_else(|| soroban_sdk::Vec::new(env));
        for i in 0..shard.len() {
            all_ids.push_back(shard.get_unchecked(i));
        }
    }
    all_ids
}

pub fn get_sender_remittances_paged(
    env: &Env,
    sender: &Address,
    offset: u32,
    limit: u32,
) -> soroban_sdk::Vec<u64> {
    page_u64(env, get_sender_remittances(env, sender), offset, limit)
}

/// Returns the total amount currently held in Processing (in-flight) remittances.
pub fn get_total_processing_volume(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::TotalProcessingVolume)
        .unwrap_or(0)
}

// === Paginated Full-Record History Views (#1853) ===

/// Clamps a caller-supplied page size to `MAX_REMITTANCE_PAGE_SIZE`.
fn clamp_page_size(limit: u32) -> u32 {
    if limit > MAX_REMITTANCE_PAGE_SIZE {
        MAX_REMITTANCE_PAGE_SIZE
    } else {
        limit
    }
}

/// Reads a page of full `Remittance` records from a list of IDs.
///
/// IDs that no longer resolve to a stored remittance are skipped so a page
/// never contains holes. The returned vector holds at most `limit` records
/// (capped at `MAX_REMITTANCE_PAGE_SIZE`).
fn read_remittance_page(env: &Env, ids: &soroban_sdk::Vec<u64>, offset: u32, limit: u32) -> Vec<Remittance> {
    let mut records: Vec<Remittance> = Vec::new(env);
    let page_size = clamp_page_size(limit);
    if page_size == 0 {
        return records;
    }

    let total = ids.len();
    let mut index = offset;
    while index < total && records.len() < page_size {
        let id = ids.get_unchecked(index);
        if let Ok(remittance) = get_remittance(env, id) {
            records.push_back(remittance);
        }
        index += 1;
    }

    records
}

/// Returns a page of full remittance records created by `sender` (#1853).
///
/// `offset` is a zero-based index into the sender's remittance index and
/// `limit` is clamped to `MAX_REMITTANCE_PAGE_SIZE` (100). This lets a client
/// render a history page with a single RPC simulation instead of N+1 calls.
pub fn get_remittance_records_by_sender(
    env: &Env,
    sender: &Address,
    offset: u32,
    limit: u32,
) -> Vec<Remittance> {
    let ids = get_sender_remittances(env, sender);
    read_remittance_page(env, &ids, offset, limit)
}

/// Returns a page of full remittance records assigned to `agent` (#1853).
///
/// `offset` is a zero-based index into the agent's remittance index and
/// `limit` is clamped to `MAX_REMITTANCE_PAGE_SIZE` (100).
pub fn get_remittance_records_by_agent(
    env: &Env,
    agent: &Address,
    offset: u32,
    limit: u32,
) -> Vec<Remittance> {
    let ids = get_agent_remittances(env, agent);
    read_remittance_page(env, &ids, offset, limit)
}

pub fn remove_agent_from_list(env: &Env, agent: &Address) {
    let list = get_agent_list(env);
    let mut new_list: soroban_sdk::Vec<Address> = soroban_sdk::Vec::new(env);
    for i in 0..list.len() { let e = list.get_unchecked(i); if e != *agent { new_list.push_back(e); } }
    env.storage().instance().set(&DataKey::AgentList, &new_list);
}

/// Sets the abuse cooldown decay rate in basis points (0–10000).
pub fn set_abuse_cooldown_decay_rate_bps(env: &Env, rate_bps: u32) {
    env.storage()
        .instance()
        .set(&DataKey::AbuseCooldownDecayRateBps, &rate_bps);
}

/// Stores an admin nomination.
pub fn set_admin_nomination(env: &Env, nomination: &AdminNomination) {
    env.storage()
        .instance()
        .set(&DataKey::NominatedAdmin, nomination);
}

/// Sets the per-agent daily withdrawal cap.
pub fn set_agent_daily_cap(env: &Env, agent: &Address, cap: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::AgentDailyCap(agent.clone()), &cap);
}

/// Sets the daily volume cap for a corridor (admin only, enforced at call site).
pub fn set_corridor_cap(env: &Env, from_country: &String, to_country: &String, cap: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::CorridorCap(from_country.clone(), to_country.clone()), &cap);
}

/// Sets the dispute window (admin only, enforced at call site).
pub fn set_dispute_window(env: &Env, seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::DisputeWindow, &seconds);
}

pub fn set_min_agent_reputation(env: &Env, threshold: u32) {
    env.storage().instance().set(&DataKey::MinAgentReputation, &threshold);
}

/// Stores the proposed new admin address.
pub fn set_pending_admin(env: &Env, new_admin: &Address) {
    env.storage().instance().set(&DataKey::PendingAdmin, new_admin);
}

/// Stores a recipient hash record for a remittance.
pub fn set_recipient_hash(
    env: &Env,
    remittance_id: u64,
    record: &crate::recipient_verification::RecipientHashRecord,
) {
    env.storage()
        .persistent()
        .set(&DataKey::RecipientHash(remittance_id), record);
}

/// Sets the global remittance auto-expiry window in seconds.
/// A value of 0 disables auto-expiry for newly created remittances.
pub fn set_remittance_expiry_window(env: &Env, seconds: u64) {
    env.storage()
        .instance()
        .set(&DataKey::RemittanceExpiryWindow, &seconds);
}

/// Subtracts `amount` from the in-flight processing volume when a remittance leaves Processing.
pub fn sub_processing_volume(env: &Env, amount: i128) -> Result<(), ContractError> {
    let current = get_total_processing_volume(env);
    let next = current.saturating_sub(amount);
    env.storage()
        .instance()
        .set(&DataKey::TotalProcessingVolume, &next);
    Ok(())
}
pub fn set_pending_admin_with_expiry(env: &Env, new_admin: &Address, expires_at: u64) {
    let admin = get_admin(env).unwrap_or_else(|_| new_admin.clone());
    let nomination = AdminNomination { nominee: new_admin.clone(), expires_at, nominator: admin };
    set_admin_nomination(env, &nomination);
    env.storage().instance().set(&DataKey::PendingAdmin, new_admin);
}

// === Aggregated Configuration View (#1854) ===

/// Snapshot of every admin-tunable parameter, returned by `get_config()`.
///
/// Admin dashboards can render their settings page from a single RPC
/// simulation instead of one call per parameter.
#[contracttype]
#[derive(Clone)]
pub struct ContractConfig {
    /// Contract administrator address.
    pub admin: Address,
    /// USDC (or primary settlement) token contract address.
    pub usdc_token: Address,
    /// Platform fee in basis points.
    pub platform_fee_bps: u32,
    /// Protocol fee in basis points.
    pub protocol_fee_bps: u32,
    /// Treasury address receiving protocol fees.
    pub treasury: Address,
    /// Dispute window in seconds.
    pub dispute_window: u64,
    /// Processing-recovery timeout in seconds.
    pub processing_timeout: u64,
    /// Escrow TTL in seconds (0 = expiry disabled).
    pub escrow_ttl: u64,
    /// Global rate-limit configuration.
    pub rate_limit_config: crate::RateLimitConfig,
    /// Minimum agent reputation required to accept remittances.
    pub min_agent_reputation: u32,
    /// Cooldown period in seconds between settlements per sender.
    pub cooldown_period: u64,
    /// Oracle contract address, if configured.
    pub oracle: Option<Address>,
    /// Oracle staleness window in ledgers, if explicitly configured.
    pub oracle_staleness_window: Option<u32>,
    /// Multi-sig approval threshold.
    pub multisig_threshold: u32,
    /// Multi-sig pending-operation TTL in seconds.
    pub multisig_ttl_seconds: u64,
    /// Governance quorum (minimum approvals).
    pub governance_quorum: u32,
    /// Governance timelock in seconds.
    pub governance_timelock: u64,
    /// Whether the contract is currently paused.
    pub paused: bool,
    /// Maximum batch size for process_expired_remittances.
    pub max_expired_batch_size: u32,
    /// Number of registered admins.
    pub admin_count: u32,
}

/// Reads every admin-tunable parameter into a single `ContractConfig` (#1854).
///
/// Returns `Err(ContractError::NotInitialized)` when the contract has not been
/// initialized (admin or token missing).
pub fn get_contract_config(env: &Env) -> Result<ContractConfig, ContractError> {
    let admin = get_admin(env)?;
    let usdc_token = get_usdc_token(env)?;
    let treasury = get_treasury(env)?;

    Ok(ContractConfig {
        admin,
        usdc_token,
        platform_fee_bps: get_platform_fee_bps(env)?,
        protocol_fee_bps: get_protocol_fee_bps(env),
        treasury,
        dispute_window: get_dispute_window(env),
        processing_timeout: get_processing_recovery_timeout(env),
        escrow_ttl: get_escrow_ttl(env).unwrap_or(0),
        rate_limit_config: crate::rate_limit::get_rate_limit_config(env)?,
        min_agent_reputation: get_min_agent_reputation(env),
        cooldown_period: get_rate_limit_cooldown(env).unwrap_or(0),
        oracle: get_oracle_address(env),
        oracle_staleness_window: get_oracle_staleness_window(env),
        multisig_threshold: get_multisig_threshold(env),
        multisig_ttl_seconds: get_multisig_ttl_seconds(env),
        governance_quorum: get_governance_quorum(env),
        governance_timelock: get_governance_timelock(env),
        paused: is_paused(env),
        max_expired_batch_size: get_max_expired_batch_size(env),
        admin_count: get_admin_count(env),
    })
}
