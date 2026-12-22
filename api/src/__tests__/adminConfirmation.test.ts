/**
 * SR-058 — Admin Confirmation Flow
 *
 * Tests for `AdminConfirmationService` and the `/api/admin/actions` routes.
 *
 * Acceptance criteria verified here:
 *  ✓ Self-confirmation rejection: the initiating admin cannot confirm their own action.
 *  ✓ A different admin can confirm a pending action.
 *  ✓ Expired actions cannot be confirmed.
 *  ✓ Only admins can initiate actions.
 *  ✓ Only admins can confirm actions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { AdminConfirmationService, PendingAdminAction } from '../admin-confirmation';
import { createAdminRouter } from '../routes/admin';
import { resetTokenStore } from '../services/tokenStore';
import { bearer, useTestJwtSecret } from './helpers/authTestUtils';

// ── Helpers ──────────────────────────────────────────────────────────────────

const INITIATOR_ID = 'admin-initiator';
const CONFIRMER_ID = 'admin-confirmer';
const USER_ID = 'regular-user';

function makeAction(overrides: Partial<PendingAdminAction> = {}): PendingAdminAction {
  const now = new Date();
  return {
    id: 'action-1',
    operation: 'withdraw_fees',
    initiated_by: INITIATOR_ID,
    params: {},
    expires_at: new Date(now.getTime() + 60 * 60 * 1000),
    confirmed_by: null,
    confirmed_at: null,
    created_at: now,
    ...overrides,
  };
}

/** Minimal in-memory pool double for AdminConfirmationService. */
function makePool(rows: PendingAdminAction[] = []) {
  const store = new Map<string, PendingAdminAction>(rows.map((r) => [r.id, r]));
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO pending_admin_actions')) {
      const [operation, initiatedBy, paramsJson, expiresAt] = params as [
        PendingAdminAction['operation'],
        string,
        string,
        Date,
      ];
      const row = makeAction({
        id: `action-${store.size + 1}`,
        operation,
        initiated_by: initiatedBy,
        params: JSON.parse(paramsJson) as Record<string, unknown>,
        expires_at: expiresAt,
      });
      store.set(row.id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('UPDATE pending_admin_actions')) {
      const [confirmedBy, id] = params as [string, string];
      const row = store.get(id);
      if (!row) return { rows: [], rowCount: 0 };
      const updated: PendingAdminAction = {
        ...row,
        confirmed_by: confirmedBy,
        confirmed_at: new Date(),
      };
      store.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }
    if (sql.includes('SELECT * FROM pending_admin_actions WHERE id')) {
      const [id] = params as [string];
      const row = store.get(id);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('SELECT * FROM pending_admin_actions')) {
      const pending = [...store.values()].filter(
        (r) => r.confirmed_by === null && r.expires_at > new Date(),
      );
      return { rows: pending, rowCount: pending.length };
    }
    return { rows: [], rowCount: 0 };
  });
  return { query } as unknown as { query: typeof query };
}

function buildApp(pool: ReturnType<typeof makePool>): Application {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(pool as never));
  return app;
}

// ── Suite setup ──────────────────────────────────────────────────────────────

beforeEach(() => {
  resetTokenStore();
  useTestJwtSecret();
});

// ── AdminConfirmationService ─────────────────────────────────────────────────

