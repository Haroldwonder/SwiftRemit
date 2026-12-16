import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// ---------------------------------------------------------------------------
// Mocks (must be declared before importing ../api)
// ---------------------------------------------------------------------------

const queryMock = vi.fn();

const getPoolMock = vi.fn(() => ({
  query: queryMock,
}));

const getEnabledAnchorsMock = vi.fn(async () => []);
const getLatestAnchorHealthMock = vi.fn(async () => []);

vi.mock('../database', () => ({
  getPool: getPoolMock,
  getEnabledAnchors: getEnabledAnchorsMock,
  getLatestAnchorHealth: getLatestAnchorHealthMock,
}));

vi.mock('../fx-rate-cache', () => ({
  getFxRate: vi.fn(async () => 1),
  setFxRate: vi.fn(async () => undefined),
  getCachedRate: vi.fn(() => null),
  clearFxRateCache: vi.fn(),
}));

vi.mock('../fx-provider', () => ({
  fetchFxRate: vi.fn(async () => 1),
  getFxProvider: vi.fn(() => ({ fetchRate: vi.fn(async () => 1) })),
}));

vi.mock('../anchor-circuit-breaker', () => ({
  isAnchorCircuitOpen: vi.fn(() => false),
  recordAnchorFailure: vi.fn(),
  recordAnchorSuccess: vi.fn(),
  getAnchorCircuitState: vi.fn(() => 'closed'),
  resetAnchorCircuit: vi.fn(),
}));

