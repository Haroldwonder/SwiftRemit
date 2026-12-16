import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';

// ---------------------------------------------------------------------------
// Hoisted mocks (must be declared before importing the app under test)
// ---------------------------------------------------------------------------

const { queryMock, poolMock } = vi.hoisted(() => {
  const queryMock = vi.fn();
  const poolMock = { query: queryMock };
  return { queryMock, poolMock };
});

vi.mock('../database', () => ({
  getPool: vi.fn(() => poolMock),
  default: { getPool: vi.fn(() => poolMock) },
}));

vi.mock('../fx-rate-cache', () => ({
  getFxRate: vi.fn(async () => 1),
  getCachedRate: vi.fn(async () => 1),
  setCachedRate: vi.fn(async () => undefined),
  clearFxRateCache: vi.fn(),
  default: {
    getFxRate: vi.fn(async () => 1),
    getCachedRate: vi.fn(async () => 1),
    setCachedRate: vi.fn(async () => undefined),
    clearFxRateCache: vi.fn(),
  },
}));

vi.mock('../fx-provider', () => ({
  fetchFxRate: vi.fn(async () => 1),
  getFxProvider: vi.fn(() => ({ fetchRate: vi.fn(async () => 1) })),
  default: {
    fetchFxRate: vi.fn(async () => 1),
    getFxProvider: vi.fn(() => ({ fetchRate: vi.fn(async () => 1) })),
  },
}));

vi.mock('../anchor-circuit-breaker', () => ({
  isCircuitOpen: vi.fn(() => false),
  recordSuccess: vi.fn(),
  recordFailure: vi.fn(),
  resetCircuitBreaker: vi.fn(),
  getCircuitState: vi.fn(() => 'closed'),
  default: {
    isCircuitOpen: vi.fn(() => false),
    recordSuccess: vi.fn(),
    recordFailure: vi.fn(),
    resetCircuitBreaker: vi.fn(),
    getCircuitState: vi.fn(() => 'closed'),
  },
}));

vi.mock('../metrics', () => ({
  register: { metrics: vi.fn(async () => '') },
  metricsMiddleware: (_req: any, _res: any, next: any) => next(),
  recordHttpRequest: vi.fn(),
  recordApiKeyUsage: vi.fn(),
  apiKeyUsageCounter: { inc: vi.fn() },
  httpRequestDuration: { observe: vi.fn() },
  default: {
    register: { metrics: vi.fn(async () => '') },
    metricsMiddleware: (_req: any, _res: any, next: any) => next(),
    recordHttpRequest: vi.fn(),
    recordApiKeyUsage: vi.fn(),
    apiKeyUsageCounter: { inc: vi.fn() },
    httpRequestDuration: { observe: vi.fn() },
  },
}));

vi.mock('../admin-audit-log', () => ({
  logAdminAction: vi.fn(async () => undefined),
  recordAdminAudit: vi.fn(async () => undefined),
  getAdminAuditLog: vi.fn(async () => []),
  default: {
    logAdminAction: vi.fn(async () => undefined),
    recordAdminAudit: vi.fn(async () => undefined),
    getAdminAuditLog: vi.fn(async () => []),
  },
}));

vi.mock('../middleware/api-key-rate-limit', () => {
  const passThrough = (_req: any, _res: any, next: any) => next();
  return {
    apiKeyRateLimiter: passThrough,
    apiKeyRateLimit: passThrough,
    developerRateLimiter: passThrough,
    rateLimiter: passThrough,
    initApiKeyMiddleware: vi.fn(() => passThrough),
    default: passThrough,
  };
});

// ---------------------------------------------------------------------------
// App under test
// ---------------------------------------------------------------------------

import app from '../api';

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const AUTH_HEADER = 'Bearer test-developer-token';

const validKeyBody = () => ({
  name: 'CI Integration Key',
  scopes: ['payments:read', 'payments:write'],
  expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
});

const listRows = [
  {
    id: 'key-1',
    key_id: 'key-1',
    name: 'CI Integration Key',
    scopes: ['payments:read'],
    created_at: '2024-01-01T00:00:00.000Z',
    expires_at: '2030-01-01T00:00:00.000Z',
    revoked_at: null,
    last_used_at: null,
    is_active: true,
  },
  {
    id: 'key-2',
    key_id: 'key-2',
    name: 'Reporting Key',
    scopes: ['reports:read'],
    created_at: '2024-02-01T00:00:00.000Z',
    expires_at: null,
    revoked_at: null,
    last_used_at: null,
    is_active: true,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  queryMock.mockReset();
});

// ---------------------------------------------------------------------------
// POST /api/developers/keys
// ---------------------------------------------------------------------------

