/**
 * SR-048 — Receipt endpoint authorization.
 *
 * Covers GET /api/remittances/:id/receipt:
 *  ✓ 403 when a non-admin requests another user's receipt
 *  ✓ 200 when a user requests their own receipt
 *  ✓ admin bypass: an admin may download any user's receipt
 *  ✓ 404 when the remittance does not exist
 *  ✓ 401 when no access token is presented
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { createRemittancesRouter } from '../routes/remittances';
import type { Remittance, RemittanceStore } from '../db/remittanceStore';
import { bearer, useTestJwtSecret } from './helpers/authTestUtils';

// The receipt generator pulls in pdfkit, which is not a runtime dependency of
// this package. Stub it so the route's authorization logic is what is under
// test, not PDF rendering.
vi.mock('../services/receiptGenerator', () => ({
  generateReceiptPdf: vi.fn(async () => Buffer.from('%PDF-1.4 test receipt')),
}));

const OWNER_ID = 'user-owner-1';
const OTHER_ID = 'user-other-2';
const ADMIN_ID = 'admin-1';
const REMITTANCE_ID = 'rem-1';

function makeRemittance(overrides: Partial<Remittance> = {}): Remittance {
  return {
    id: REMITTANCE_ID,
    sender_id: OWNER_ID,
    agent_id: 'agent-1',
    amount: 100_000_000,
    fee: 500_000,
    status: 'Completed',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeStore(remittance: Remittance | null): RemittanceStore {
  return {
    getById: vi.fn(async (id: string) => (remittance && remittance.id === id ? remittance : null)),
    create: vi.fn(),
    updateStatus: vi.fn(),
    queryWithCursor: vi.fn(),
  } as unknown as RemittanceStore;
}

function buildApp(store: RemittanceStore): Application {
  const app = express();
  app.use(express.json());
  app.use('/api/remittances', createRemittancesRouter({ remittanceStore: store }));
  return app;
}

describe('GET /api/remittances/:id/receipt — SR-048 authorization', () => {
  beforeEach(() => {
    useTestJwtSecret();
  });

  it('returns 403 when a non-admin requests another user\'s receipt', async () => {
    const app = buildApp(makeStore(makeRemittance()));

    const res = await request(app)
      .get(`/api/remittances/${REMITTANCE_ID}/receipt`)
      .set('authorization', bearer(OTHER_ID, { role: 'user' }));

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('returns 200 when a user requests their own receipt', async () => {
    const app = buildApp(makeStore(makeRemittance()));

    const res = await request(app)
      .get(`/api/remittances/${REMITTANCE_ID}/receipt`)
      .set('authorization', bearer(OWNER_ID, { role: 'user' }));

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain(`receipt-${REMITTANCE_ID}.pdf`);
  });

  it('allows an admin to download any user\'s receipt', async () => {
    const app = buildApp(makeStore(makeRemittance()));

    const res = await request(app)
      .get(`/api/remittances/${REMITTANCE_ID}/receipt`)
      .set('authorization', bearer(ADMIN_ID, { role: 'admin' }));

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
  });

  it('returns 404 when the remittance does not exist', async () => {
    const app = buildApp(makeStore(null));

    const res = await request(app)
      .get('/api/remittances/does-not-exist/receipt')
      .set('authorization', bearer(OWNER_ID, { role: 'user' }));

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('returns 401 when no access token is presented', async () => {
    const app = buildApp(makeStore(makeRemittance()));

    const res = await request(app).get(`/api/remittances/${REMITTANCE_ID}/receipt`);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});
