import { describe, it, expect, vi } from 'vitest';
import {
  purgeExpiredPersonalData,
  checkAmlLegalHold,
  RETENTION_POLICIES,
} from '../privacy/retention-service';

// ── DB mock factory ────────────────────────────────────────────────────────────

type QueryResult = { rowCount: number | null; rows?: unknown[] };

function makePool(results: Array<QueryResult | Error>) {
  let callIndex = 0;
  return {
    query: vi.fn(async () => {
      const result = results[callIndex] ?? { rowCount: 0, rows: [] };
      callIndex++;
      if (result instanceof Error) throw result;
      return { rows: result.rows ?? [], rowCount: result.rowCount };
    }),
  };
}

// ── purgeExpiredPersonalData ──────────────────────────────────────────────────

describe('purgeExpiredPersonalData', () => {
  it('returns zero counts when no pool is supplied (documents the pre-fix bug)', async () => {
    const report = await purgeExpiredPersonalData();

    expect(report.auditLogsAnonymized).toBe(0);
    expect(report.transientKycPurged).toBe(0);
    expect(report.revokedConsentsPurged).toBe(0);
    expect(report.amlHoldRecordsRetained).toBe(0);
    expect(report.errors).toEqual([]);
    expect(typeof report.timestamp).toBe('string');
  });

  it('reports the exact rowCount returned by each purge query', async () => {
    const pool = makePool([
      { rowCount: 7 },
      { rowCount: 3 },
      { rowCount: 12 },
    ]);

    const report = await purgeExpiredPersonalData(pool as any);

    expect(pool.query).toHaveBeenCalledTimes(3);
    expect(report.auditLogsAnonymized).toBe(7);
    expect(report.transientKycPurged).toBe(3);
    expect(report.revokedConsentsPurged).toBe(12);
    expect(report.errors).toEqual([]);
  });

  it('treats a null rowCount as zero', async () => {
    const pool = makePool([
      { rowCount: null },
      { rowCount: null },
      { rowCount: null },
    ]);

    const report = await purgeExpiredPersonalData(pool as any);

    expect(report.auditLogsAnonymized).toBe(0);
    expect(report.transientKycPurged).toBe(0);
    expect(report.revokedConsentsPurged).toBe(0);
    expect(report.errors).toEqual([]);
  });

  it('records a per-category error without aborting the remaining purges', async () => {
    const pool = makePool([
      new Error('audit table locked'),
      { rowCount: 4 },
      { rowCount: 9 },
    ]);

    const report = await purgeExpiredPersonalData(pool as any);

    expect(pool.query).toHaveBeenCalledTimes(3);
    expect(report.auditLogsAnonymized).toBe(0);
    expect(report.transientKycPurged).toBe(4);
    expect(report.revokedConsentsPurged).toBe(9);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('Audit log purge error');
    expect(report.errors[0]).toContain('audit table locked');
  });

  it('records errors for every failing category independently', async () => {
    const pool = makePool([
      new Error('audit failure'),
      new Error('kyc failure'),
      new Error('consent failure'),
    ]);

    const report = await purgeExpiredPersonalData(pool as any);

    expect(pool.query).toHaveBeenCalledTimes(3);
    expect(report.auditLogsAnonymized).toBe(0);
    expect(report.transientKycPurged).toBe(0);
    expect(report.revokedConsentsPurged).toBe(0);
    expect(report.errors).toHaveLength(3);
    expect(report.errors[0]).toContain('Audit log purge error');
    expect(report.errors[1]).toContain('Transient KYC purge error');
    expect(report.errors[2]).toContain('Revoked consent purge error');
  });
});

// ── checkAmlLegalHold ─────────────────────────────────────────────────────────

describe('checkAmlLegalHold', () => {
  it('places recent activity on hold', () => {
    const result = checkAmlLegalHold(new Date());
    expect(result.onHold).toBe(true);
    expect(result.reason).toContain('legal hold');
  });

  it('releases the hold once the retention window has elapsed', () => {
    const retentionMs =
      RETENTION_POLICIES.AML_LEGAL_HOLD.retentionDays * 24 * 60 * 60 * 1000;
    const result = checkAmlLegalHold(new Date(Date.now() - retentionMs - 1000));
    expect(result.onHold).toBe(false);
    expect(result.reason).toBe('Legal hold period expired.');
  });
});