describe('POST /api/developers/keys', () => {
  it('should return 401 without authentication', async () => {
    const res = await request(app).post('/api/developers/keys').send(validKeyBody());

    expect(res.status).toBe(401);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('should validate required fields', async () => {
    // missing name
    const missingName = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send({ scopes: ['payments:read'] });
    expect(missingName.status).toBe(400);

    // blank name
    const blankName = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send({ name: '   ', scopes: ['payments:read'] });
    expect(blankName.status).toBe(400);

    // missing scopes
    const missingScopes = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send({ name: 'Key without scopes' });
    expect(missingScopes.status).toBe(400);

    // empty scopes
    const emptyScopes = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send({ name: 'Key with empty scopes', scopes: [] });
    expect(emptyScopes.status).toBe(400);

    // invalid scope
    const invalidScope = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send({ name: 'Key with bad scope', scopes: ['not:a:real:scope'] });
    expect(invalidScope.status).toBe(400);

    // invalid expires_at
    const invalidExpiry = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send({ ...validKeyBody(), expires_at: 'not-a-date' });
    expect(invalidExpiry.status).toBe(400);

    expect(queryMock).not.toHaveBeenCalled();
  });

  it('should create an API key', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [
        {
          id: 'key-123',
          key_id: 'key-123',
          name: 'CI Integration Key',
          scopes: ['payments:read', 'payments:write'],
          created_at: '2024-01-01T00:00:00.000Z',
          expires_at: '2030-01-01T00:00:00.000Z',
        },
      ],
      rowCount: 1,
    });

    const res = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send(validKeyBody());

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      key_id: expect.any(String),
      name: 'CI Integration Key',
      scopes: ['payments:read', 'payments:write'],
    });
    expect(typeof res.body.secret).toBe('string');
    expect(res.body.secret.startsWith('sr_live_')).toBe(true);
    expect(res.body.secret.length).toBeGreaterThan('sr_live_'.length);
  });

  it('should hash the key at rest', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [
        {
          id: 'key-456',
          key_id: 'key-456',
          name: 'CI Integration Key',
          scopes: ['payments:read', 'payments:write'],
          created_at: '2024-01-01T00:00:00.000Z',
          expires_at: '2030-01-01T00:00:00.000Z',
        },
      ],
      rowCount: 1,
    });

    const res = await request(app)
      .post('/api/developers/keys')
      .set('Authorization', AUTH_HEADER)
      .send(validKeyBody());

    expect(res.status).toBe(201);
    const secret: string = res.body.secret;
    expect(secret).toBeTruthy();

    // Find the INSERT query and its parameters
    const insertCall = queryMock.mock.calls.find(([sql]) =>
      typeof sql === 'string' && /insert\s+into/i.test(sql),
    );
    expect(insertCall).toBeDefined();

    const [, params] = insertCall as [string, unknown[]];
    expect(Array.isArray(params)).toBe(true);

    const expectedHash = crypto.createHash('sha256').update(secret).digest('hex');
    expect(expectedHash).toMatch(/^[a-f0-9]{64}$/);

    const stringParams = (params as unknown[]).filter(
      (p): p is string => typeof p === 'string',
    );

    // The 64-char SHA-256 hex hash must be passed to the DB
    expect(stringParams).toContain(expectedHash);
    // The plaintext secret must never be passed to the DB
    expect(stringParams).not.toContain(secret);
    // The hash must differ from the plaintext secret
    expect(expectedHash).not.toBe(secret);
  });
});

// ---------------------------------------------------------------------------
// GET /api/developers/keys
// ---------------------------------------------------------------------------

describe('GET /api/developers/keys', () => {
  it('should return 401 without authentication', async () => {
    const res = await request(app).get('/api/developers/keys');

    expect(res.status).toBe(401);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('should list active API keys', async () => {
    queryMock.mockResolvedValueOnce({ rows: listRows, rowCount: listRows.length });

    const res = await request(app)
      .get('/api/developers/keys')
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);

    const keys = Array.isArray(res.body) ? res.body : res.body.keys;
    expect(Array.isArray(keys)).toBe(true);
    expect(keys).toHaveLength(listRows.length);
    expect(keys.map((k: any) => k.key_id)).toEqual(['key-1', 'key-2']);
    expect(keys.map((k: any) => k.name)).toEqual(['CI Integration Key', 'Reporting Key']);
  });

  it('should not return secrets in list response', async () => {
    queryMock.mockResolvedValueOnce({ rows: listRows, rowCount: listRows.length });

    const res = await request(app)
      .get('/api/developers/keys')
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);

    const keys = Array.isArray(res.body) ? res.body : res.body.keys;
    expect(Array.isArray(keys)).toBe(true);

    for (const key of keys) {
      expect(key).not.toHaveProperty('secret');
      expect(key).not.toHaveProperty('key_hash');
    }

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('key_hash');
  });
});