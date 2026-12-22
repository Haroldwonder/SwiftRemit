/**
 * Tests for GET /api/remittances filter behaviour (Issue #882).
 *
 * Covers:
 *   - unfiltered response returns all rows
 *   - status=Pending / status=Completed filtering, 400 on invalid status
 *   - from_date / to_date filtering, 400 on invalid from_date
 *   - min_amount filtering
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';

// ── Mocks ───────────────────────────────────────────────────────────────────

const queryWithCursor = vi.fn();

vi.mock('../db/remittanceStore', () => ({
  getDefaultRemittanceStore: () => ({ queryWithCursor }),
  PostgresRemittanceStore: class {},
}));

vi.mock('../websocket/types', () => ({}));

vi.mock('../app', () => ({
  createApp: () => {
    const app = express();
    app.use(express.json());
    app.use('/api/remittances', createRemittancesRouter({ remittanceStore: { queryWithCursor } as any }));
    return app;
  },
}));

import { createApp } from '../app';
import { createRemittancesRouter } from '../routes/remittances';
import { bearer, useTestJwtSecret } from './helpers/authTestUtils';

// ── Fixtures ────────────────────────────────────────────────────────────────

const ROWS = [
  {
    id: 1,
    sender: 'SENDER1',
    agent: 'AGENT1',
    amount: 1000,
    fee: 10,
    status: 'Pending',
    token: 'USDC',
    created_at: '2025-01-10T00:00:00Z',
    updated_at: '2025-01-10T00:00:00Z',
  },
  {
    id: 2,
    sender: 'SENDER2',
    agent: 'AGENT1',
    amount: 5000,
    fee: 50,
    status: 'Completed',
    token: 'USDC',
    created_at: '2025-02-10T00:00:00Z',
    updated_at: '2025-02-10T00:00:00Z',
  },
];

const AUTH = () => bearer('admin-user', { role: 'admin' });

function paginated(items: typeof ROWS) {
  return { items, nextCursor: null, hasMore: false };
}

describe('GET /api/remittances filters (Issue #882)', () => {
  let app: Application;

  beforeEach(() => {
    useTestJwtSecret();
    queryWithCursor.mockReset();
    app = createApp();
  });

  it('returns all rows with no filters', async () => {
    queryWithCursor.mockResolvedValue(paginated(ROWS));

    const res = await request(app).get('/api/remittances').set('Authorization', AUTH());

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect(queryWithCursor).toHaveBeenCalledWith(
      null,
      20,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
  });

  it('filters by status=Pending', async () => {
    queryWithCursor.mockResolvedValue(paginated([ROWS[0]]));

    const res = await request(app)
      .get('/api/remittances?status=Pending')
      .set('Authorization', AUTH());

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].status).toBe('Pending');
    expect(queryWithCursor.mock.calls[0][3]).toBe('Pending');
  });

  it('filters by status=Completed', async () => {
    queryWithCursor.mockResolvedValue(paginated([ROWS[1]]));

    const res = await request(app)
      .get('/api/remittances?status=Completed')
      .set('Authorization', AUTH());

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].status).toBe('Completed');
    expect(queryWithCursor.mock.calls[0][3]).toBe('Completed');
  });

  it('returns 400 for an invalid status', async () => {
    const res = await request(app)
      .get('/api/remittances?status=Bogus')
      .set('Authorization', AUTH());

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('INVALID_STATUS');
    expect(queryWithCursor).not.toHaveBeenCalled();
  });

  it('filters by from_date and to_date', async () => {
    queryWithCursor.mockResolvedValue(paginated(ROWS));

    const res = await request(app)
      .get('/api/remittances?from_date=2025-01-01T00:00:00Z&to_date=2025-03-01T00:00:00Z')
      .set('Authorization', AUTH());

    expect(res.status).toBe(200);
    const [, , , , fromDate, toDate] = queryWithCursor.mock.calls[0];
    expect(fromDate).toBeInstanceOf(Date);
    expect(toDate).toBeInstanceOf(Date);
    expect((fromDate as Date).toISOString()).toBe('2025-01-01T00:00:00.000Z');
    expect((toDate as Date).toISOString()).toBe('2025-03-01T00:00:00.000Z');
  });

  it('returns 400 for an invalid from_date', async () => {
    const res = await request(app)
      .get('/api/remittances?from_date=not-a-date')
      .set('Authorization', AUTH());

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('INVALID_DATE');
    expect(queryWithCursor).not.toHaveBeenCalled();
  });

  it('filters by min_amount', async () => {
    queryWithCursor.mockResolvedValue(paginated([ROWS[1]]));

    const res = await request(app)
      .get('/api/remittances?min_amount=2000')
      .set('Authorization', AUTH());

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(queryWithCursor.mock.calls[0][7]).toBe(2000);
  });
});
