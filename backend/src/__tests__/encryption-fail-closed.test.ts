import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  encryptColumn,
  decryptColumn,
  isEncrypted,
} from '../utils/encryption';

const HEX_KEY = 'a'.repeat(64);
const STRING_KEY = 'my-arbitrary-length-secret-key';

describe('encryption fail-closed behavior', () => {
  let originalNodeEnv: string | undefined;
  let originalEncryptionKey: string | undefined;

  beforeEach(() => {
    originalNodeEnv = process.env.NODE_ENV;
    originalEncryptionKey = process.env.ENCRYPTION_KEY;
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }

    if (originalEncryptionKey === undefined) {
      delete process.env.ENCRYPTION_KEY;
    } else {
      process.env.ENCRYPTION_KEY = originalEncryptionKey;
    }
  });

  describe('outside test env without ENCRYPTION_KEY', () => {
    it.each(['production', 'development'])(
      'encryptColumn throws mentioning ENCRYPTION_KEY in %s',
      (env) => {
        process.env.NODE_ENV = env;
        delete process.env.ENCRYPTION_KEY;

        expect(() => encryptColumn('secret')).toThrow(/ENCRYPTION_KEY/);
      }
    );

    it.each(['production', 'development'])(
      'decryptColumn throws mentioning ENCRYPTION_KEY in %s',
      (env) => {
        // Build a valid enc:v1 payload while a key is available.
        process.env.NODE_ENV = 'test';
        process.env.ENCRYPTION_KEY = HEX_KEY;
        const payload = encryptColumn('secret');

        process.env.NODE_ENV = env;
        delete process.env.ENCRYPTION_KEY;

        expect(() => decryptColumn(payload)).toThrow(/ENCRYPTION_KEY/);
      }
    );

    it('does not silently fall back to a known default key', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.ENCRYPTION_KEY;

      expect(() => encryptColumn('secret')).toThrow();
    });
  });

  describe('with ENCRYPTION_KEY set', () => {
    it.each([
      ['test', HEX_KEY],
      ['development', HEX_KEY],
      ['production', HEX_KEY],
      ['test', STRING_KEY],
      ['development', STRING_KEY],
      ['production', STRING_KEY],
    ])(
      'round-trips in NODE_ENV=%s with key %s',
      (env, key) => {
        process.env.NODE_ENV = env;
        process.env.ENCRYPTION_KEY = key;

        const encrypted = encryptColumn('secret');
        expect(encrypted).not.toBe('secret');
        expect(isEncrypted(encrypted)).toBe(true);
        expect(decryptColumn(encrypted)).toBe('secret');
      }
    );
  });

  describe('in test env without ENCRYPTION_KEY', () => {
    it('still encrypts and decrypts via the test-only derived key', () => {
      process.env.NODE_ENV = 'test';
      delete process.env.ENCRYPTION_KEY;

      const encrypted = encryptColumn('secret');
      expect(encrypted).not.toBe('secret');
      expect(isEncrypted(encrypted)).toBe(true);
      expect(decryptColumn(encrypted)).toBe('secret');
    });
  });

  describe('pass-through and isEncrypted', () => {
    it('passes null and undefined through encryptColumn and decryptColumn', () => {
      process.env.NODE_ENV = 'production';
      process.env.ENCRYPTION_KEY = HEX_KEY;

      expect(encryptColumn(null)).toBeNull();
      expect(encryptColumn(undefined)).toBeUndefined();
      expect(decryptColumn(null)).toBeNull();
      expect(decryptColumn(undefined)).toBeUndefined();
    });

    it('isEncrypted returns false for plaintext and non-strings', () => {
      expect(isEncrypted('plain text')).toBe(false);
      expect(isEncrypted('')).toBe(false);
      expect(isEncrypted(null)).toBe(false);
      expect(isEncrypted(undefined)).toBe(false);
      expect(isEncrypted(123)).toBe(false);
    });

    it('isEncrypted returns true for enc:v1 payloads', () => {
      process.env.NODE_ENV = 'test';
      process.env.ENCRYPTION_KEY = HEX_KEY;

      const encrypted = encryptColumn('secret');
      expect(isEncrypted(encrypted)).toBe(true);
    });
  });
});