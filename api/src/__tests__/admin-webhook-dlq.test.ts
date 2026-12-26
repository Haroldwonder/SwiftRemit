import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { Pool } from 'pg';
import { createAdminRouter } from '../routes/admin';

const ADMIN_API_KEY = 'test-admin-key-12345';

function createMockPool(): Pool {
  const client = {
    query: async (sql: string) => {
      if (sql.startsWith('FETCH FORWARD')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release: () => {},
  };

  return {
    query: async () => ({ rows: [] }),
    connect: async () => client,
  } as unknown as Pool;
}

describe('Admin remittances CSV export date range validation', () => {
  let app: Application;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_API_KEY;
    delete process.env.CSV_EXPORT_MAX_RANGE_DAYS;

    app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRouter(createMockPool()));
  });

  afterEach(() => {
    delete process.env.CSV_EXPORT_MAX_RANGE_DAYS;
  });

  it('returns 400 INVALID_DATE_RANGE when from equals to', async () => {
    const response = await request(app)
      .get('/api/admin/remittances/export?from=2026-01-01&to=2026-01-01')
      .set('x-api-key', ADMIN_API_KEY);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_DATE_RANGE');
  });

  it('returns 400 INVALID_DATE_RANGE when from is after to', async () => {
    const response = await request(app)
      .get('/api/admin/remittances/export?from=2026-02-01&to=2026-01-01')
      .set('x-api-key', ADMIN_API_KEY);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_DATE_RANGE');
  });

  it('returns 400 INVALID_DATE_RANGE when the range exceeds the default maximum', async () => {
    const response = await request(app)
      .get('/api/admin/remittances/export?from=2024-01-01&to=2026-01-01')
      .set('x-api-key', ADMIN_API_KEY);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_DATE_RANGE');
  });

  it('honours CSV_EXPORT_MAX_RANGE_DAYS and accepts a range within the maximum', async () => {
    process.env.CSV_EXPORT_MAX_RANGE_DAYS = '10';

    const response = await request(app)
      .get('/api/admin/remittances/export?from=2026-01-01&to=2026-01-05')
      .set('x-api-key', ADMIN_API_KEY);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/csv');
  });

  it('rejects a range exceeding CSV_EXPORT_MAX_RANGE_DAYS', async () => {
    process.env.CSV_EXPORT_MAX_RANGE_DAYS = '10';

    const response = await request(app)
      .get('/api/admin/remittances/export?from=2026-01-01&to=2026-02-01')
      .set('x-api-key', ADMIN_API_KEY);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_DATE_RANGE');
  });
});

describe('GET /api/admin/webhooks/dlq admin auth', () => {
  let app: Application;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_API_KEY;

    app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRouter(createMockPool()));
  });

  it('returns 401 without admin auth', async () => {
    const response = await request(app).get('/api/admin/webhooks/dlq');

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 401 with an invalid admin key', async () => {
    const response = await request(app)
      .get('/api/admin/webhooks/dlq')
      .set('x-api-key', 'wrong-key');

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 200 with a valid admin key', async () => {
    const response = await request(app)
      .get('/api/admin/webhooks/dlq')
      .set('x-api-key', ADMIN_API_KEY);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toEqual([]);
  });
});
