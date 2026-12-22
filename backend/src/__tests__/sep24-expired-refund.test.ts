import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Pool } from 'pg';
import { Sep24Service } from '../sep24-service';

// ── Hoisted state ─────────────────────────────────────────────────────────────
const { sep24Rows, resetSep24Rows, cancelRemittanceOnChain, dispatch } = vi.hoisted(() => {
  const sep24Rows = new Map<string, Record<string, unknown>>();
  const resetSep24Rows = () => sep24Rows.clear();
  const cancelRemittanceOnChain = vi.fn();
  const dispatch = vi.fn();
  return { sep24Rows, resetSep24Rows, cancelRemittanceOnChain, dispatch };
});

vi.mock('../database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../database')>();
  return {
    ...actual,
    getAnchorKycConfigs: vi.fn().mockResolvedValue([
      { anchor_id: 'anchor_test', kyc_server_url: 'http://localhost:0/sep24' },
    ]),
    saveSep24Transaction: vi.fn(async (record: Record<string, unknown>) => {
      sep24Rows.set(String(record.transaction_id), {
        created_at: new Date(),
        ...sep24Rows.get(String(record.transaction_id)),
        ...record,
      });
    }),
    getSep24Transaction: vi.fn(async (id: string) => sep24Rows.get(id) ?? null),
    getSep24TransactionById: vi.fn(async (id: string) => sep24Rows.get(id) ?? null),
    getPendingSep24Transactions: vi.fn(async (anchorId: string) =>
      [...sep24Rows.values()].filter(
        (r) =>
          r.anchor_id === anchorId &&
          !['completed', 'refunded', 'expired', 'error'].includes(String(r.status))
      )
    ),
    updateSep24TransactionStatus: vi.fn(
      async (
        id: string,
        status: string,
        amountIn?: string,
        amountOut?: string,
        amountFee?: string
      ) => {
        const prev = sep24Rows.get(id);
        if (!prev) return;
        sep24Rows.set(id, {
          ...prev,
          status,
          amount_in: amountIn ?? prev.amount_in,
          amount_out: amountOut ?? prev.amount_out,
          amount_fee: amountFee ?? prev.amount_fee,
        });
      }
    ),
  };
});

vi.mock('../stellar', () => ({
  cancelRemittanceOnChain,
}));

vi.mock('../webhooks/dispatcher', () => ({
  WebhookDispatcher: vi.fn().mockImplementation(() => ({ dispatch })),
}));

vi.mock('../webhooks/store', () => ({
  PostgresWebhookStore: vi.fn().mockImplementation(() => ({})),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

/** In-memory stand-in for the refund-attempt / notification / manual-review tables. */
function createMockPool() {
  const refundAttempts: Array<{ transaction_id: string; attempt_number: number }> = [];
  const notifications: Array<{ transaction_id: string; event: string }> = [];
  const manualReviews: Array<{ transaction_id: string; refund_amount: string }> = [];

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT COUNT(*) FROM sep24_refund_attempts')) {
      const count = refundAttempts.filter((r) => r.transaction_id === params[0]).length;
      return { rows: [{ count: String(count) }] };
    }
    if (sql.includes('INSERT INTO sep24_refund_attempts')) {
      refundAttempts.push({
        transaction_id: String(params[0]),
        attempt_number: Number(params[1]),
      });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO user_notifications')) {
      notifications.push({
        transaction_id: String(params[1]),
        event: String(params[2]),
      });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO sep24_manual_reviews')) {
      manualReviews.push({
        transaction_id: String(params[1]),
        refund_amount: String(params[5]),
      });
      return { rows: [] };
    }
    if (sql.includes('SELECT preferred_locale FROM user_profiles')) {
      return { rows: [{ preferred_locale: 'en' }] };
    }
    return { rows: [] };
  });

  return {
    pool: { query } as unknown as Pool,
    query,
    refundAttempts,
    notifications,
    manualReviews,
  };
}

function seedTransaction(overrides: Record<string, unknown> = {}) {
  const record = {
    transaction_id: 'txn-1',
    anchor_id: 'anchor_test',
    direction: 'deposit',
    status: 'pending_anchor',
    asset_code: 'USDC',
    amount: '100.00',
    amount_in: '100.00',
    user_id: 'user-1',
    external_transaction_id: '42',
    created_at: new Date(Date.now() - 60 * 60 * 1000), // 60 min ago → past timeout
    ...overrides,
  };
  sep24Rows.set(String(record.transaction_id), record);
  return record;
}