describe('AdminConfirmationService', () => {
  it('rejects self-confirmation by the initiating admin', async () => {
    const pool = makePool([makeAction()]);
    const svc = new AdminConfirmationService(pool as never);

    await expect(svc.confirm('action-1', INITIATOR_ID)).rejects.toThrow(
      /cannot confirm their own action/i,
    );
  });

  it('allows confirmation by a different admin', async () => {
    const pool = makePool([makeAction()]);
    const svc = new AdminConfirmationService(pool as never);

    const confirmed = await svc.confirm('action-1', CONFIRMER_ID);
    expect(confirmed.confirmed_by).toBe(CONFIRMER_ID);
    expect(confirmed.confirmed_at).toBeInstanceOf(Date);
  });

  it('rejects confirmation of an expired action', async () => {
    const pool = makePool([
      makeAction({ expires_at: new Date(Date.now() - 60 * 1000) }),
    ]);
    const svc = new AdminConfirmationService(pool as never);

    await expect(svc.confirm('action-1', CONFIRMER_ID)).rejects.toThrow(/expired/i);
  });

  it('rejects confirmation of an already-confirmed action', async () => {
    const pool = makePool([
      makeAction({ confirmed_by: CONFIRMER_ID, confirmed_at: new Date() }),
    ]);
    const svc = new AdminConfirmationService(pool as never);

    await expect(svc.confirm('action-1', 'admin-third')).rejects.toThrow(/already confirmed/i);
  });

  it('rejects confirmation of an unknown action', async () => {
    const pool = makePool([]);
    const svc = new AdminConfirmationService(pool as never);

    await expect(svc.confirm('missing', CONFIRMER_ID)).rejects.toThrow(/not found/i);
  });

  it('initiates an action with a one-hour expiry', async () => {
    const pool = makePool([]);
    const svc = new AdminConfirmationService(pool as never);

    const before = Date.now();
    const action = await svc.initiate('update_fee', INITIATOR_ID, { fee: 10 });
    expect(action.operation).toBe('update_fee');
    expect(action.initiated_by).toBe(INITIATOR_ID);
    expect(action.params).toEqual({ fee: 10 });
    expect(action.expires_at.getTime()).toBeGreaterThan(before + 59 * 60 * 1000);
  });

  it('verify returns null for unconfirmed, expired, or unknown actions', async () => {
    const pool = makePool([
      makeAction({ id: 'unconfirmed' }),
      makeAction({
        id: 'expired',
        confirmed_by: CONFIRMER_ID,
        confirmed_at: new Date(),
        expires_at: new Date(Date.now() - 1000),
      }),
      makeAction({ id: 'valid', confirmed_by: CONFIRMER_ID, confirmed_at: new Date() }),
    ]);
    const svc = new AdminConfirmationService(pool as never);

    expect(await svc.verify('unconfirmed')).toBeNull();
    expect(await svc.verify('expired')).toBeNull();
    expect(await svc.verify('unknown')).toBeNull();
    expect((await svc.verify('valid'))?.id).toBe('valid');
  });
});

// ── Routes: admin-only access ────────────────────────────────────────────────

describe('POST /api/admin/actions', () => {
  it('rejects unauthenticated callers with 401', async () => {
    const app = buildApp(makePool());
    const res = await request(app)
      .post('/api/admin/actions')
      .send({ operation: 'withdraw_fees', params: {} });
    expect(res.status).toBe(401);
  });

  it('rejects non-admin callers with 403', async () => {
    const app = buildApp(makePool());
    const res = await request(app)
      .post('/api/admin/actions')
      .set('authorization', bearer(USER_ID, { role: 'user' }))
      .send({ operation: 'withdraw_fees', params: {} });
    expect(res.status).toBe(403);
  });

  it('allows an admin to initiate an action', async () => {
    const app = buildApp(makePool());
    const res = await request(app)
      .post('/api/admin/actions')
      .set('authorization', bearer(INITIATOR_ID, { role: 'admin' }))
      .send({ operation: 'withdraw_fees', params: { amount: 5 } });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.initiated_by).toBe(INITIATOR_ID);
  });

  it('rejects an invalid operation with 400', async () => {
    const app = buildApp(makePool());
    const res = await request(app)
      .post('/api/admin/actions')
      .set('authorization', bearer(INITIATOR_ID, { role: 'admin' }))
      .send({ operation: 'not_a_real_op', params: {} });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_OPERATION');
  });
});

describe('POST /api/admin/actions/:id/confirm', () => {
  it('rejects non-admin callers with 403', async () => {
    const app = buildApp(makePool([makeAction()]));
    const res = await request(app)
      .post('/api/admin/actions/action-1/confirm')
      .set('authorization', bearer(USER_ID, { role: 'user' }));
    expect(res.status).toBe(403);
  });

  it('rejects self-confirmation with 409', async () => {
    const app = buildApp(makePool([makeAction()]));
    const res = await request(app)
      .post('/api/admin/actions/action-1/confirm')
      .set('authorization', bearer(INITIATOR_ID, { role: 'admin' }));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFIRM_FAILED');
  });

  it('rejects confirmation of an expired action with 409', async () => {
    const app = buildApp(
      makePool([makeAction({ expires_at: new Date(Date.now() - 60 * 1000) })]),
    );
    const res = await request(app)
      .post('/api/admin/actions/action-1/confirm')
      .set('authorization', bearer(CONFIRMER_ID, { role: 'admin' }));
    expect(res.status).toBe(409);
  });

  it('allows a different admin to confirm the action', async () => {
    const app = buildApp(makePool([makeAction()]));
    const res = await request(app)
      .post('/api/admin/actions/action-1/confirm')
      .set('authorization', bearer(CONFIRMER_ID, { role: 'admin' }));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.confirmed_by).toBe(CONFIRMER_ID);
  });

  it('returns 404 for an unknown action', async () => {
    const app = buildApp(makePool([]));
    const res = await request(app)
      .post('/api/admin/actions/missing/confirm')
      .set('authorization', bearer(CONFIRMER_ID, { role: 'admin' }));
    expect(res.status).toBe(404);
  });
});
