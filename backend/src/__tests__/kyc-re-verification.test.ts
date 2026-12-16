import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockQuery = vi.fn();

vi.mock('../database', () => ({
  pool: {
    query: (...args: any[]) => mockQuery(...args),
  },
  getAnchorKycConfigs: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    put: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
  },
  put: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('../webhooks', () => ({
  webhookStore: {
    getActiveWebhooks: vi.fn().mockResolvedValue([]),
  },
  webhookDispatcher: {
    dispatch: vi.fn().mockResolvedValue(undefined),
  },
}));

import axios from 'axios';
import { getAnchorKycConfigs } from '../database';
import { webhookStore, webhookDispatcher } from '../webhooks';
import { KycExpiryNotifier } from '../kyc-expiry-notifier';
import { KycUpsertService } from '../kyc-upsert-service';
import { createTransferGuard } from '../transfer-guard';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ANCHOR_ID = 'anchor-1';
const USER_ID = 'user-1';
const KYC_SERVER_URL = 'https://anchor.example.com/kyc';
const AUTH_TOKEN = 'secret-token';

const anchorConfig = {
  anchor_id: ANCHOR_ID,
  kyc_server_url: KYC_SERVER_URL,
  auth_token: AUTH_TOKEN,
};

function expiringRow(overrides: Record<string, any> = {}) {
  return {
    id: 'kyc-1',
    user_id: USER_ID,
    anchor_id: ANCHOR_ID,
    status: 'approved',
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function makeRes() {
  const res: any = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  return res;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('KYC re-verification flow (#862)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getAnchorKycConfigs as any).mockResolvedValue([anchorConfig]);
    (webhookStore.getActiveWebhooks as any).mockResolvedValue([
      { id: 'wh-1', url: 'https://hook.example.com', events: ['kyc.expiry_warning'] },
    ]);
    (webhookDispatcher.dispatch as any).mockResolvedValue(undefined);
    (axios.put as any).mockResolvedValue({ status: 200, data: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('KycExpiryNotifier.run()', () => {
    it('dispatches the expiry warning webhook and then calls SEP-12 PUT /customer', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [expiringRow()] });

      const notifier = new KycExpiryNotifier();
      await notifier.run();

      // Webhook dispatched first
      expect(webhookDispatcher.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'kyc.expiry_warning' }),
      );

      // SEP-12 PUT /customer called with account and Bearer auth
      expect(axios.put).toHaveBeenCalledWith(
        `${KYC_SERVER_URL}/customer`,
        { account: USER_ID },
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${AUTH_TOKEN}`,
          }),
        }),
      );

      // Ordering: webhook before SEP-12 call
      const dispatchOrder = (webhookDispatcher.dispatch as any).mock.invocationCallOrder[0];
      const putOrder = (axios.put as any).mock.invocationCallOrder[0];
      expect(dispatchOrder).toBeLessThan(putOrder);
    });

    it('sets status to re_verification_pending in DB after the SEP-12 call', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [expiringRow()] }) // select expiring
        .mockResolvedValueOnce({ rows: [] }); // update

      const notifier = new KycExpiryNotifier();
      await notifier.run();

      const updateCall = mockQuery.mock.calls.find(
        (call) =>
          typeof call[0] === 'string' &&
          /UPDATE/i.test(call[0]) &&
          /re_verification_pending/i.test(call[0]),
      );
      expect(updateCall).toBeDefined();
      expect(updateCall![1]).toEqual(
        expect.arrayContaining([USER_ID, ANCHOR_ID]),
      );

      // Update happens after SEP-12 call
      const putOrder = (axios.put as any).mock.invocationCallOrder[0];
      const updateOrder = mockQuery.mock.invocationCallOrder[
        mockQuery.mock.calls.indexOf(updateCall!)
      ];
      expect(putOrder).toBeLessThan(updateOrder);
    });

    it('does not throw if the SEP-12 call fails and does not set re_verification_pending', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [expiringRow()] });
      (axios.put as any).mockRejectedValueOnce(new Error('SEP-12 unavailable'));

      const notifier = new KycExpiryNotifier();
      await expect(notifier.run()).resolves.toBeUndefined();

      const updateCall = mockQuery.mock.calls.find(
        (call) =>
          typeof call[0] === 'string' &&
          /UPDATE/i.test(call[0]) &&
          /re_verification_pending/i.test(call[0]),
      );
      expect(updateCall).toBeUndefined();
    });
  });

  describe('KycUpsertService.getStatusForUser()', () => {
    it('returns pending / can_transfer false / re_verification_pending when an anchor is re_verification_pending', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            anchor_id: ANCHOR_ID,
            status: 're_verification_pending',
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          },
        ],
      });

      const service = new KycUpsertService();
      const result = await service.getStatusForUser(USER_ID);

      expect(result.overall_status).toBe('pending');
      expect(result.can_transfer).toBe(false);
      expect(result.reason).toBe('re_verification_pending');
    });

    it('still blocks with mixed approved + re_verification_pending rows', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            anchor_id: 'anchor-approved',
            status: 'approved',
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          },
          {
            anchor_id: ANCHOR_ID,
            status: 're_verification_pending',
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          },
        ],
      });

      const service = new KycUpsertService();
      const result = await service.getStatusForUser(USER_ID);

      expect(result.overall_status).toBe('pending');
      expect(result.can_transfer).toBe(false);
      expect(result.reason).toBe('re_verification_pending');
    });
  });

  describe('transfer guard', () => {
    it('returns 403 KYC_RE_VERIFICATION_PENDING when any anchor is re_verification_pending', async () => {
      const kycService = {
        getStatusForUser: vi.fn().mockResolvedValue({
          overall_status: 'pending',
          can_transfer: false,
          reason: 're_verification_pending',
        }),
      } as any;

      const guard = createTransferGuard(kycService);
      const req: any = { user: { id: USER_ID }, body: {} };
      const res = makeRes();
      const next = vi.fn();

      await guard(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'KYC_RE_VERIFICATION_PENDING' }),
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('blocks even when another anchor is approved but one is re_verification_pending', async () => {
      const kycService = {
        getStatusForUser: vi.fn().mockResolvedValue({
          overall_status: 'pending',
          can_transfer: false,
          reason: 're_verification_pending',
          anchors: [
            { anchor_id: 'anchor-approved', status: 'approved' },
            { anchor_id: ANCHOR_ID, status: 're_verification_pending' },
          ],
        }),
      } as any;

      const guard = createTransferGuard(kycService);
      const req: any = { user: { id: USER_ID }, body: {} };
      const res = makeRes();
      const next = vi.fn();

      await guard(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'KYC_RE_VERIFICATION_PENDING' }),
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('resumes transfer (calls next) once the anchor re-approves', async () => {
      const kycService = {
        getStatusForUser: vi.fn().mockResolvedValue({
          overall_status: 'approved',
          can_transfer: true,
          reason: null,
          anchors: [{ anchor_id: ANCHOR_ID, status: 'approved' }],
        }),
      } as any;

      const guard = createTransferGuard(kycService);
      const req: any = { user: { id: USER_ID }, body: {} };
      const res = makeRes();
      const next = vi.fn();

      await guard(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });
});