const notificationEvents = (notifications: Array<{ event: string }>) =>
  notifications.map((n) => n.event);

describe('SEP-24 expired refund lifecycle', () => {
  let service: Sep24Service;
  let mock: ReturnType<typeof createMockPool>;

  beforeEach(async () => {
    resetSep24Rows();
    cancelRemittanceOnChain.mockReset().mockResolvedValue(undefined);
    dispatch.mockReset().mockResolvedValue({ success: 1, failed: 0 });

    mock = createMockPool();
    service = new Sep24Service(mock.pool);

    process.env.SEP24_ENABLED_ANCHOR_TEST = 'true';
    process.env.SEP24_SERVER_ANCHOR_TEST = 'http://localhost:0/sep24';
    process.env.SEP24_POLL_INTERVAL_ANCHOR_TEST = '1';
    process.env.SEP24_TIMEOUT_ANCHOR_TEST = '30';

    await service.initialize();
  });

  afterEach(() => {
    resetSep24Rows();
    vi.clearAllMocks();
  });

  it('runs the full lifecycle: initiated → expired → refund_requested → refunded', async () => {
    seedTransaction();

    await service.pollAllTransactions();

    expect(cancelRemittanceOnChain).toHaveBeenCalledWith(42);
    expect(sep24Rows.get('txn-1')?.status).toBe('refunded');

    const events = notificationEvents(mock.notifications);
    expect(events).toContain('sep24.expired');
    expect(events).toContain('sep24.refund_requested');
    expect(events).toContain('sep24.refunded');
    expect(events.indexOf('sep24.expired')).toBeLessThan(events.indexOf('sep24.refund_requested'));
    expect(events.indexOf('sep24.refund_requested')).toBeLessThan(events.indexOf('sep24.refunded'));

    expect(dispatch).toHaveBeenCalledWith(
      'sep24.expired_refund',
      expect.objectContaining({ event: 'sep24.expired_refund' })
    );
  });

  it('refunds the actual received amount for a partial deposit and notifies partial_deposit', async () => {
    seedTransaction({ amount: '100.00', amount_in: '60.00' });

    await service.pollAllTransactions();

    expect(sep24Rows.get('txn-1')?.status).toBe('refunded');
    expect(sep24Rows.get('txn-1')?.amount_in).toBe('60.00');
    expect(notificationEvents(mock.notifications)).toContain('sep24.partial_deposit');
  });

  it('does not emit partial_deposit when the full quoted amount was received', async () => {
    seedTransaction({ amount: '100.00', amount_in: '100.00' });

    await service.pollAllTransactions();

    expect(sep24Rows.get('txn-1')?.status).toBe('refunded');
    expect(notificationEvents(mock.notifications)).not.toContain('sep24.partial_deposit');
  });

  it('does not re-trigger a refund for an already-refunded transaction', async () => {
    seedTransaction({ status: 'refunded' });

    await service.pollAllTransactions();

    expect(cancelRemittanceOnChain).not.toHaveBeenCalled();
    expect(mock.notifications).toHaveLength(0);
  });

  it('does not re-trigger a refund once escalated (MAX_REFUND_RETRIES attempts recorded)', async () => {
    seedTransaction();
    for (let i = 1; i <= 3; i++) {
      mock.refundAttempts.push({ transaction_id: 'txn-1', attempt_number: i });
    }

    await service.pollAllTransactions();

    expect(cancelRemittanceOnChain).not.toHaveBeenCalled();
    expect(sep24Rows.get('txn-1')?.status).toBe('pending_anchor');
  });

  it('produces only one refund when two polls run concurrently (status guard)', async () => {
    seedTransaction();

    await Promise.all([service.pollAllTransactions(), service.pollAllTransactions()]);

    expect(cancelRemittanceOnChain).toHaveBeenCalledTimes(1);
    expect(sep24Rows.get('txn-1')?.status).toBe('refunded');
  });

  it('still marks the transaction refunded when cancel_remittance succeeds on retry', async () => {
    seedTransaction();
    cancelRemittanceOnChain
      .mockRejectedValueOnce(new Error('rpc timeout'))
      .mockResolvedValueOnce(undefined);

    await service.pollAllTransactions();

    expect(cancelRemittanceOnChain).toHaveBeenCalledTimes(2);
    expect(sep24Rows.get('txn-1')?.status).toBe('refunded');
    expect(mock.manualReviews).toHaveLength(0);
  });
});