vi.mock('../metrics', () => ({
  register: { metrics: vi.fn(async () => '') },
  httpRequestDuration: { observe: vi.fn() },
  httpRequestsTotal: { inc: vi.fn() },
  corridorRequestsTotal: { inc: vi.fn() },
  recordHttpRequest: vi.fn(),
  recordCorridorRequest: vi.fn(),
  metricsMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('../admin-audit-log', () => ({
  logAdminAction: vi.fn(async () => undefined),
  getAdminAuditLog: vi.fn(async () => []),
}));

vi.mock('../middleware/api-key-rate-limit', () => ({
  apiKeyRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  rateLimitMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface CorridorRow {
  id: string;
  name: string;
  source_asset: string;
  destination_asset: string;
  source_anchor: string;
  destination_anchor: string;
  min_amount: string | number;
  max_amount: string | number;
  min_fee: string | number;
  max_fee: string | number;
  fee_percentage: string | number;
  estimated_delivery_time: number;
  supported_assets: string[] | string;
  is_active: boolean;
}

const activeCorridorRows: CorridorRow[] = [
  {
    id: 'corridor-usdc-ngn',
    name: 'USDC to NGN',
    source_asset: 'USDC',
    destination_asset: 'NGN',
    source_anchor: 'anchor-us',
    destination_anchor: 'anchor-ng',
    min_amount: '10',
    max_amount: '10000',
    min_fee: '0.5',
    max_fee: '25',
    fee_percentage: '0.5',
    estimated_delivery_time: 30,
    supported_assets: ['USDC', 'XLM'],
    is_active: true,
  },
  {
    id: 'corridor-xlm-kes',
    name: 'XLM to KES',
    source_asset: 'XLM',
    destination_asset: 'KES',
    source_anchor: 'anchor-us',
    destination_anchor: 'anchor-ke',
    min_amount: '5',
    max_amount: '5000',
    min_fee: '0.25',
    max_fee: '10',
    fee_percentage: '0.3',
    estimated_delivery_time: 45,
    supported_assets: ['XLM'],
    is_active: true,
  },
];

const inactiveCorridorRow: CorridorRow = {
  id: 'corridor-inactive',
  name: 'Inactive Corridor',
  source_asset: 'USDC',
  destination_asset: 'EUR',
  source_anchor: 'anchor-us',
  destination_anchor: 'anchor-eu',
  min_amount: '10',
  max_amount: '1000',
  min_fee: '1',
  max_fee: '20',
  fee_percentage: '1',
  estimated_delivery_time: 60,
  supported_assets: ['USDC'],
  is_active: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockCorridorQuery(rows: CorridorRow[]) {
  queryMock.mockImplementation(async (sql: string) => {
    if (typeof sql === 'string' && /corridors/i.test(sql)) {
      // Simulate the SQL filtering out inactive corridors when the query
      // explicitly filters on is_active.
      if (/is_active\s*=\s*(true|\$?\d+)/i.test(sql) || /is_active/i.test(sql)) {
        return { rows: rows.filter((r) => r.is_active) };
      }
      return { rows };
    }
    return { rows: [] };
  });
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('GET /api/corridors', () => {
  let app: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    queryMock.mockReset();
    getPoolMock.mockClear();
    getEnabledAnchorsMock.mockResolvedValue([]);
    getLatestAnchorHealthMock.mockResolvedValue([]);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));

    const apiModule = await import('../api');
    app = apiModule.default ?? apiModule.app ?? apiModule;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should return list of active corridors', async () => {
    mockCorridorQuery([...activeCorridorRows, inactiveCorridorRow]);

    const res = await request(app).get('/api/corridors');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.corridors ?? res.body)).toBe(true);

    const corridors = res.body.corridors ?? res.body;
    expect(corridors).toHaveLength(activeCorridorRows.length);

    const ids = corridors.map((c: any) => c.id);
    expect(ids).toContain('corridor-usdc-ngn');
    expect(ids).toContain('corridor-xlm-kes');
    expect(ids).not.toContain('corridor-inactive');
  });

  it('should include corridor details', async () => {
    mockCorridorQuery(activeCorridorRows);

    const res = await request(app).get('/api/corridors');

    expect(res.status).toBe(200);
    const corridors = res.body.corridors ?? res.body;
    const corridor = corridors.find((c: any) => c.id === 'corridor-usdc-ngn');

    expect(corridor).toBeDefined();
    expect(corridor.id).toBe('corridor-usdc-ngn');
    expect(corridor.name).toBe('USDC to NGN');
    expect(corridor.source_asset ?? corridor.sourceAsset).toBe('USDC');
    expect(corridor.destination_asset ?? corridor.destinationAsset).toBe('NGN');
  });

  it('should include min/max amounts', async () => {
    mockCorridorQuery(activeCorridorRows);

    const res = await request(app).get('/api/corridors');

    expect(res.status).toBe(200);
    const corridors = res.body.corridors ?? res.body;
    const corridor = corridors.find((c: any) => c.id === 'corridor-usdc-ngn');

    expect(corridor).toBeDefined();
    expect(Number(corridor.min_amount ?? corridor.minAmount)).toBe(10);
    expect(Number(corridor.max_amount ?? corridor.maxAmount)).toBe(10000);
  });

  it('should include supported assets', async () => {
    mockCorridorQuery(activeCorridorRows);

    const res = await request(app).get('/api/corridors');

    expect(res.status).toBe(200);
    const corridors = res.body.corridors ?? res.body;
    const corridor = corridors.find((c: any) => c.id === 'corridor-usdc-ngn');

    expect(corridor).toBeDefined();
    const assets = corridor.supported_assets ?? corridor.supportedAssets;
    expect(Array.isArray(assets)).toBe(true);
    expect(assets).toContain('USDC');
    expect(assets).toContain('XLM');
  });

  it('should include fee range', async () => {
    mockCorridorQuery(activeCorridorRows);

    const res = await request(app).get('/api/corridors');

    expect(res.status).toBe(200);
    const corridors = res.body.corridors ?? res.body;
    const corridor = corridors.find((c: any) => c.id === 'corridor-usdc-ngn');

    expect(corridor).toBeDefined();
    expect(Number(corridor.min_fee ?? corridor.minFee)).toBe(0.5);
    expect(Number(corridor.max_fee ?? corridor.maxFee)).toBe(25);
  });

  it('should include estimated delivery time', async () => {
    mockCorridorQuery(activeCorridorRows);

    const res = await request(app).get('/api/corridors');

    expect(res.status).toBe(200);
    const corridors = res.body.corridors ?? res.body;
    const corridor = corridors.find((c: any) => c.id === 'corridor-usdc-ngn');

    expect(corridor).toBeDefined();
    expect(
      Number(
        corridor.estimated_delivery_time ??
          corridor.estimatedDeliveryTime ??
          corridor.estimated_delivery_minutes,
      ),
    ).toBe(30);
  });

  it('should cache response with 5 minute TTL', async () => {
    mockCorridorQuery(activeCorridorRows);

    const first = await request(app).get('/api/corridors');
    expect(first.status).toBe(200);

    const callsAfterFirst = queryMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Second request within the 5 minute window should be served from cache.
    vi.advanceTimersByTime(60 * 1000);
    const second = await request(app).get('/api/corridors');
    expect(second.status).toBe(200);
    expect(queryMock.mock.calls.length).toBe(callsAfterFirst);

    // Advance past the 5 minute TTL; the query should be executed again.
    vi.advanceTimersByTime(5 * 60 * 1000);
    const third = await request(app).get('/api/corridors');
    expect(third.status).toBe(200);
    expect(queryMock.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('should return fresh data after cache expires', async () => {
    mockCorridorQuery(activeCorridorRows);

    const first = await request(app).get('/api/corridors');
    expect(first.status).toBe(200);

    // Change the underlying data and advance past the TTL.
    const updatedRows: CorridorRow[] = [
      {
        ...activeCorridorRows[0],
        max_amount: '20000',
      },
    ];
    mockCorridorQuery(updatedRows);

    vi.advanceTimersByTime(6 * 60 * 1000);

    const second = await request(app).get('/api/corridors');
    expect(second.status).toBe(200);

    const corridors = second.body.corridors ?? second.body;
    const corridor = corridors.find((c: any) => c.id === 'corridor-usdc-ngn');
    expect(corridor).toBeDefined();
    expect(Number(corridor.max_amount ?? corridor.maxAmount)).toBe(20000);
  });
});