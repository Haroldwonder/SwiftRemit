import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MetricsService } from '../metrics';

type QueryResult = { rows: any[] };

function createMockPool(queryImpl?: (sql: string, params?: any[]) => Promise<QueryResult>) {
  return {
    query: vi.fn(queryImpl ?? (async () => ({ rows: [] }))),
  } as any;
}

function getMetricValue(metrics: any, name: string, labels: Record<string, string> = {}): number {
  // Support common prom-client style metric objects
  if (typeof metrics?.get === 'function') {
    const metric = metrics.get();
    const values: any[] = metric?.values ?? [];
    const match = values.find((v: any) => {
      if (v.name !== name && v.metricName !== name) return false;
      const metricLabels = v.labels ?? {};
      return Object.entries(labels).every(([k, val]) => String(metricLabels[k]) === String(val));
    });
    return match ? Number(match.value) : 0;
  }

  // Fallback: direct metric object with get()
  const direct = metrics?.[name];
  if (direct && typeof direct.get === 'function') {
    const result = direct.get();
    const values: any[] = result?.values ?? [];
    const match = values.find((v: any) => {
      const metricLabels = v.labels ?? {};
      return Object.entries(labels).every(([k, val]) => String(metricLabels[k]) === String(val));
    });
    return match ? Number(match.value) : 0;
  }

  return 0;
}

function findMetric(metrics: any, name: string): any {
  if (typeof metrics?.get === 'function') {
    const metric = metrics.get();
    const values: any[] = metric?.values ?? [];
    const found = values.find((v: any) => v.name === name || v.metricName === name);
    if (found) return found;
  }
  return metrics?.[name];
}

describe('MetricsService — SLO and money-at-risk series', () => {
  let pool: any;
  let service: MetricsService;

  beforeEach(() => {
    pool = createMockPool();
    service = new MetricsService(pool);
  });

  it('exposes the contract pause gauge', () => {
    service.setContractPaused(true);
    expect(getMetricValue((service as any).metrics ?? service, 'swiftremit_contract_paused')).toBe(1);

    service.setContractPaused(false);
    expect(getMetricValue((service as any).metrics ?? service, 'swiftremit_contract_paused')).toBe(0);
  });

  it('exposes the provider circuit-breaker gauge per provider', () => {
    service.setCircuitOpen('provider-a', true);
    service.setCircuitOpen('provider-b', false);

    const metrics = (service as any).metrics ?? service;
    expect(
      getMetricValue(metrics, 'swiftremit_provider_circuit_open', { provider: 'provider-a' })
    ).toBe(1);
    expect(
      getMetricValue(metrics, 'swiftremit_provider_circuit_open', { provider: 'provider-b' })
    ).toBe(0);

    service.setCircuitOpen('provider-a', false);
    expect(
      getMetricValue(metrics, 'swiftremit_provider_circuit_open', { provider: 'provider-a' })
    ).toBe(0);
  });

  it('declares the stuck-money and settlement-time gauges', () => {
    const metrics = (service as any).metrics ?? service;
    expect(findMetric(metrics, 'swiftremit_oldest_pending_remittance_age_seconds')).toBeDefined();
    expect(findMetric(metrics, 'swiftremit_settlement_seconds_p95')).toBeDefined();
  });

  it('updates stuck-money and settlement-time gauges from mocked query results', async () => {
    pool.query.mockImplementation(async (sql: string) => {
      if (/oldest|pending|age/i.test(sql)) {
        return { rows: [{ age_seconds: 42 }] };
      }
      if (/settlement|p95/i.test(sql)) {
        return { rows: [{ p95_seconds: 7.5 }] };
      }
      return { rows: [] };
    });

    await (service as any).updateOldestPendingRemittanceAge?.();
    await (service as any).updateSettlementDurationP95?.();

    const metrics = (service as any).metrics ?? service;
    expect(
      getMetricValue(metrics, 'swiftremit_oldest_pending_remittance_age_seconds')
    ).toBe(42);
    expect(getMetricValue(metrics, 'swiftremit_settlement_seconds_p95')).toBe(7.5);
  });

  it('records HTTP requests as a counter keyed by method, route and status', () => {
    service.recordHttpRequest('GET', '/api/remittances', 200, 0.1);
    service.recordHttpRequest('GET', '/api/remittances', 200, 0.2);
    service.recordHttpRequest('POST', '/api/remittances', 201, 0.3);
    service.recordHttpRequest('GET', '/api/remittances', 500, 0.4);

    const metrics = (service as any).metrics ?? service;
    expect(
      getMetricValue(metrics, 'swiftremit_http_requests_total', {
        method: 'GET',
        route: '/api/remittances',
        status: '200',
      })
    ).toBe(2);
    expect(
      getMetricValue(metrics, 'swiftremit_http_requests_total', {
        method: 'POST',
        route: '/api/remittances',
        status: '201',
      })
    ).toBe(1);
    expect(
      getMetricValue(metrics, 'swiftremit_http_requests_total', {
        method: 'GET',
        route: '/api/remittances',
        status: '500',
      })
    ).toBe(1);
  });

  it('emits cumulative histogram buckets, sum and count for request duration', () => {
    const buckets = (MetricsService as any).HTTP_DURATION_BUCKETS as number[];
    expect(Array.isArray(buckets)).toBe(true);
    expect(buckets.length).toBeGreaterThan(0);

    const small = buckets[0] / 2;
    const large = buckets[buckets.length - 1] * 2;

    service.recordHttpRequest('GET', '/api/health', 200, small);
    service.recordHttpRequest('GET', '/api/health', 200, large);

    const metrics = (service as any).metrics ?? service;
    const histogram = findMetric(metrics, 'swiftremit_http_request_duration_seconds');
    expect(histogram).toBeDefined();

    // Cumulative buckets: the first bucket should include the small observation only,
    // while the last bucket should include both observations.
    const firstBucket = getMetricValue(metrics, 'swiftremit_http_request_duration_seconds_bucket', {
      method: 'GET',
      route: '/api/health',
      status: '200',
      le: String(buckets[0]),
    });
    const lastBucket = getMetricValue(metrics, 'swiftremit_http_request_duration_seconds_bucket', {
      method: 'GET',
      route: '/api/health',
      status: '200',
      le: String(buckets[buckets.length - 1]),
    });

    expect(firstBucket).toBe(1);
    expect(lastBucket).toBe(2);

    const sum = getMetricValue(metrics, 'swiftremit_http_request_duration_seconds_sum', {
      method: 'GET',
      route: '/api/health',
      status: '200',
    });
    const count = getMetricValue(metrics, 'swiftremit_http_request_duration_seconds_count', {
      method: 'GET',
      route: '/api/health',
      status: '200',
    });

    expect(sum).toBeCloseTo(small + large, 6);
    expect(count).toBe(2);
  });

  it('treats the newest circuit-breaker event as the pause state', async () => {
    const cases: Array<{ event: string | null; expected: boolean }> = [
      { event: 'paused', expected: true },
      { event: 'cb_paused', expected: true },
      { event: 'unpaused', expected: false },
      { event: 'cb_unpaused', expected: false },
      { event: null, expected: false },
    ];

    for (const { event, expected } of cases) {
      pool.query.mockResolvedValueOnce({
        rows: event === null ? [] : [{ event_type: event }],
      });

      await (service as any).updateContractPauseState?.();

      const metrics = (service as any).metrics ?? service;
      expect(getMetricValue(metrics, 'swiftremit_contract_paused')).toBe(expected ? 1 : 0);
    }
  });
});