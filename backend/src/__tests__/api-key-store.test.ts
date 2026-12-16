import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { generateApiKey, hashApiKey } from '../middleware/api-key-store';

describe('generateApiKey', () => {
  it('starts with the sr_live_ prefix', () => {
    const key = generateApiKey();
    expect(key.startsWith('sr_live_')).toBe(true);
  });

  it('is at least 40 characters long', () => {
    const key = generateApiKey();
    expect(key.length).toBeGreaterThanOrEqual(40);
  });

  it('produces different values on each call', () => {
    const count = 10;
    const keys = Array.from({ length: count }, () => generateApiKey());
    expect(new Set(keys).size).toBe(count);
  });
});

describe('hashApiKey', () => {
  it('returns a 64-character lowercase hex string (SHA-256)', () => {
    const hash = hashApiKey('sr_live_example_key_value_1234567890');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same input', () => {
    const key = 'sr_live_deterministic_test_key_1234567890';
    expect(hashApiKey(key)).toBe(hashApiKey(key));
  });

  it('produces different hashes for different inputs', () => {
    const hashA = hashApiKey('sr_live_key_one_1234567890abcdef');
    const hashB = hashApiKey('sr_live_key_two_1234567890abcdef');
    expect(hashA).not.toBe(hashB);
  });

  it('is non-reversible — plaintext is not recoverable from the hash', () => {
    const key = generateApiKey();
    const hash = hashApiKey(key);
    expect(hash).not.toContain(key);
    expect(hash).not.toBe(key);
  });

  it('matches a precomputed SHA-256 hex digest', () => {
    const input = 'sr_live_known_input_for_sha256_check';
    const expected = createHash('sha256').update(input).digest('hex');
    expect(hashApiKey(input)).toBe(expected);
  });
});