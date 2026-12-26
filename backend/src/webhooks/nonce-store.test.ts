import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { InMemoryNonceStore } from './nonce-store';
import { WebhookVerifier } from '../webhook-verifier';

describe('InMemoryNonceStore', () => {
  let store: InMemoryNonceStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    store = new InMemoryNonceStore();
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  it('accepts the first consume of a nonce', async () => {
    await expect(store.consume('nonce-1', 60)).resolves.toBe(true);
  });

  it('rejects a second consume of the same nonce within the TTL', async () => {
    await expect(store.consume('nonce-1', 60)).resolves.toBe(true);
    await expect(store.consume('nonce-1', 60)).resolves.toBe(false);
  });

  it('accepts the same nonce again after the TTL expires', async () => {
    await expect(store.consume('nonce-1', 60)).resolves.toBe(true);
    vi.advanceTimersByTime(60_000);
    await expect(store.consume('nonce-1', 60)).resolves.toBe(true);
  });

  it('treats distinct nonces independently', async () => {
    await expect(store.consume('nonce-a', 60)).resolves.toBe(true);
    await expect(store.consume('nonce-b', 60)).resolves.toBe(true);
    await expect(store.consume('nonce-a', 60)).resolves.toBe(false);
    await expect(store.consume('nonce-b', 60)).resolves.toBe(false);
  });

  it('removes expired nonces during cleanup', async () => {
    await store.consume('nonce-1', 30);
    vi.advanceTimersByTime(30_000);
    store.cleanup();
    await expect(store.consume('nonce-1', 30)).resolves.toBe(true);
  });
});

describe('WebhookVerifier nonce handling', () => {
  let store: InMemoryNonceStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    store = new InMemoryNonceStore();
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  it('accepts a nonce once and rejects replays', async () => {
    const verifier = new WebhookVerifier(store, 300);
    await expect(verifier.validateNonce('nonce-1')).resolves.toBe(true);
    await expect(verifier.validateNonce('nonce-1')).resolves.toBe(false);
  });

  it('protects against replays across replicas sharing the same store', async () => {
    const replicaA = new WebhookVerifier(store, 300);
    const replicaB = new WebhookVerifier(store, 300);

    await expect(replicaA.validateNonce('shared-nonce')).resolves.toBe(true);
    await expect(replicaB.validateNonce('shared-nonce')).resolves.toBe(false);
  });

  it('accepts a nonce again after the replay window expires', async () => {
    const verifier = new WebhookVerifier(store, 300);
    await expect(verifier.validateNonce('nonce-1')).resolves.toBe(true);
    vi.advanceTimersByTime(300_000);
    await expect(verifier.validateNonce('nonce-1')).resolves.toBe(true);
  });
});
