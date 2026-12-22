/**
 * Tests for rate limit headers middleware (Issue #1133).
 *
 * Covers RFC 6585 RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset
 * headers on 2xx responses, and the 429 response (including Retry-After and
 * the retryAfter / resetAt body fields) when the limit is exceeded.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import {
  createRateLimitMiddleware,
  addRateLimitHeaders,
  getRateLimitTiers,
  createTieredRateLimiter,
} from '../middleware/rateLimitHeaders';

describe('Rate Limit Headers (Issue #1133)', () => {
  const ENV_KEYS = [
    'RATE_LIMIT_WINDOW_MS',
    'RATE_LIMIT_MAX_REQUESTS',
    'API_KEY_RATE_LIMIT_WINDOW_MS',
    'API_KEY_RATE_LIMIT_MAX',
    'ADMIN_RATE_LIMIT_WINDOW_MS',
    'ADMIN_RATE_LIMIT_MAX',
    'WEBHOOK_RATE_LIMIT_WINDOW_MS',
    'WEBHOOK_RATE_LIMIT_MAX',
  ];
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  function buildApp(max: number, windowMs: number): Application {
    const app = express();
    app.use(createRateLimitMiddleware({ max, windowMs }));
    app.get('/test', (_req, res) => {
      res.status(200).json({ success: true });
    });
    return app;
  }

  describe('2xx responses', () => {
    it('sets RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset headers', async () => {
      const app = buildApp(5, 60_000);

      const res = await request(app).get('/test');

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe('5');
      expect(res.headers['ratelimit-remaining']).toBe('4');
      expect(res.headers['ratelimit-reset']).toBeDefined();
      expect(Number(res.headers['ratelimit-reset'])).toBeGreaterThan(0);
    });

    it('is RFC 6585 compliant on success (all three headers, no legacy headers)', async () => {
      const app = buildApp(10, 60_000);

      const res = await request(app).get('/test');

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe('10');
      expect(res.headers['ratelimit-remaining']).toBe('9');
      expect(res.headers['ratelimit-reset']).toBeDefined();
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
      expect(res.headers['x-ratelimit-remaining']).toBeUndefined();
      expect(res.headers['x-ratelimit-reset']).toBeUndefined();
    });

    it('decrements RateLimit-Remaining across successive requests', async () => {
      const app = buildApp(3, 60_000);

      const first = await request(app).get('/test');
      const second = await request(app).get('/test');

      expect(first.headers['ratelimit-remaining']).toBe('2');
      expect(second.headers['ratelimit-remaining']).toBe('1');
    });
  });

  describe('429 responses when rate limit exceeded', () => {
    it('returns 429 with Retry-After and all RateLimit-* headers', async () => {
      const app = buildApp(1, 60_000);

      await request(app).get('/test');
      const res = await request(app).get('/test');

      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.headers['ratelimit-limit']).toBe('1');
      expect(res.headers['ratelimit-remaining']).toBe('0');
      expect(res.headers['ratelimit-reset']).toBeDefined();
    });

    it('includes retryAfter and resetAt fields in the 429 response body', async () => {
      const app = buildApp(1, 30_000);

      await request(app).get('/test');
      const res = await request(app).get('/test');

      expect(res.status).toBe(429);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(res.body.error.retryAfter).toBe(30);
      expect(typeof res.body.error.resetAt).toBe('string');
      expect(Number.isNaN(Date.parse(res.body.error.resetAt))).toBe(false);
      expect(res.body.timestamp).toBeDefined();
    });
  });

  describe('addRateLimitHeaders', () => {
    it('adds default global tier headers when none are present', async () => {
      process.env.RATE_LIMIT_MAX_REQUESTS = '42';
      process.env.RATE_LIMIT_WINDOW_MS = '60000';

      const app = express();
      app.use(addRateLimitHeaders);
      app.get('/test', (_req, res) => {
        res.status(200).json({ success: true });
      });

      const res = await request(app).get('/test');

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe('42');
      expect(res.headers['ratelimit-remaining']).toBe('42');
      expect(res.headers['ratelimit-reset']).toBeDefined();
    });

    it('does not override headers already set by the rate limiter', async () => {
      const app = express();
      app.use(createRateLimitMiddleware({ max: 7, windowMs: 60_000 }));
      app.use(addRateLimitHeaders);
      app.get('/test', (_req, res) => {
        res.status(200).json({ success: true });
      });

      const res = await request(app).get('/test');

      expect(res.headers['ratelimit-limit']).toBe('7');
      expect(res.headers['ratelimit-remaining']).toBe('6');
    });
  });

  describe('getRateLimitTiers', () => {
    it('returns default tiers when env vars are unset', () => {
      const tiers = getRateLimitTiers();

      expect(tiers.global).toEqual({ name: 'global', windowMs: 900000, maxRequests: 100 });
      expect(tiers.perKey).toEqual({ name: 'per-key', windowMs: 60000, maxRequests: 200 });
      expect(tiers.admin).toEqual({ name: 'admin', windowMs: 60000, maxRequests: 500 });
      expect(tiers.webhook).toEqual({ name: 'webhook', windowMs: 60000, maxRequests: 1000 });
    });

    it('reads tier configuration from environment variables', () => {
      process.env.ADMIN_RATE_LIMIT_WINDOW_MS = '120000';
      process.env.ADMIN_RATE_LIMIT_MAX = '250';

      const tiers = getRateLimitTiers();

      expect(tiers.admin).toEqual({ name: 'admin', windowMs: 120000, maxRequests: 250 });
    });
  });

  describe('createTieredRateLimiter', () => {
    it('creates a middleware for the requested tier', async () => {
      process.env.WEBHOOK_RATE_LIMIT_MAX = '2';
      process.env.WEBHOOK_RATE_LIMIT_WINDOW_MS = '60000';

      const app = express();
      app.use(createTieredRateLimiter('webhook'));
      app.get('/test', (_req, res) => {
        res.status(200).json({ success: true });
      });

      const res = await request(app).get('/test');

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe('2');
    });
  });
});
