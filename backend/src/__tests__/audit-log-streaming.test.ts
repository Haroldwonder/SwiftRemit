import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockQuery = vi.fn();

vi.mock('../db', () => ({
  pool: {
    query: (...args: unknown[]) => mockQuery(...args),
    connect: vi.fn(),
  },
  query: (...args: unknown[]) => mockQuery(...args),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface FakeRes {
  statusCode: number;
  headers: Record<string, string>;
  chunks: string[];
  ended: boolean;
  headersSent: boolean;
  status: (code: number) => FakeRes;
  setHeader: (name: string, value: string) => void;
  getHeader: (name: string) => string | undefined;
  write: (chunk: string) => boolean;
  end: (chunk?: string) => void;
  json: (body: unknown) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => FakeRes;
  once: (event: string, listener: (...args: unknown[]) => void) => FakeRes;
  emit: (event: string, ...args: unknown[]) => boolean;
}

function createFakeRes(): FakeRes {
  const emitter = new EventEmitter();
  const res: FakeRes = {
    statusCode: 200,
    headers: {},
    chunks: [],
    ended: false,
    headersSent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return res.headers[name.toLowerCase()];
    },
    write(chunk: string) {
      res.headersSent = true;
      res.chunks.push(String(chunk));
      return true;
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        res.chunks.push(String(chunk));
      }
      res.ended = true;
      res.headersSent = true;
      emitter.emit('finish');
    },
    json(body: unknown) {
      res.headersSent = true;
      res.chunks.push(JSON.stringify(body));
      res.ended = true;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return res;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      emitter.once(event, listener);
      return res;
    },
    emit(event: string, ...args: unknown[]) {
      return emitter.emit(event, ...args);
    },
  };
  return res;
}

function createFakeReq(query: Record<string, string | undefined>): any {
  return {
    method: 'GET',
    url: '/admin/audit-log/export',
    query,
    headers: {},
    on: vi.fn(),
    once: vi.fn(),
    emit: vi.fn(),
  };
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function isoToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function makeRow(i: number) {
  return {
    id: i,
    actor_id: `actor-${i}`,
    action: 'update',
    resource_type: 'invoice',
    resource_id: `inv-${i}`,
    metadata: { index: i },
    created_at: new Date(Date.UTC(2024, 0, 1, 0, 0, i)).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Module under test (loaded after mocks are registered)
// ---------------------------------------------------------------------------

let exportAuditLog: (req: any, res: any) => Promise<void>;
let MAX_EXPORT_ROWS: number;

beforeEach(async () => {
  vi.resetModules();
  mockQuery.mockReset();
  const mod = await import('../admin-audit-log');
  exportAuditLog = (mod as any).exportAuditLog ?? (mod as any).default;
  MAX_EXPORT_ROWS =
    (mod as any).MAX_EXPORT_ROWS ??
    (mod as any).AUDIT_LOG_EXPORT_MAX_ROWS ??
    (mod as any).EXPORT_ROW_CAP ??
    10000;
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('audit-log export streaming', () => {
  it('rejects export without a date range (400)', async () => {
    const req = createFakeReq({});
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects export with only a start date (400)', async () => {
    const req = createFakeReq({ from: isoDaysAgo(7) });
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects export with only an end date (400)', async () => {
    const req = createFakeReq({ to: isoToday() });
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects export with a date range exceeding 90 days (400)', async () => {
    const req = createFakeReq({ from: isoDaysAgo(91), to: isoToday() });
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('accepts export with a valid date range of 90 days or fewer', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const req = createFakeReq({ from: isoDaysAgo(90), to: isoToday() });
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(200);
    expect(mockQuery).toHaveBeenCalled();
  });

  it('returns 413 when the row count exceeds the cap', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: String(MAX_EXPORT_ROWS + 1) }] });

    const req = createFakeReq({ from: isoDaysAgo(7), to: isoToday() });
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(413);
    // Should not attempt to stream rows once the cap is exceeded.
    expect(res.chunks.join('')).not.toContain('"id"');
  });

  it('returns 200 when the row count equals exactly the cap', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: String(MAX_EXPORT_ROWS) }] });
    mockQuery.mockResolvedValueOnce({ rows: [makeRow(1)] });

    const req = createFakeReq({ from: isoDaysAgo(7), to: isoToday() });
    const res = createFakeRes();

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(200);
  });

  it('streams rows as NDJSON without buffering the full result set', async () => {
    const totalRows = 5;

    mockQuery.mockResolvedValueOnce({ rows: [{ count: String(totalRows) }] });

    // Provide an async iterator that yields rows one at a time so we can
    // observe that res.write is called incrementally as rows are pulled.
    const writeOrder: number[] = [];
    let pulled = 0;

    const asyncRows = {
      async *[Symbol.asyncIterator]() {
        for (let i = 1; i <= totalRows; i++) {
          pulled += 1;
          yield makeRow(i);
        }
      },
    };

    mockQuery.mockResolvedValueOnce(asyncRows as any);

    const req = createFakeReq({ from: isoDaysAgo(7), to: isoToday() });
    const res = createFakeRes();

    const originalWrite = res.write.bind(res);
    res.write = (chunk: string) => {
      writeOrder.push(pulled);
      return originalWrite(chunk);
    };

    await exportAuditLog(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.ended).toBe(true);

    const body = res.chunks.join('');
    const lines = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    expect(lines).toHaveLength(totalRows);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(parsed).toHaveProperty('id');
      expect(parsed).toHaveProperty('action');
    }

    // Incremental streaming: writes must happen as rows are pulled, not only
    // after the entire result set has been collected.
    expect(writeOrder.length).toBeGreaterThan(0);
    expect(writeOrder[0]).toBeLessThan(totalRows);
    expect(Math.min(...writeOrder)).toBeLessThan(totalRows);
  });
});