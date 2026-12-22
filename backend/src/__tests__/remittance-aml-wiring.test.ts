/**
 * SR-112 — inline AML wiring on POST /api/remittance.
 *
 * Asserts that creating a remittance through the live API runs transaction
 * monitoring and travel-rule assessment synchronously, with no manual
 * /api/aml call: a rule-tripping transfer must land an `aml_alerts` row and
 * the same remittance must get a `travel_rule_transfers` row.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// ── in-memory DB stub ───────────────────────────────────────────────────────
const { mockPool, state } = vi.hoisted(() => {
  const state = {
    alerts: [] as any[],
    travelRuleTransfers: [] as any[],
    transactions: [] as any[],
    nextAlertId: 1,
    nextTravelRuleId: 1,
  };

  const mockPool = {
    query: vi.fn(async (sql: string, params: any[] = []) => {
      const s = sql.toUpperCase();

      if (s.includes('INSERT INTO AML_ALERTS')) {
        const row = {
          id: state.nextAlertId++,
          rule_code: params[0],
          severity: params[1],
          subject_type: params[2],
          subject_id: params[3],
          transaction_id: params[4],
          screening_id: params[5],
          details: params[6],
          dedupe_key: params[7],
        };
        state.alerts.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }

      if (s.includes('SELECT ID FROM AML_ALERTS')) {
        const found = state.alerts.find((a) => a.dedupe_key === params[0]);
        return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
      }

      if (s.includes('INSERT INTO TRAVEL_RULE_TRANSFERS')) {
        const row = {
          id: state.nextTravelRuleId++,
          transaction_id: params[0],
          jurisdiction: params[1],
          amount: params[2],
          currency: params[3],
          threshold_applied: params[4],
          required: params[5],
          originator: params[6],
          beneficiary: params[7],
          counterparty_vasp: params[8],
          transmission_status: params[9],
          transmission_error: params[10],
        };
        state.travelRuleTransfers.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }

      if (s.includes('FROM TRAVEL_RULE_THRESHOLDS')) {
        return {
          rows: [{ jurisdiction: 'DEFAULT', threshold_usd: 1000 }],
          rowCount: 1,
        };
      }

      if (s.includes('FROM AML_MONITORING_RULES')) {
        return {
          rows: [
            {
              code: 'VELOCITY_AMOUNT',
              name: 'Velocity by value',
              severity: 'high',
              enabled: true,
              params: { lookback_hours: 24, max_amount: 10_000 },
            },
          ],
          rowCount: 1,
        };
      }

      if (s.includes('FROM TRANSACTIONS') && s.includes('SENDER_ADDRESS')) {
        return { rows: [], rowCount: 0 };
      }

      if (s.includes('FROM SENDER_CORRIDOR_HISTORY')) {
        return { rows: [], rowCount: 0 };
      }

      if (s.includes('FROM COMPLIANCE_THRESHOLDS')) {
        return { rows: [], rowCount: 0 };
      }

      if (s.includes('INSERT INTO TRANSACTIONS')) {
        const row = {
          transaction_id: params[0],
          anchor_id: params[1],
          amount_in: params[2],
          memo: params[3],
          status: 'pending_user_transfer_start',
          created_at: new Date().toISOString(),
        };
        state.transactions.push(row);
        return { rows: [row], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }),
  };

  return { mockPool, state };
});

vi.mock('../database', () => ({
  getPool: () => mockPool,
  getAssetVerification: vi.fn(),
  saveAssetVerification: vi.fn(),
  reportSuspiciousAsset: vi.fn(),
  getVerifiedAssets: vi.fn().mockResolvedValue([]),
  saveFxRate: vi.fn(),
  getFxRate: vi.fn(),
  saveAnchorKycConfig: vi.fn(),
  getUserKycStatus: vi.fn(),
  saveUserKycStatus: vi.fn(),
  saveAssetReport: vi.fn(),
  getActiveWebhookSubscribers: vi.fn().mockResolvedValue([]),
  getPendingWebhookDeliveries: vi.fn().mockResolvedValue([]),
  saveContractEvent: vi.fn().mockResolvedValue(undefined),
  queryContractEvents: vi.fn().mockResolvedValue([]),
  getEnabledAnchors: vi.fn().mockResolvedValue([]),
  getLatestAnchorHealth: vi.fn().mockResolvedValue(null),
}));

vi.mock('../stellar', () => ({
  storeVerificationOnChain: vi.fn(),
  simulateSettlement: vi.fn(),
}));

vi.mock('../metrics', () => ({
  getMetricsService: () => ({ getMetrics: vi.fn().mockResolvedValue('') }),
}));

vi.mock('../fx-rate-cache', () => ({
  getFxRateCache: () => ({ getCurrentRate: vi.fn() }),
}));

vi.mock('../kyc-upsert-service', () => ({
  KycUpsertService: vi.fn().mockImplementation(() => ({
    getStatusForUser: vi.fn(),
  })),
}));

vi.mock('../transfer-guard', () => ({
  createTransferGuard: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../sep24-service', () => ({
  Sep24Service: vi.fn().mockImplementation(() => ({
    initialize: vi.fn(),
    initiateFlow: vi.fn(),
    getTransactionStatus: vi.fn(),
  })),
  Sep24ConfigError: class Sep24ConfigError extends Error {},
  Sep24AnchorError: class Sep24AnchorError extends Error {},
}));

import app from '../api';

const AUTH_HEADER = { 'x-user-id': 'user-aml-test' };

const BASE_BODY = {
  sender: 'GSENDERADDRESS000000000000000000000000000000000000000000',
  agent: 'anchor-test',
  amount: '100.00',
};

beforeEach(() => {
  state.alerts.length = 0;
  state.travelRuleTransfers.length = 0;
  state.transactions.length = 0;
  state.nextAlertId = 1;
  state.nextTravelRuleId = 1;
  vi.clearAllMocks();
});

describe('POST /api/remittance — inline AML monitoring (SR-112)', () => {
  it('raises an aml_alerts row for a rule-tripping transfer with no manual /api/aml call', async () => {
    const res = await request(app)
      .post('/api/remittance')
      .set(AUTH_HEADER)
      .send({ ...BASE_BODY, amount: '25000.00' });

    expect(res.status).toBe(201);
    const remittanceId = res.body.remittance.remittance_id;

    const alert = state.alerts.find((a) => a.transaction_id === remittanceId);
    expect(alert).toBeDefined();
    expect(alert.rule_code).toBe('VELOCITY_AMOUNT');
    expect(alert.subject_id).toBe(BASE_BODY.sender);
  });

  it('records a travel-rule transfer row for the same remittance', async () => {
    const res = await request(app)
      .post('/api/remittance')
      .set(AUTH_HEADER)
      .send({ ...BASE_BODY, amount: '25000.00' });

    expect(res.status).toBe(201);
    const remittanceId = res.body.remittance.remittance_id;

    const travelRule = state.travelRuleTransfers.find(
      (t) => t.transaction_id === remittanceId,
    );
    expect(travelRule).toBeDefined();
    expect(travelRule.required).toBe(true);
    expect(travelRule.transmission_status).toBe('pending');
  });
});
