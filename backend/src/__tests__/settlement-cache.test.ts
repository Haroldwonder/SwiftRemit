import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../correlation-id', () => ({
  createLogger: vi.fn(() => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })),
}));

import {
  getSettlementSimulationCache,
  addSettlementCacheHeaders,
  getCachedSettlementSimulation,
  type SettlementSimulationResult,
} from '../settlement-cache';

function makeResult(overrides: Partial<SettlementSimulationResult> = {}): SettlementSimulationResult {
  return {
    remittanceId: 1,
    amount: '100',
    asset: 'USDC',
    corridor: 'USD-NGN',
    fees: {
      platformFee: '1',
      integrationFee: '0.5',
      totalFee: '1.5',
    },
    netPayout: '98.5',
    estimatedTime: '30s',
    timestamp: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('settlement-cache', () => {
  beforeEach(() => {
    const cache = getSettlementSimulationCache();
    cache.clear();
    cache.resetStats();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('SettlementSimulationCache', () => {
    it('caches a simulation result and returns the same result from cache', () => {
      const cache = getSettlementSimulationCache();
      const result = makeResult();

      expect(cache.get('100', 'USDC', 'USD-NGN')).toBeNull();

      cache.set('100', 'USDC', 'USD-NGN', result);

      const cached = cache.get('100', 'USDC', 'USD-NGN');
      expect(cached).toEqual(result);
      expect(cached).toBe(result);
    });

    it('keeps separate cache entries for different assets and corridors', () => {
      const cache = getSettlementSimulationCache();
      const usdcResult = makeResult({ asset: 'USDC', corridor: 'USD-NGN' });
      const eurResult = makeResult({ asset: 'EURC', corridor: 'EUR-NGN' });
      const otherCorridorResult = makeResult({ asset: 'USDC', corridor: 'USD-KES' });

      cache.set('100', 'USDC', 'USD-NGN', usdcResult);
      cache.set('100', 'EURC', 'EUR-NGN', eurResult);
      cache.set('100', 'USDC', 'USD-KES', otherCorridorResult);

      expect(cache.get('100', 'USDC', 'USD-NGN')).toBe(usdcResult);
      expect(cache.get('100', 'EURC', 'EUR-NGN')).toBe(eurResult);
      expect(cache.get('100', 'USDC', 'USD-KES')).toBe(otherCorridorResult);
      expect(cache.get('100', 'EURC', 'USD-KES')).toBeNull();
    });

    it('tracks hits, misses, entries and hit rate in stats', () => {
      const cache = getSettlementSimulationCache();
      const result = makeResult();

      cache.get('100', 'USDC', 'USD-NGN');
      cache.set('100', 'USDC', 'USD-NGN', result);
      cache.get('100', 'USDC', 'USD-NGN');

      const stats = cache.getStats();
      expect(stats.entries).toBe(1);
      expect(stats.hits).toBe(1);
      expect(stats.misses).toBe(1);
      expect(stats.hitRate).toBe('50.00%');
      expect(stats.ttl).toBe(30);
    });

    it('reports N/A hit rate when there have been no lookups', () => {
      const cache = getSettlementSimulationCache();
      expect(cache.getStats().hitRate).toBe('N/A%');
    });

    it('clears all entries and resets statistics', () => {
      const cache = getSettlementSimulationCache();
      cache.set('100', 'USDC', 'USD-NGN', makeResult());
      cache.get('100', 'USDC', 'USD-NGN');

      cache.clear();
      cache.resetStats();

      expect(cache.get('100', 'USDC', 'USD-NGN')).toBeNull();
      const stats = cache.getStats();
      expect(stats.entries).toBe(0);
      expect(stats.hits).toBe(0);
      expect(stats.misses).toBe(1);
    });

    it('expires entries after the 30s TTL', () => {
      vi.useFakeTimers();
      const cache = getSettlementSimulationCache();
      cache.set('100', 'USDC', 'USD-NGN', makeResult());

      vi.advanceTimersByTime(31_000);

      expect(cache.get('100', 'USDC', 'USD-NGN')).toBeNull();
    });
  });

  describe('getCachedSettlementSimulation', () => {
    it('runs the simulation once and serves subsequent calls from cache', async () => {
      const result = makeResult();
      const simulationFn = vi.fn(async () => result);

      const first = await getCachedSettlementSimulation('100', 'USDC', 'USD-NGN', simulationFn);
      const second = await getCachedSettlementSimulation('100', 'USDC', 'USD-NGN', simulationFn);

      expect(simulationFn).toHaveBeenCalledTimes(1);
      expect(first).toBe(result);
      expect(second).toBe(result);
    });

    it('runs the simulation separately for different assets and corridors', async () => {
      const usdcResult = makeResult({ asset: 'USDC', corridor: 'USD-NGN' });
      const eurResult = makeResult({ asset: 'EURC', corridor: 'EUR-NGN' });
      const simulationFn = vi
        .fn<() => Promise<SettlementSimulationResult>>()
        .mockResolvedValueOnce(usdcResult)
        .mockResolvedValueOnce(eurResult);

      const first = await getCachedSettlementSimulation('100', 'USDC', 'USD-NGN', simulationFn);
      const second = await getCachedSettlementSimulation('100', 'EURC', 'EUR-NGN', simulationFn);

      expect(simulationFn).toHaveBeenCalledTimes(2);
      expect(first).toBe(usdcResult);
      expect(second).toBe(eurResult);
    });
  });

  describe('addSettlementCacheHeaders', () => {
    it('sets Cache-Control and Expires headers with the default max age', () => {
      const res = { set: vi.fn() };
      const next = vi.fn();
      const middleware = addSettlementCacheHeaders();

      middleware({}, res, next);

      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'public, max-age=30, must-revalidate');
      expect(res.set).toHaveBeenCalledWith('Expires', expect.any(String));
      const expires = res.set.mock.calls.find(([name]) => name === 'Expires')?.[1] as string;
      expect(new Date(expires).getTime()).toBeGreaterThan(Date.now());
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('honours a custom max age', () => {
      const res = { set: vi.fn() };
      const next = vi.fn();
      const middleware = addSettlementCacheHeaders(120);

      middleware({}, res, next);

      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'public, max-age=120, must-revalidate');
      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});
