/**
 * Issue #2007 — GET /api/admin/remittances/export stream failure handling.
 *
 * Acceptance criteria verified here:
 *  ✓ A generator that throws before the first row yields a 500 JSON error with
 *    code CSV_EXPORT_FAILED and the request correlation ID.
 *  ✓ A generator that throws after one chunk destroys the socket so the
 *    truncated download visibly fails instead of looking complete.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { createAdminRouter } from '../routes/admin';
import { correlationMiddleware } from '../middleware/errorHandler';

const VALID_ADMIN_KEY = 'test-admin-key-32chars-xxxxxxxxxxx';
const CORRELATION_ID = 'test-correlation-id-2007';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Build a minimal Express app with the admin router and correlation middleware. */
function buildApp(): Application {
  const app = express();
  app.use(express.json());
  app.use(correlationMiddleware);
  app.use('/api/admin', createAdminRouter());
  return app;
}

/**
 * Build a fake pg Pool whose cursor stream fails at a chosen point.
 *
 * @param failAfterRows number of data rows to emit before throwing; 0 throws
 *        before the first row is yielded.
 */
function buildFailingPool(failAfterRows: number) {
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith('FETCH FORWARD')) {
      if (failAfterRows === 0) {
        throw new Error('simulated cursor failure before first row');
      }
      return {
        rows: [
          {
            id: 1,
            sender: 'sender1',
            recipient: 'recipient1',
            agent: 'agent1',
            amount: 1000,
            fee: 25,
            currency: 'USD',
            status: 'Completed',
            corridor: 'US-MX',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
            memo: '',
          },
        ],
      };
    }
    return { rows: [] };
  });

  // Second FETCH throws once the first row has been yielded.
  let fetchCount = 0;
  const wrappedQuery = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('FETCH FORWARD')) {
      fetchCount += 1;
      if (failAfterRows > 0 && fetchCount > 1) {
        throw new Error('simulated cursor failure mid-stream');
      }
    }
    return query(sql, params);
  });

  const pool = {
    connect: vi.fn(async () => ({ query: wrappedQuery, release })),
  };

  return { pool, release };
}

// ── Suite ───────────────────────────────────────────────────────────────────

describe('GET /api/admin/remittances/export — stream failures (Issue #2007)', () => {
  let app: Application;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = VALID_ADMIN_KEY;
    app = buildApp();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('returns a 500 JSON error with CSV_EXPORT_FAILED and correlation ID when nothing was written', async () => {
    const { pool, release } = buildFailingPool(0);
    const router = createAdminRouter(pool as any);
    const localApp = express();
    localApp.use(express.json());
    localApp.use(correlationMiddleware);
    localApp.use('/api/admin', router);

    const response = await request(localApp)
      .get('/api/admin/remittances/export')
      .set('x-api-key', VALID_ADMIN_KEY)
      .set('x-correlation-id', CORRELATION_ID);

    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.error.code).toBe('CSV_EXPORT_FAILED');
    expect(response.body.error.correlation_id).toBe(CORRELATION_ID);
    expect(release).toHaveBeenCalled();
  });

  it('destroys the socket when the generator throws mid-stream', async () => {
    const { pool, release } = buildFailingPool(1);
    const router = createAdminRouter(pool as any);
    const localApp = express();
    localApp.use(express.json());
    localApp.use(correlationMiddleware);
    localApp.use('/api/admin', router);

    // supertest surfaces a truncated/aborted response as a rejected promise or
    // an error event; either way the request must not resolve as a clean 200.
    let aborted = false;
    try {
      const response = await request(localApp)
        .get('/api/admin/remittances/export')
        .set('x-api-key', VALID_ADMIN_KEY)
        .set('x-correlation-id', CORRELATION_ID);

      // If supertest resolves, the body must be truncated (no trailing newline
      // from a completed stream) and the status must not be a clean 200 JSON.
      aborted = response.status !== 200 || !response.text.endsWith('\n');
    } catch {
      aborted = true;
    }

    expect(aborted).toBe(true);
    expect(release).toHaveBeenCalled();
  });
});
