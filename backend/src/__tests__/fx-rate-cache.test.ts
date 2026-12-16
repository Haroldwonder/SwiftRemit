import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock axios before importing modules that use it
vi.mock('axios', () => {
  const isAxiosError = (err: unknown): boolean =>
    Boolean(err && typeof err === 'object' && (err as { isAxiosError?: boolean }).isAxiosError);
  return {
    default: {
      get: vi.fn(),
      isAxiosError,
    },
    isAxiosError,
  };
});

// Controllable failover service mock
const getRateMock = vi.fn();
const resetFailoverFxServiceMock = vi.fn();

vi.mock('../fx-provider', () => ({
  getFailoverFxService: vi.fn(() => ({
    getRate: getRateMock,
  })),
  resetFailoverFxService: (...args: unknown[]) => resetFailoverFxServiceMock(...args),
}));

// Secrets manager mock
vi.mock('../secrets-manager', () => ({
  getSecret: vi.fn(async () => 'test-secret'),
  getSecretsManager: vi.fn(() => ({
    getSecret: vi.fn(async () => 'test-secret'),
  })),
}));

import { FxRateCache } from '../fx-rate-cache';
import { getFailoverFxService } from '../fx-provider';

describe('FxRateCache', () => {
  let cache: FxRateCache;

  beforeEach(() => {
    vi.clearAllMocks();
    getRateMock.mockReset();
    resetFailoverFxServiceMock.mockReset();
    cache = new FxRateCache({ ttlSeconds: 60 });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('getCurrentRate', () => {
    it('fetches the rate from the provider on a cache miss and returns cached: false', async () => {
      getRateMock.mockResolvedValueOnce({ rate: 0.92, source: 'primary' });

      const result = await cache.getCurrentRate('USD', 'EUR');

      expect(getFailoverFxService).toHaveBeenCalled();
      expect(getRateMock).toHaveBeenCalledTimes(1);
      expect(getRateMock).toHaveBeenCalledWith('USD', 'EUR');
      expect(result.rate).toBe(0.92);
      expect(result.cached).toBe(false);
    });

    it('returns the cached rate on a cache hit without calling the provider again', async () => {
      getRateMock.mockResolvedValueOnce({ rate: 0.92, source: 'primary' });

      const first = await cache.getCurrentRate('USD', 'EUR');
      const second = await cache.getCurrentRate('USD', 'EUR');

      expect(first.cached).toBe(false);
      expect(second.cached).toBe(true);
      expect(second.rate).toBe(0.92);
      expect(getRateMock).toHaveBeenCalledTimes(1);
    });

    it('normalizes currency codes to uppercase and shares the same cache key', async () => {
      getRateMock.mockResolvedValueOnce({ rate: 0.92, source: 'primary' });

      const lower = await cache.getCurrentRate('usd', 'eur');
      const upper = await cache.getCurrentRate('USD', 'EUR');

      expect(getRateMock).toHaveBeenCalledTimes(1);
      expect(getRateMock).toHaveBeenCalledWith('USD', 'EUR');
      expect(lower.rate).toBe(0.92);
      expect(upper.rate).toBe(0.92);
      expect(upper.cached).toBe(true);
    });

    it('throws when the provider rejects with a non-axios error', async () => {
      getRateMock.mockRejectedValueOnce(new Error('Rate not found for USD/EUR'));

      await expect(cache.getCurrentRate('USD', 'EUR')).rejects.toThrow(
        /Rate not found for USD\/EUR/
      );
    });

    it('throws when the rate is not found in the API response', async () => {
      getRateMock.mockRejectedValueOnce(new Error('Rate not found'));

      await expect(cache.getCurrentRate('USD', 'ZZZ')).rejects.toThrow(/Rate not found/);
    });

    it('falls back to the secondary provider before using the last known rate', async () => {
      // Seed a last-known rate first
      getRateMock.mockResolvedValueOnce({ rate: 0.90, source: 'primary' });
      await cache.getCurrentRate('USD', 'EUR');

      // Expire the cache so the next call is a miss
      vi.useFakeTimers();
      vi.advanceTimersByTime(61_000);

      // Primary fails, secondary succeeds
      getRateMock.mockResolvedValueOnce({ rate: 0.93, source: 'secondary' });

      const result = await cache.getCurrentRate('USD', 'EUR');

      expect(result.rate).toBe(0.93);
      expect(result.source).toBe('secondary');
      expect(result.stale).not.toBe(true);
    });

    it('uses the last known rate when both providers fail and marks it stale', async () => {
      // Seed a last-known rate
      getRateMock.mockResolvedValueOnce({ rate: 0.90, source: 'primary' });
      await cache.getCurrentRate('USD', 'EUR');

      // Expire the cache
      vi.useFakeTimers();
      vi.advanceTimersByTime(61_000);

      // Both providers fail
      getRateMock.mockRejectedValueOnce(new Error('Primary provider failed'));
      getRateMock.mockRejectedValueOnce(new Error('Secondary provider failed'));

      const result = await cache.getCurrentRate('USD', 'EUR');

      expect(result.rate).toBe(0.90);
      expect(result.stale).toBe(true);
      expect(result.stale_age_seconds).toBeGreaterThanOrEqual(60);
    });

    it('throws when the external API fails and no stale rate exists', async () => {
      getRateMock.mockRejectedValueOnce(new Error('External API failure'));

      await expect(cache.getCurrentRate('USD', 'EUR')).rejects.toThrow(/External API failure/);
    });
  });
});