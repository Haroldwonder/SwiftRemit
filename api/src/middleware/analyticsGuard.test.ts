import { describe, it, expect } from 'vitest';
import {
  validateAnalyticsParams,
  MAX_RANGE_DAYS,
  VALID_GRANULARITIES,
} from './analyticsGuard';

describe('validateAnalyticsParams (SR-055)', () => {
  it('accepts a valid bounded range', () => {
    const result = validateAnalyticsParams('2026-01-01', '2026-01-31', 'day');
    expect(result.start).toEqual(new Date('2026-01-01'));
    expect(result.end).toEqual(new Date('2026-01-31'));
    expect(result.granularity).toBe('day');
  });

  it('defaults granularity to day when omitted', () => {
    const result = validateAnalyticsParams('2026-01-01', '2026-01-31', undefined);
    expect(result.granularity).toBe('day');
  });

  it('accepts every valid granularity', () => {
    for (const gran of VALID_GRANULARITIES) {
      expect(validateAnalyticsParams('2026-01-01', '2026-01-31', gran).granularity).toBe(gran);
    }
  });

  it('rejects missing dates', () => {
    expect(() => validateAnalyticsParams(undefined, '2026-01-31', 'day')).toThrow(
      /start_date and end_date are required/,
    );
    expect(() => validateAnalyticsParams('2026-01-01', undefined, 'day')).toThrow(
      /start_date and end_date are required/,
    );
  });

  it('rejects invalid date format', () => {
    expect(() => validateAnalyticsParams('not-a-date', '2026-01-31', 'day')).toThrow(
      /Invalid date format/,
    );
    expect(() => validateAnalyticsParams('2026-01-01', 'nope', 'day')).toThrow(
      /Invalid date format/,
    );
  });

  it('rejects end before start', () => {
    expect(() => validateAnalyticsParams('2026-02-01', '2026-01-01', 'day')).toThrow(
      /end_date must be after start_date/,
    );
  });

  it('rejects ranges exceeding MAX_RANGE_DAYS', () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const end = new Date(start.getTime() + (MAX_RANGE_DAYS + 1) * 24 * 60 * 60 * 1000);
    expect(() =>
      validateAnalyticsParams(start.toISOString(), end.toISOString(), 'day'),
    ).toThrow(/Time range cannot exceed/);
  });

  it('rejects invalid granularity', () => {
    expect(() => validateAnalyticsParams('2026-01-01', '2026-01-31', 'year')).toThrow(
      /Invalid granularity/,
    );
  });
});
