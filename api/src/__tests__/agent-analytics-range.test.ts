/**
 * Tests for the agent analytics per-interval date range limits (Issue #1869).
 *
 * GET /api/agents/:id/analytics
 *
 * Maximum range per interval: hour <= 7 days, day <= 1 year, week/month <= 5 years.
 * Exceeding it returns 400 RANGE_TOO_LARGE.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { Pool } from 'pg';
import {
  createAgentAnalyticsRouter,
  MAX_RANGE_DAYS_BY_INTERVAL,
} from '../routes/agent-analytics';
import { bearer, useTestJwtSecret } from './helpers/authTestUtils';

const AGENT_ID = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Builds an ISO range of exactly `days` days ending at a fixed instant. */
function rangeOfDays(days: number): { from: string; to: string } {
  const to = new Date('2026-01-01T00:00:00.000Z');
  const from = new Date(to.getTime() - days * DAY_MS);
  return { from: from.toISOString(), to: to.toISOString() };
}

describe('Agent analytics date range limits (Issue #1869)', () => {
  let app: Application;

  beforeEach(() => {
    useTestJwtSecret();

    const mockPool = {
      query: async (sql: string) => {
        if (sql.includes('DATE_TRUNC')) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              total_payouts: '0',
              total_earnings: '0',
              avg_confirmation_seconds: '0',
              success_count: '0',
              failure_count: '0',
            },
          ],
        };
      },
    } as unknown as Pool;

    app = express();
    app.use(express.json());
    app.use('/api/agents/:id/analytics', createAgentAnalyticsRouter(mockPool));
  });

  function get(query: Record<string, string>) {
    return request(app)
      .get(`/api/agents/${AGENT_ID}/analytics`)
      .set('Authorization', bearer(AGENT_ID, { role: 'agent' }))
      .query(query);
  }

  describe('exposed per-interval limits', () => {
    it('exposes the maximum range in days for every interval', () => {
      expect(MAX_RANGE_DAYS_BY_INTERVAL).toEqual({
        hour: 7,
        day: 365,
        week: 5 * 365,
        month: 5 * 365,
      });
    });
  });

  describe('rejecting ranges over the limit', () => {
    it('rejects hour ranges over 7 days', async () => {
      const res = await get({ interval: 'hour', ...rangeOfDays(8) });
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('RANGE_TOO_LARGE');
    });

    it('rejects day ranges over 1 year', async () => {
      const res = await get({ interval: 'day', ...rangeOfDays(366) });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('RANGE_TOO_LARGE');
    });

    it('rejects week ranges over 5 years', async () => {
      const res = await get({ interval: 'week', ...rangeOfDays(5 * 365 + 1) });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('RANGE_TOO_LARGE');
    });

    it('rejects month ranges over 5 years', async () => {
      const res = await get({ interval: 'month', ...rangeOfDays(5 * 365 + 1) });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('RANGE_TOO_LARGE');
    });
  });

  describe('accepting ranges within the limit', () => {
    it('accepts hour ranges within 7 days', async () => {
      const res = await get({ interval: 'hour', ...rangeOfDays(7) });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.interval).toBe('hour');
    });

    it('accepts day ranges within 1 year', async () => {
      const res = await get({ interval: 'day', ...rangeOfDays(365) });
      expect(res.status).toBe(200);
      expect(res.body.data.interval).toBe('day');
    });

    it('accepts week ranges within 5 years', async () => {
      const res = await get({ interval: 'week', ...rangeOfDays(5 * 365) });
      expect(res.status).toBe(200);
      expect(res.body.data.interval).toBe('week');
    });

    it('accepts month ranges within 5 years', async () => {
      const res = await get({ interval: 'month', ...rangeOfDays(5 * 365) });
      expect(res.status).toBe(200);
      expect(res.body.data.interval).toBe('month');
    });

    it('accepts hour as a valid interval', async () => {
      const res = await get({ interval: 'hour', ...rangeOfDays(1) });
      expect(res.status).toBe(200);
      expect(res.body.data.interval).toBe('hour');
    });
  });
});
