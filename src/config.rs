//! Centralized configuration constants for the SwiftRemit contract.
//!
//! This module defines all contract-wide constants to ensure consistency
//! and prevent duplicate definitions. All magic numbers should be defined
//! here with clear documentation.

/// Number of ledgers to extend a remittance's persistent storage TTL when it
/// transitions from Pending to Processing (#624).
///
/// At a 5-second ledger time this equals approximately 7 days, giving agents
/// a reasonable window to complete the off-chain fiat payout before the
/// escrow record would otherwise expire.
pub const PROCESSING_WINDOW_LEDGERS: u32 = 120_960; // ~7 days at 5s/ledger

/// Minimum permitted value for the processing recovery timeout (#1834).
///
/// One hour, in seconds. `set_processing_timeout` rejects anything smaller so
/// an admin cannot make the recovery window so short that a sender can claw
/// back escrow while an agent is still mid-payout.
pub const MIN_PROCESSING_TIMEOUT_SECONDS: u64 = 60 * 60;

/// Maximum permitted value for the processing recovery timeout (#1834).
///
/// Thirty days, in seconds. Bounds the timeout so `entered_processing_at +
/// timeout` can never overflow and the recovery window stays meaningful.
pub const MAX_PROCESSING_TIMEOUT_SECONDS: u64 = 30 * 24 * 60 * 60;

// ============================================================================
// Batch Processing Limits
// ============================================================================

/// Maximum number of remittances that can be settled in a single batch operation.
///
/// This limit prevents excessive resource consumption during batch settlement
/// operations. Used by batch settlement functions to validate input size.
pub const MAX_BATCH_SIZE: u32 = 100;

/// Maximum number of expired remittances that can be processed in a single batch.
///
/// This limit prevents excessive resource consumption during expired remittance
/// cleanup operations. Set lower than MAX_BATCH_SIZE due to additional processing
/// overhead for expiry checks and refunds.
pub const MAX_EXPIRED_BATCH_SIZE: u32 = 50;

/// Maximum number of items that can be exported/imported in a single migration batch.
///
/// This limit prevents excessive resource consumption during contract migration
/// operations. Used by migration export/import functions to validate batch size.
pub const MAX_MIGRATION_BATCH_SIZE: u32 = 100;

/// Maximum number of remittances that can be netted in a single compute_net_settlements call.
///
/// This limit prevents DoS attacks via large remittance batches that could cause
/// excessive gas consumption or ledger timeouts.
pub const MAX_NETTING_BATCH_SIZE: u32 = 50;

/// Maximum number of KYC approval entries that can be processed in a single
/// `batch_set_kyc_approved` call.
///
/// This limit prevents excessive resource consumption during bulk KYC updates.
/// Each entry emits its own event, so the cap also bounds the number of events
/// produced by a single transaction.
pub const MAX_KYC_BATCH_SIZE: u32 = 100;

/// Maximum size of timestamp vector in rate limiting sliding window.
///
/// Caps the Vec size to prevent unbounded growth and O(n²) pruning behavior
/// during high-activity periods. Timestamps older than the window are pruned
/// in a single pass using retain-style filtering.
///
/// **Constraint**: must always be strictly greater than the largest per-window
/// request limit (`MAX_QUERIES_PER_WINDOW`). If this invariant is violated the
/// sliding-window cap would prune entries that are still inside the rate-limit
/// window, silently lowering the effective limit below its configured value.
/// The compile-time assertion below enforces this.
pub const MAX_VEC_SIZE: usize = 1000;

// Ensure the cap never silently reduces the effective rate limit.
const _: () = assert!(
    MAX_VEC_SIZE > MAX_QUERIES_PER_WINDOW as usize,
    "MAX_VEC_SIZE must be strictly greater than MAX_QUERIES_PER_WINDOW to avoid silent data loss in the sliding-window rate limiter",
);

// ============================================================================
// Fee Calculation Constants
// ============================================================================

