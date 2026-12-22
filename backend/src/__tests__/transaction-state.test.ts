import { describe, it, expect, vi } from 'vitest';
import {
  TransactionStateManager,
  TransactionStatus,
  TransactionKind,
} from '../transaction-state';

// ── DB mock factory ────────────────────────────────────────────────────────────

function makePool() {
  return {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: vi.fn(),
  };
}

function makeManager() {
  return new TransactionStateManager(makePool() as any);
}

// ── validateTransition: deposits ───────────────────────────────────────────────

describe('TransactionStateManager.validateTransition (deposit)', () => {
  const manager = makeManager();

  const validDepositTransitions: [TransactionStatus, TransactionStatus][] = [
    ['pending_user_transfer_start', 'pending_anchor'],
    ['pending_user_transfer_start', 'expired'],
    ['pending_user_transfer_start', 'error'],
    ['pending_anchor', 'pending_stellar'],
    ['pending_anchor', 'pending_trust'],
    ['pending_anchor', 'pending_user'],
    ['pending_anchor', 'error'],
    ['pending_stellar', 'completed'],
    ['pending_stellar', 'error'],
    ['pending_trust', 'pending_user'],
    ['pending_trust', 'error'],
    ['pending_user', 'completed'],
    ['pending_user', 'error'],
    ['pending_external', 'completed'],
    ['pending_external', 'error'],
  ];

  it.each(validDepositTransitions)(
    'allows %s → %s',
    (from, to) => {
      expect(manager.validateTransition(from, to, 'deposit')).toBe(true);
    }
  );

  const invalidDepositTransitions: [TransactionStatus, TransactionStatus][] = [
    ['pending_user_transfer_start', 'completed'],
    ['pending_user_transfer_start', 'pending_stellar'],
    ['pending_anchor', 'completed'],
    ['pending_anchor', 'refunded'],
    ['pending_stellar', 'pending_anchor'],
    ['pending_trust', 'completed'],
    ['pending_user', 'pending_anchor'],
    ['pending_external', 'pending_anchor'],
    ['completed', 'pending_anchor'],
    ['completed', 'error'],
    ['refunded', 'completed'],
    ['expired', 'pending_anchor'],
    ['error', 'completed'],
    ['error', 'pending_anchor'],
  ];

  it.each(invalidDepositTransitions)(
    'rejects %s → %s',
    (from, to) => {
      expect(manager.validateTransition(from, to, 'deposit')).toBe(false);
    }
  );

  it('allows error recovery: error → refunded', () => {
    expect(manager.validateTransition('error', 'refunded', 'deposit')).toBe(true);
  });

  it('rejects self-transitions', () => {
    expect(manager.validateTransition('pending_anchor', 'pending_anchor', 'deposit')).toBe(false);
    expect(manager.validateTransition('completed', 'completed', 'deposit')).toBe(false);
  });
});

// ── validateTransition: withdrawals ────────────────────────────────────────────

describe('TransactionStateManager.validateTransition (withdrawal)', () => {
  const manager = makeManager();

  const validWithdrawalTransitions: [TransactionStatus, TransactionStatus][] = [
    ['pending_user_transfer_start', 'pending_anchor'],
    ['pending_user_transfer_start', 'expired'],
    ['pending_user_transfer_start', 'error'],
    ['pending_anchor', 'pending_external'],
    ['pending_anchor', 'pending_stellar'],
    ['pending_anchor', 'error'],
    ['pending_external', 'completed'],
    ['pending_external', 'error'],
    ['pending_stellar', 'completed'],
    ['pending_stellar', 'error'],
  ];

  it.each(validWithdrawalTransitions)(
    'allows %s → %s',
    (from, to) => {
      expect(manager.validateTransition(from, to, 'withdrawal')).toBe(true);
    }
  );

  const invalidWithdrawalTransitions: [TransactionStatus, TransactionStatus][] = [
    ['pending_user_transfer_start', 'completed'],
    ['pending_anchor', 'completed'],
    ['pending_anchor', 'pending_trust'],
    ['pending_anchor', 'pending_user'],
    ['pending_external', 'pending_anchor'],
    ['pending_stellar', 'pending_anchor'],
    ['pending_trust', 'pending_user'],
    ['pending_user', 'completed'],
    ['completed', 'pending_anchor'],
    ['completed', 'error'],
    ['refunded', 'completed'],
    ['expired', 'pending_anchor'],
    ['error', 'completed'],
  ];

  it.each(invalidWithdrawalTransitions)(
    'rejects %s → %s',
    (from, to) => {
      expect(manager.validateTransition(from, to, 'withdrawal')).toBe(false);
    }
  );

  it('allows error recovery: error → refunded', () => {
    expect(manager.validateTransition('error', 'refunded', 'withdrawal')).toBe(true);
  });

  it('rejects self-transitions', () => {
    expect(manager.validateTransition('pending_anchor', 'pending_anchor', 'withdrawal')).toBe(false);
    expect(manager.validateTransition('completed', 'completed', 'withdrawal')).toBe(false);
  });
});

// ── validateTransition: kind isolation ─────────────────────────────────────────

describe('TransactionStateManager.validateTransition (kind isolation)', () => {
  const manager = makeManager();

  it('treats deposit-only transitions as invalid for withdrawals', () => {
    expect(manager.validateTransition('pending_anchor', 'pending_trust', 'deposit')).toBe(true);
    expect(manager.validateTransition('pending_anchor', 'pending_trust', 'withdrawal')).toBe(false);
  });

  it('treats withdrawal-only transitions as invalid for deposits', () => {
    expect(manager.validateTransition('pending_anchor', 'pending_external', 'withdrawal')).toBe(true);
    expect(manager.validateTransition('pending_anchor', 'pending_external', 'deposit')).toBe(false);
  });

  it('returns false for an unknown kind', () => {
    expect(
      manager.validateTransition('pending_anchor', 'completed', 'unknown' as TransactionKind)
    ).toBe(false);
  });
});
