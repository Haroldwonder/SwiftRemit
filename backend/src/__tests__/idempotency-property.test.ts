import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import crypto from 'crypto';

/**
 * Property-based tests for idempotency key derivation using fast-check.
 *
 * Mirrors the canonical-JSON hashing used by the API idempotency middleware
 * (api/src/middleware/idempotency.ts) and the Rust `compute_idempotency_hash`
 * helper: the same request must always produce the same idempotency key.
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
  memo: fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
});

describe('idempotency key derivation properties', () => {
  it('same request produces the same idempotency key', () => {
    fc.assert(
      fc.property(fc.uuid(), requestArb, (clientKey, body) => {
        expect(deriveIdempotencyKey(clientKey, body)).toBe(
          deriveIdempotencyKey(clientKey, { ...body })
        );
      }),
      { numRuns }
    );
  });

  it('key derivation is independent of object field ordering', () => {
    fc.assert(
      fc.property(fc.uuid(), requestArb, (clientKey, body) => {
        const reordered = Object.fromEntries(Object.entries(body).reverse());
        expect(deriveIdempotencyKey(clientKey, reordered)).toBe(
          deriveIdempotencyKey(clientKey, body)
        );
      }),
      { numRuns }
    );
  });
});
