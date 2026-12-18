import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_RECIPIENTS_KEY,
  clearRecipients,
  loadRecipients,
  recipientsKey,
  saveRecipients,
  type SavedRecipient,
} from '../recipientStorage';

const alice = 'GWALLET_A';
const bob = 'GWALLET_B';
const recipient: SavedRecipient = {
  id: 1, name: 'Ada', address: 'GADA', country: 'NG', memo: 'Family',
};
const other: SavedRecipient = { id: '2', name: 'Sam', address: 'GSAM', country: 'GB' };

describe('recipientStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each([undefined, null, ''])('returns nothing and persists nothing without a wallet (%s)', (wallet) => {
    expect(saveRecipients(wallet, [recipient])).toBe(false);
    expect(loadRecipients(wallet)).toEqual({ recipients: [], ok: true });
    expect(localStorage.length).toBe(0);
  });

  it('round-trips per wallet without exposing another wallet’s contacts', () => {
    expect(saveRecipients(alice, [recipient])).toBe(true);
    expect(loadRecipients(bob)).toEqual({ recipients: [], ok: true });
    expect(saveRecipients(bob, [other])).toBe(true);
    expect(loadRecipients(alice)).toEqual({ recipients: [recipient], ok: true });
    expect(loadRecipients(bob)).toEqual({ recipients: [other], ok: true });
  });

  it('returns ok:false instead of throwing when storage is blocked', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    expect(loadRecipients(alice)).toEqual({ recipients: [], ok: false });
    expect(saveRecipients(alice, [recipient])).toBe(false);
    expect(() => clearRecipients()).not.toThrow();
  });

  it('handles a missing window during server-side rendering', () => {
    vi.stubGlobal('window', undefined);
    expect(loadRecipients(alice)).toEqual({ recipients: [], ok: false });
    expect(saveRecipients(alice, [recipient])).toBe(false);
  });

  it('reports unreadable storage separately from an empty list', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('Access denied');
    });
    expect(loadRecipients(alice)).toEqual({ recipients: [], ok: false });
  });

  it('returns false when a write fails and preserves the previous list', () => {
    saveRecipients(alice, [recipient]);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    expect(saveRecipients(alice, [other])).toBe(false);
    expect(loadRecipients(alice).recipients).toEqual([recipient]);
  });

  it.each(['{invalid', '{}', 'null'])('treats invalid JSON or non-array data as empty (%s)', (raw) => {
    localStorage.setItem(recipientsKey(alice), raw);
    expect(loadRecipients(alice)).toEqual({ recipients: [], ok: true });
  });

  it('discards malformed records without losing valid recipients', () => {
    const mixed = [null, 1, {}, { ...recipient, memo: 1 }, { ...other, country: null }, recipient];
    localStorage.setItem(recipientsKey(alice), JSON.stringify(mixed));
    expect(loadRecipients(alice)).toEqual({ recipients: [recipient], ok: true });
  });

  it('migrates legacy contacts once to the first wallet', () => {
    localStorage.setItem(LEGACY_RECIPIENTS_KEY, JSON.stringify([recipient]));
    expect(loadRecipients(alice)).toEqual({ recipients: [recipient], ok: true });
    expect(localStorage.getItem(LEGACY_RECIPIENTS_KEY)).toBeNull();
    expect(loadRecipients(alice).recipients).toEqual([recipient]);
    expect(loadRecipients(bob).recipients).toEqual([]);
  });

  it('clears one wallet or everything while preserving unrelated keys', () => {
    saveRecipients(alice, [recipient]);
    saveRecipients(bob, [other]);
    localStorage.setItem('theme', 'dark');
    clearRecipients(alice);
    expect(localStorage.getItem(recipientsKey(alice))).toBeNull();
    expect(loadRecipients(bob).recipients).toEqual([other]);
    localStorage.setItem(LEGACY_RECIPIENTS_KEY, JSON.stringify([recipient]));
    clearRecipients();
    expect(localStorage.getItem(LEGACY_RECIPIENTS_KEY)).toBeNull();
    expect(localStorage.getItem(recipientsKey(bob))).toBeNull();
    expect(localStorage.getItem('theme')).toBe('dark');
  });

  it('does not throw if removal fails', () => {
    saveRecipients(alice, [recipient]);
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
      throw new Error('Blocked');
    });
    expect(() => clearRecipients(alice)).not.toThrow();
    expect(loadRecipients(alice).recipients).toEqual([recipient]);
  });
});
