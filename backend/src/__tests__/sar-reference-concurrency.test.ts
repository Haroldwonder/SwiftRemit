/**
 * SR-112 — SAR reference allocation concurrency tests.
 *
 * `SarWorkflowService.nextReference` claims the next sequence number for the
 * current calendar year with a single upsert against `sar_reference_counters`.
 * The stub below models that statement the way Postgres does: the counter row
 * is locked for the duration of the statement, so concurrent callers are
 * serialized and each receives a distinct, monotonically increasing sequence.
 */

import { describe, it, expect } from 'vitest';

import { MIN_NARRATIVE_LENGTH, SarWorkflowService } from '../aml/sar-workflow';

// ---------------------------------------------------------------------------
// Query stub: matches on a SQL fragment and returns canned rows.
// ---------------------------------------------------------------------------

interface Stubbed {
  match: string;
  rows?: any[];
  rowCount?: number;
  throws?: Error;
}

class FakeDb {
  readonly calls: Array<{ text: string; params: unknown[] }> = [];
  private stubs: Stubbed[] = [];

  on(match: string, rows: any[] = [], rowCount?: number): this {
    this.stubs.push({ match, rows, rowCount });
    return this;
  }

  onThrow(match: string, error: Error): this {
    this.stubs.push({ match, throws: error });
    return this;
  }

  async query<R = any>(text: string, params: unknown[] = []): Promise<{ rows: R[]; rowCount: number }> {
    this.calls.push({ text, params });
    const normalized = text.replace(/\s+/g, ' ');
    const stub = this.stubs.find((s) => normalized.includes(s.match));
    if (stub?.throws) throw stub.throws;
    const rows = (stub?.rows ?? []) as R[];
    return { rows, rowCount: stub?.rowCount ?? rows.length };
  }

  /** Queries whose text contains `fragment`. */
  find(fragment: string): Array<{ text: string; params: unknown[] }> {
    return this.calls.filter((c) => c.text.replace(/\s+/g, ' ').includes(fragment));
  }
}

/**
 * In-memory `sar_reference_counters` table. The upsert is applied atomically
 * (no await between read and write), mirroring the row lock Postgres takes on
 * the year's counter row.
 */
class CounterDb extends FakeDb {
  private readonly counters = new Map<number, number>();

  override async query<R = any>(
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number }> {
    if (text.includes('INSERT INTO sar_reference_counters')) {
      this.calls.push({ text, params });
      const year = Number(params[0]);
      const next = (this.counters.get(year) ?? 0) + 1;
      this.counters.set(year, next);
      return { rows: [{ last_sequence: next }] as unknown as R[], rowCount: 1 };
    }
    return super.query<R>(text, params);
  }
}

const AT = new Date('2026-06-01T12:00:00Z');
const fixedNow = () => AT;
const narrative = 'x'.repeat(MIN_NARRATIVE_LENGTH);

function escalatedAlerts(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    status: 'escalated',
    transaction_id: `tx-${i + 1}`,
    details: {},
  }));
}

function draftInput(alertIds: number[]) {
  return {
    jurisdiction: 'US',
    subjectId: 'G1',
    alertIds,
    narrative,
    preparedBy: 'officer-1',
  };
}

// ===========================================================================
// Reference allocation
// ===========================================================================

describe('SR-112 SAR reference allocation', () => {
  it('assigns distinct references to two concurrent createFromAlerts() calls', async () => {
    const db = new CounterDb()
      .on('FROM aml_alerts WHERE id = ANY', escalatedAlerts(2))
      .on('COALESCE(SUM(amount_in), 0)', [{ total: '100' }])
      .on('INSERT INTO sar_reports', [{ id: 1, status: 'draft' }]);

    const service = new SarWorkflowService(db, fixedNow);

    const [first, second] = await Promise.all([
      service.createFromAlerts(draftInput([1])),
      service.createFromAlerts(draftInput([2])),
    ]);

    const references = db
      .find('INSERT INTO sar_reports')
      .map((call) => call.params[0] as string);

    expect(references).toHaveLength(2);
    expect(new Set(references).size).toBe(2);
    expect(references).toEqual(['SAR-2026-0001', 'SAR-2026-0002']);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
  });

  it('keeps the same-year sequence continuous across many sequential SARs', async () => {
    const total = 25;
    const db = new CounterDb()
      .on('FROM aml_alerts WHERE id = ANY', escalatedAlerts(total))
      .on('COALESCE(SUM(amount_in), 0)', [{ total: '100' }])
      .on('INSERT INTO sar_reports', [{ id: 1, status: 'draft' }]);

    const service = new SarWorkflowService(db, fixedNow);

    for (let i = 0; i < total; i += 1) {
      await service.createFromAlerts(draftInput([i + 1]));
    }

    const references = db
      .find('INSERT INTO sar_reports')
      .map((call) => call.params[0] as string);

    expect(references).toHaveLength(total);
    expect(new Set(references).size).toBe(total);
    expect(references).toEqual(
      Array.from({ length: total }, (_, i) => `SAR-2026-${String(i + 1).padStart(4, '0')}`),
    );
  });

  it('allocates one counter row per year and resets the sequence on a new year', async () => {
    const db = new CounterDb()
      .on('FROM aml_alerts WHERE id = ANY', escalatedAlerts(2))
      .on('COALESCE(SUM(amount_in), 0)', [{ total: '100' }])
      .on('INSERT INTO sar_reports', [{ id: 1, status: 'draft' }]);

    const service2026 = new SarWorkflowService(db, fixedNow);
    await service2026.createFromAlerts(draftInput([1]));

    const service2027 = new SarWorkflowService(db, () => new Date('2027-01-02T00:00:00Z'));
    await service2027.createFromAlerts(draftInput([2]));

    const references = db
      .find('INSERT INTO sar_reports')
      .map((call) => call.params[0] as string);

    expect(references).toEqual(['SAR-2026-0001', 'SAR-2027-0001']);
    expect(db.find('INSERT INTO sar_reference_counters')).toHaveLength(2);
  });
});