/// Maximum allowed fee in basis points (100% = 10000 bps).
///
/// This limit prevents accidentally setting fees above 100%.
/// Used in initialize() and update_fee() for validation.
/// - 1 bps = 0.01%
/// - 100 bps = 1%
/// - 10000 bps = 100%
pub const MAX_FEE_BPS: u32 = 10000;

/// Minimum fee charged per transaction, in stroops.
///
/// Prevents integer-division truncation from producing a zero fee for very
/// small amounts (e.g. amount < 400 stroops at 250 bps).
pub const MIN_FEE: i128 = 1;

/// Divisor for converting basis points to actual fee amounts.
///
/// Formula: fee_amount = amount * fee_bps / FEE_DIVISOR
/// Used in fee calculation functions throughout the contract.
/// - Value: 10000 (basis points scale)
pub const FEE_DIVISOR: i128 = 10000;

// ============================================================================
// Rate Limiting Configuration
// ============================================================================

/// Default maximum number of requests allowed per rate limit window.
///
/// Used during rate limit initialization to set the default request limit.
/// Can be updated by admin via update_rate_limit().
pub const DEFAULT_RATE_LIMIT_MAX_REQUESTS: u32 = 100;

/// Default rate limit window duration in seconds.
///
/// Used during rate limit initialization to set the default time window.
/// Can be updated by admin via update_rate_limit().
/// - Value: 60 seconds (1 minute)
pub const DEFAULT_RATE_LIMIT_WINDOW_SECONDS: u64 = 60;

/// Maximum permitted rate limit window duration in seconds (1 day).
///
/// `update_rate_limit_config` rejects any `window_seconds` above this value
/// with `ContractError::InvalidRateLimitConfig`.
pub const MAX_RATE_LIMIT_WINDOW_SECONDS: u64 = 86_400;

// ── Abuse-protection sliding-window constants ────────────────────────────────

/// Sliding-window duration used by abuse_protection rate limiting (seconds).
pub const RATE_LIMIT_WINDOW_SECONDS: u64 = 60;

/// Maximum number of transfer actions allowed per sliding window.
pub const MAX_TRANSFERS_PER_WINDOW: u32 = 10;

/// Maximum number of cancellation actions allowed per sliding window.
pub const MAX_CANCELLATIONS_PER_WINDOW: u32 = 5;

/// Maximum number of query actions allowed per sliding window.
pub const MAX_QUERIES_PER_WINDOW: u32 = 100;

/// Minimum seconds that must elapse between consecutive transfer/settlement actions.
pub const TRANSFER_COOLDOWN_SECONDS: u64 = 5;

// ============================================================================
// Daily Send Limits
// ============================================================================

/// Daily send limit rolling window duration in seconds.
///
/// Used to enforce daily sending limits per user. Transactions within this
/// window are counted toward the daily limit.
/// - Value: 86400 seconds (24 hours)
pub const DAILY_LIMIT_WINDOW_SECONDS: u64 = 24 * 60 * 60;

/// Default currency code for daily send limits.
///
/// Used when no specific currency is provided for daily limit checks.
/// - Value: "USDC" (USD Coin)
pub const DEFAULT_DAILY_LIMIT_CURRENCY: &str = "USDC";

/// Default country code for daily send limits.
///
/// Used when no specific country is provided for daily limit checks.
/// - Value: "GLOBAL" (applies to all countries)
pub const DEFAULT_DAILY_LIMIT_COUNTRY: &str = "GLOBAL";

/// Rolling sender volume window for discount tiers.
///
/// Used to calculate high-volume sender fee discounts in a 30-day window.
pub const SENDER_VOLUME_DISCOUNT_WINDOW_SECONDS: u64 = 30 * 24 * 60 * 60;

/// Bucket duration for sender volume aggregation.
///
/// Aggregates transaction volume into daily buckets to keep storage efficient
/// while providing a rolling 30-day view.
pub const SENDER_VOLUME_DISCOUNT_BUCKET_SECONDS: u64 = 24 * 60 * 60;

