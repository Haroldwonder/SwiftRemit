import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  FailoverFxService,
  type FxRateProvider,
  type FxMetricsObserver,
  type FxCircuitObserver,
} from '../fx-provider';

interface FakeProvider extends FxRateProvider {
  getRate: ReturnType<typeof vi.fn>;
}

function makeProvider(): FakeProvider {
  return {
    getRate: vi.fn(),
  };
}

function makeMetrics(): FxMetricsObserver & {
  onProviderFailure: ReturnType<typeof vi.fn>;
  onStaleServed: ReturnType<typeof vi.fn>;
  onRateRejected: ReturnType<typeof vi.fn>;
} {
  return {
    onProviderFailure: vi.fn(),
    onStaleServed: vi.fn(),
    onRateRejected: vi.fn(),
  };
}

function makeCircuitObserver(): FxCircuitObserver & {
  onCircuitOpen: ReturnType<typeof vi.fn>;
  onCircuitHalfOpen: ReturnType<typeof vi.fn>;
  onCircuitClosed: ReturnType<typeof vi.fn>;
} {
  return {
    onCircuitOpen: vi.fn(),
    onCircuitHalfOpen: vi.fn(),
    onCircuitClosed: vi.fn(),
  };
}

describe('FailoverFxService', () => {
  let primary: FakeProvider;
  let secondary: FakeProvider;
  let metrics: ReturnType<typeof makeMetrics>;
  let circuitObserver: ReturnType<typeof makeCircuitObserver>;
  let service: FailoverFxService;

  const BASE_TIME = new Date('2024-01-01T00:00:00.000Z').getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    primary = makeProvider();
    secondary = makeProvider();
    metrics = makeMetrics();
    circuitObserver = makeCircuitObserver();

    service = new FailoverFxService({
      primary,
      secondary,
      maxStalenessSeconds: 60,
      halfOpenAfterMs: 30_000,
      maxDeviationPercent: 10,
      metrics,
      circuitObserver,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns the rate from primary when healthy', async () => {
    primary.getRate.mockResolvedValue(1.25);

    const rate = await service.getRate();

    expect(rate).toBe(1.25);
    expect(primary.getRate).toHaveBeenCalledTimes(1);
    expect(secondary.getRate).not.toHaveBeenCalled();
    expect(metrics.onProviderFailure).not.toHaveBeenCalled();
  });

  it('falls through to secondary when primary fails', async () => {
    primary.getRate.mockRejectedValue(new Error('primary down'));
    secondary.getRate.mockResolvedValue(1.3);

    const rate = await service.getRate();

    expect(rate).toBe(1.3);
    expect(primary.getRate).toHaveBeenCalledTimes(1);
    expect(secondary.getRate).toHaveBeenCalledTimes(1);
    expect(metrics.onProviderFailure).toHaveBeenCalledWith('primary', expect.anything());
  });

  it('opens the circuit after a primary failure so the next call skips primary', async () => {
    primary.getRate.mockRejectedValue(new Error('primary down'));
    secondary.getRate.mockResolvedValue(1.3);

    await service.getRate();

    expect(circuitObserver.onCircuitOpen).toHaveBeenCalledTimes(1);

    primary.getRate.mockClear();
    secondary.getRate.mockClear();

    const rate = await service.getRate();

    expect(rate).toBe(1.3);
    expect(primary.getRate).not.toHaveBeenCalled();
    expect(secondary.getRate).toHaveBeenCalledTimes(1);
  });

  it('half-opens the circuit after halfOpenAfterMs and probes primary again', async () => {
    primary.getRate.mockRejectedValue(new Error('primary down'));
    secondary.getRate.mockResolvedValue(1.3);

    await service.getRate();
    expect(circuitObserver.onCircuitOpen).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000);

    primary.getRate.mockClear();
    secondary.getRate.mockClear();
    primary.getRate.mockResolvedValue(1.4);

    const rate = await service.getRate();

    expect(rate).toBe(1.4);
    expect(primary.getRate).toHaveBeenCalledTimes(1);
    expect(secondary.getRate).not.toHaveBeenCalled();
    expect(circuitObserver.onCircuitHalfOpen).toHaveBeenCalled();
  });

  it('serves stale cache when both providers fail', async () => {
    primary.getRate.mockResolvedValue(1.25);
    await service.getRate();

    vi.advanceTimersByTime(10_000);

    primary.getRate.mockRejectedValue(new Error('primary down'));
    secondary.getRate.mockRejectedValue(new Error('secondary down'));

    const rate = await service.getRate();

    expect(rate).toBe(1.25);
    expect(metrics.onStaleServed).toHaveBeenCalled();
  });

  it('throws when both providers fail and no stale cache exists', async () => {
    primary.getRate.mockRejectedValue(new Error('primary down'));
    secondary.getRate.mockRejectedValue(new Error('secondary down'));

    await expect(service.getRate()).rejects.toThrow(/no rate available/i);
  });

  it('rejects a stale cached rate beyond the max staleness threshold', async () => {
    primary.getRate.mockResolvedValue(1.25);
    await service.getRate();

    vi.advanceTimersByTime(61_000);

    primary.getRate.mockRejectedValue(new Error('primary down'));
    secondary.getRate.mockRejectedValue(new Error('secondary down'));

    await expect(service.getRate()).rejects.toThrow(/stale/i);
    expect(metrics.onRateRejected).toHaveBeenCalledWith('stale', expect.anything());
  });

  it('rejects a rate deviating beyond the sanity bound and fails over', async () => {
    primary.getRate.mockResolvedValue(1.25);
    await service.getRate();

    primary.getRate.mockClear();
    secondary.getRate.mockClear();

    primary.getRate.mockResolvedValue(2.0);
    secondary.getRate.mockResolvedValue(1.3);

    const rate = await service.getRate();

    expect(rate).toBe(1.3);
    expect(metrics.onRateRejected).toHaveBeenCalledWith('sanity', expect.anything());
    expect(secondary.getRate).toHaveBeenCalledTimes(1);
  });
});