import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import crypto from 'crypto';

/**
 * Property-based tests for idempotency hash sensitivity using fast-check.
 *
 * Any change to the request body (or the client-supplied key) must produce a
 * different idempotency key, so a reused key with a modified payload is
 * detected as a conflict rather than silently replaying the old response.
 */

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`);
  return `{${entries.join(',')}}`;
}

function hashRequestBody(body: unknown): string {
  return crypto.createHash('sha256').update(canonicalize(body)).digest('hex');
}

function deriveIdempotencyKey(clientKey: string, body: unknown): string {
  return crypto
    .createHash('sha256')
    .update(`${clientKey}:${hashRequestBody(body)}`)
    .digest('hex');
}

const numRuns = Number(process.env.FC_NUM_RUNS ?? 1000);

const requestArb = fc.record({
  amount: fc.integer({ min: 1, max: 1_000_000_000 }),
  currency: fc.constantFrom('USD', 'EUR', 'NGN', 'KES'),
  recipient: fc.string({ minLength: 1, maxLength: 32 }),
});

describe('idempotency hash sensitivity properties', () => {
  it('any change to the request body produces a different idempotency key', () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        requestArb,
        fc.integer({ min: 1, max: 1_000_000_000 }),
        (clientKey, body, delta) => {
          const mutated = { ...body, amount: body.amount + delta };
          expect(deriveIdempotencyKey(clientKey, mutated)).not.toBe(
            deriveIdempotencyKey(clientKey, body)
          );
        }
      ),
      { numRuns }
    );
  });

  it('changing the client-supplied key produces a different idempotency key', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), requestArb, (keyA, keyB, body) => {
        fc.pre(keyA !== keyB);
        expect(deriveIdempotencyKey(keyA, body)).not.toBe(deriveIdempotencyKey(keyB, body));
      }),
      { numRuns }
    );
  });

  it('adding a field to the request body produces a different idempotency key', () => {
    fc.assert(
      fc.property(fc.uuid(), requestArb, fc.string({ minLength: 1, maxLength: 16 }), (clientKey, body, extra) => {
        const mutated = { ...body, extra };
        expect(deriveIdempotencyKey(clientKey, mutated)).not.toBe(
          deriveIdempotencyKey(clientKey, body)
        );
      }),
      { numRuns }
    );
  });
});