/// High-volume sender threshold for discounted fees.
///
/// Senders whose 30-day volume meets or exceeds this threshold pay the
/// discounted fee tier instead of the default platform fee.
pub const SENDER_VOLUME_TIER_THRESHOLD_10K: i128 = 10_000;

/// Discounted fee basis points for senders above the high-volume threshold.
///
/// This is the fee applied when the sender reaches the 30-day volume threshold.
pub const SENDER_VOLUME_TIER_FEE_BPS_10K: u32 = 150;

// ============================================================================
// Storage and Event Schema
// ============================================================================

/// Schema version for event structures.
///
/// Used to track event format versions for forward compatibility.
/// Increment when making breaking changes to event structures.
pub const SCHEMA_VERSION: u32 = 1;

/// Flag indicating a settlement has been executed.
///
/// Used in storage to mark settlements as completed and prevent duplicates.
pub const SETTLEMENT_EXECUTED_FLAG: u32 = 1;

/// Flag indicating a settlement event has been emitted.
///
/// Used in storage to track event emission status.
pub const SETTLEMENT_EVENT_EMITTED_FLAG: u32 = 1 << 1;

// ============================================================================
// Migration Configuration
// ============================================================================

/// Migration snapshot version for forward compatibility.
///
/// Used to track migration snapshot format versions. Increment when making
/// breaking changes to migration data structures.
pub const MIGRATION_SNAPSHOT_VERSION: u32 = 1;

// ============================================================================
// Idempotency TTL (#841)
// ============================================================================

/// Default TTL for idempotency records: 7 days in seconds.
///
/// Records older than this can be removed by `cleanup_expired_idempotency_keys`.
/// The value matches the typical settlement window so that stale deduplication
/// keys do not accumulate in persistent storage indefinitely.
pub const IDEMPOTENCY_TTL_SECONDS: u64 = 7 * 24 * 60 * 60; // 604_800 seconds

// ============================================================================
// Circuit Breaker Cooldown
// ============================================================================

/// Default post-unpause cooldown period in seconds (1 hour).
///
/// During this window after an emergency unpause, per-sender rate limits are
/// halved to throttle traffic and prevent immediate exploitation.
pub const DEFAULT_COOLDOWN_PERIOD_SECONDS: u64 = 3_600;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_batch_size_constants() {
        assert!(MAX_BATCH_SIZE > 0);
        assert!(MAX_EXPIRED_BATCH_SIZE > 0);
        assert!(MAX_MIGRATION_BATCH_SIZE > 0);
        assert!(MAX_EXPIRED_BATCH_SIZE <= MAX_BATCH_SIZE);
        assert!(MAX_KYC_BATCH_SIZE > 0);
        assert!(MAX_KYC_BATCH_SIZE <= MAX_BATCH_SIZE);
    }

    #[test]
    fn test_fee_constants() {
        assert_eq!(MAX_FEE_BPS, 10000);
        assert_eq!(FEE_DIVISOR, 10000);
    }

    #[test]
    fn test_rate_limit_constants() {
        assert!(DEFAULT_RATE_LIMIT_MAX_REQUESTS > 0);
        assert!(DEFAULT_RATE_LIMIT_WINDOW_SECONDS > 0);
    }

    #[test]
    fn test_daily_limit_constants() {
        assert_eq!(DAILY_LIMIT_WINDOW_SECONDS, 86400);
        assert_eq!(DEFAULT_DAILY_LIMIT_CURRENCY, "USDC");
        assert_eq!(DEFAULT_DAILY_LIMIT_COUNTRY, "GLOBAL");
    }

    #[test]
    fn test_schema_version() {
        assert!(SCHEMA_VERSION > 0);
    }

    #[test]
    fn test_settlement_flags() {
        assert_eq!(SETTLEMENT_EXECUTED_FLAG, 1);
        assert_eq!(SETTLEMENT_EVENT_EMITTED_FLAG, 2);
        // Ensure flags don't overlap
        assert_eq!(SETTLEMENT_EXECUTED_FLAG & SETTLEMENT_EVENT_EMITTED_FLAG, 0);
    }
}
