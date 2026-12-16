import { describe, it, expect, vi, beforeEach } from 'vitest';
import { withAdvisoryLock } from '../distributed-lock';

type FakeClient = {
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
};

type FakePool = {
  connect: ReturnType<typeof vi.fn>;
};

/**
 * Build a fake pg Pool whose connect() resolves to a client with query() and
 * release() vi.fn mocks. `acquired` controls the result of the
 * pg_try_advisory_lock query.
 */
function makePool(acquired: boolean | (() => boolean)): FakePool {
  const client: FakeClient = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        const value = typeof acquired === 'function' ? acquired() : acquired;
        return { rows: [{ acquired: value }] };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };

  return {
    connect: vi.fn(async () => client),
  };
}

function getClient(pool: FakePool): FakeClient {
  return pool.connect.mock.results[0].value as Promise<FakeClient> extends Promise<infer T>
    ? T
    : never;
}

describe('withAdvisoryLock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs fn and releases the lock when acquired', async () => {
    const pool = makePool(true);
    const fn = vi.fn(async () => 'result');

    const result = await withAdvisoryLock(pool as never, 12345, fn);

    expect(result).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);

    const client = await pool.connect.mock.results[0].value;
    const sqls = client.query.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(sqls.some((sql: string) => sql.includes('pg_try_advisory_lock'))).toBe(true);
    expect(sqls.some((sql: string) => sql.includes('pg_advisory_unlock'))).toBe(true);

    const unlockCall = client.query.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes('pg_advisory_unlock'),
    );
    expect(unlockCall).toBeDefined();
    expect(unlockCall?.[1]).toEqual([12345]);

    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('skips fn when another replica already holds the lock', async () => {
    const pool = makePool(false);
    const fn = vi.fn(async () => 'result');

    const result = await withAdvisoryLock(pool as never, 12345, fn);

    expect(result).toBe(false);
    expect(fn).not.toHaveBeenCalled();

    const client = await pool.connect.mock.results[0].value;
    const sqls = client.query.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(sqls.some((sql: string) => sql.includes('pg_try_advisory_lock'))).toBe(true);
    expect(sqls.some((sql: string) => sql.includes('pg_advisory_unlock'))).toBe(false);

    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('makes the lock available again for the next poll after the holder releases it', async () => {
    let held = false;
    const pool = makePool(() => {
      if (held) return false;
      held = true;
      return true;
    });
    const fn = vi.fn(async () => 'result');

    const first = await withAdvisoryLock(pool as never, 12345, fn);
    expect(first).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);

    // Simulate the holder releasing the lock.
    held = false;

    const second = await withAdvisoryLock(pool as never, 12345, fn);
    expect(second).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('still releases the lock when fn throws', async () => {
    const pool = makePool(true);
    const error = new Error('boom');
    const fn = vi.fn(async () => {
      throw error;
    });

    await expect(withAdvisoryLock(pool as never, 12345, fn)).rejects.toThrow('boom');
    expect(fn).toHaveBeenCalledTimes(1);

    const client = await pool.connect.mock.results[0].value;
    const sqls = client.query.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(sqls.some((sql: string) => sql.includes('pg_advisory_unlock'))).toBe(true);

    const unlockCall = client.query.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes('pg_advisory_unlock'),
    );
    expect(unlockCall?.[1]).toEqual([12345]);

    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('produces exactly one job run when two replicas poll the same anchor concurrently', async () => {
    let held = false;
    const pool = makePool(() => {
      if (held) return false;
      held = true;
      return true;
    });
    const fn = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'result';
    });

    const [a, b] = await Promise.all([
      withAdvisoryLock(pool as never, 12345, fn),
      withAdvisoryLock(pool as never, 12345, fn),
    ]);

    expect(fn).toHaveBeenCalledTimes(1);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect([a, b].filter((v) => v === false)).toHaveLength(1);
  });
});