/**
 * Unit tests for WebhookDispatcher (exponential backoff + jitter, retry cap,
 * env configuration) and the in-memory webhook store.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';

vi.mock('axios');

import { WebhookDispatcher } from '../webhooks/dispatcher';
import { InMemoryWebhookStore, createWebhookStore } from '../webhooks/store';
import type { WebhookPayload } from '../webhooks/types';

const mockedAxios = axios as unknown as { post: ReturnType<typeof vi.fn> };

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makePayload(): WebhookPayload {
  return {
    event: 'remittance.completed',
    timestamp: new Date().toISOString(),
    data: { id: 'rem-1' },
  };
}

/** Access the private backoff helper without changing production code. */
function backoff(dispatcher: WebhookDispatcher, attempt: number): number {
  return (dispatcher as unknown as { getBackoffDelay(a: number): number }).getBackoffDelay(attempt);
}

describe('WebhookDispatcher – exponential backoff with jitter', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.WEBHOOK_RETRY_JITTER_PERCENT;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('grows exponentially and applies ±20% jitter by default', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // jitter === 0
    const dispatcher = new WebhookDispatcher(new InMemoryWebhookStore(), makeLogger(), {
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    expect(backoff(dispatcher, 1)).toBe(1000);
    expect(backoff(dispatcher, 2)).toBe(2000);
    expect(backoff(dispatcher, 3)).toBe(4000);
  });

  it('bounds jitter to ±20% of the capped delay by default', () => {
    const dispatcher = new WebhookDispatcher(new InMemoryWebhookStore(), makeLogger(), {
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    vi.spyOn(Math, 'random').mockReturnValue(1); // +20%
    expect(backoff(dispatcher, 1)).toBeCloseTo(1200, 5);

    vi.spyOn(Math, 'random').mockReturnValue(0); // -20%
    expect(backoff(dispatcher, 1)).toBeCloseTo(800, 5);
  });

  it('respects WEBHOOK_RETRY_JITTER_PERCENT when set', () => {
    process.env.WEBHOOK_RETRY_JITTER_PERCENT = '50';
    const dispatcher = new WebhookDispatcher(new InMemoryWebhookStore(), makeLogger(), {
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    vi.spyOn(Math, 'random').mockReturnValue(1); // +50%
    expect(backoff(dispatcher, 1)).toBeCloseTo(1500, 5);
  });

  it('caps the delay at 300s (maxDelayMs) before jitter', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // jitter === 0
    const dispatcher = new WebhookDispatcher(new InMemoryWebhookStore(), makeLogger(), {
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    // 1000 * 2^9 = 512000ms > 300000ms cap
    expect(backoff(dispatcher, 10)).toBe(300000);
    expect(backoff(dispatcher, 20)).toBe(300000);
  });

  it('never returns a negative delay', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const dispatcher = new WebhookDispatcher(new InMemoryWebhookStore(), makeLogger(), {
      initialDelayMs: 0,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    expect(backoff(dispatcher, 1)).toBe(0);
  });

  it('logs retry attempts with the calculated interval', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const logger = makeLogger();
    const dispatcher = new WebhookDispatcher(new InMemoryWebhookStore(), logger, {
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    backoff(dispatcher, 2);

    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('Webhook retry attempt 2'),
    );
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('final=2000ms'),
    );
  });
});

describe('WebhookDispatcher – env configuration', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.resetModules();
  });

  it('defaults maxRetries to 5 when WEBHOOK_MAX_RETRIES is unset', async () => {
    delete process.env.WEBHOOK_MAX_RETRIES;
    vi.resetModules();
    const { WebhookDispatcher: Fresh } = await import('../webhooks/dispatcher');
    const dispatcher = new Fresh(new InMemoryWebhookStore(), makeLogger());
    expect((dispatcher as unknown as { options: { maxRetries: number } }).options.maxRetries).toBe(5);
  });

  it('respects WEBHOOK_MAX_RETRIES when set', async () => {
    process.env.WEBHOOK_MAX_RETRIES = '3';
    vi.resetModules();
    const { WebhookDispatcher: Fresh } = await import('../webhooks/dispatcher');
    const dispatcher = new Fresh(new InMemoryWebhookStore(), makeLogger());
    expect((dispatcher as unknown as { options: { maxRetries: number } }).options.maxRetries).toBe(3);
  });

  it('reads retry base/max/timeout from env with documented defaults', async () => {
    delete process.env.WEBHOOK_RETRY_BASE_MS;
    delete process.env.WEBHOOK_RETRY_MAX_MS;
    delete process.env.WEBHOOK_TIMEOUT_MS;
    vi.resetModules();
    const { WebhookDispatcher: Fresh } = await import('../webhooks/dispatcher');
    const dispatcher = new Fresh(new InMemoryWebhookStore(), makeLogger());
    const opts = (dispatcher as unknown as { options: Record<string, number> }).options;
    expect(opts.initialDelayMs).toBe(1000);
    expect(opts.maxDelayMs).toBe(300000);
    expect(opts.timeoutMs).toBe(30000);
  });
});

describe('WebhookDispatcher – delivery retries', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockedAxios.post = vi.fn();
  });

  it('retries a failing delivery and logs the calculated interval', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.useFakeTimers();

    mockedAxios.post
      .mockResolvedValueOnce({ status: 500, statusText: 'Internal Server Error' })
      .mockResolvedValueOnce({ status: 200, statusText: 'OK' });

    const store = new InMemoryWebhookStore();
    await store.registerWebhook('https://example.com/hook', ['remittance.completed'], 'secret');
    const logger = makeLogger();
    const dispatcher = new WebhookDispatcher(store, logger, {
      maxRetries: 3,
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      maxDelayMs: 300000,
    });

    const promise = dispatcher.dispatch('remittance.completed', makePayload());
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;

    expect(result).toEqual({ success: 1, failed: 0 });
    expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Retrying in 1000ms'),
    );

    vi.useRealTimers();
  });

  it('moves a permanently failing delivery to the dead-letter queue', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.useFakeTimers();

    mockedAxios.post.mockResolvedValue({ status: 500, statusText: 'Internal Server Error' });

    const store = new InMemoryWebhookStore();
    await store.registerWebhook('https://example.com/hook', ['remittance.completed'], 'secret');
    const logger = makeLogger();
    const onDeadLetter = vi.fn();
    const dispatcher = new WebhookDispatcher(
      store,
      logger,
      { maxRetries: 2, initialDelayMs: 1000, backoffMultiplier: 2, maxDelayMs: 300000 },
      onDeadLetter,
    );

    const promise = dispatcher.dispatch('remittance.completed', makePayload());
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;

    expect(result).toEqual({ success: 0, failed: 1 });
    expect(onDeadLetter).toHaveBeenCalledTimes(1);
    expect(await store.listDeadLetters()).toHaveLength(1);

    vi.useRealTimers();
  });

  it('rejects non-HTTPS subscriber URLs without calling axios', async () => {
    const store = new InMemoryWebhookStore();
    await store.registerWebhook('http://example.com/hook', ['remittance.completed'], 'secret');
    const logger = makeLogger();
    const dispatcher = new WebhookDispatcher(store, logger, { maxRetries: 1 });

    const result = await dispatcher.dispatch('remittance.completed', makePayload());

    expect(result).toEqual({ success: 0, failed: 1 });
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('must use HTTPS'));
  });
});

describe('InMemoryWebhookStore', () => {
  let store: InMemoryWebhookStore;

  beforeEach(() => {
    store = new InMemoryWebhookStore();
  });

  it('registers, retrieves and unregisters webhooks', async () => {
    const sub = await store.registerWebhook('https://example.com/hook', ['remittance.completed'], 'secret');
    expect(sub.id).toMatch(/^webhook_/);
    expect(await store.getWebhook(sub.id)).toEqual(sub);
    expect(await store.getAllWebhooks()).toHaveLength(1);
    expect(await store.unregisterWebhook(sub.id)).toBe(true);
    expect(await store.getWebhook(sub.id)).toBeNull();
  });

  it('rejects invalid and duplicate URLs', async () => {
    await expect(store.registerWebhook('not-a-url', ['remittance.completed'])).rejects.toThrow(
      /Invalid webhook URL/,
    );
    await store.registerWebhook('https://example.com/hook', ['remittance.completed']);
    await expect(
      store.registerWebhook('https://example.com/hook', ['remittance.completed']),
    ).rejects.toThrow(/already registered/);
  });

  it('returns only active subscribers for the requested event', async () => {
    await store.registerWebhook('https://a.example.com/hook', ['remittance.completed']);
    await store.registerWebhook('https://b.example.com/hook', ['remittance.failed']);

    const subs = await store.getSubscribers('remittance.completed');
    expect(subs).toHaveLength(1);
    expect(subs[0].url).toBe('https://a.example.com/hook');
  });

  it('tracks delivery status and pending deliveries', async () => {
    const id = await store.recordDelivery({
      webhookId: 'webhook_1',
      eventType: 'remittance.completed',
      payload: makePayload(),
      status: 'pending',
      attempt: 0,
      maxRetries: 3,
    });

    expect(await store.getPendingDeliveries()).toHaveLength(1);

    await store.updateDeliveryStatus(id, 'success', 1);
    expect(await store.getPendingDeliveries()).toHaveLength(0);
  });

  it('stores and replays dead letters', async () => {
    await store.sendToDeadLetter({
      id: 'delivery_1',
      webhookId: 'webhook_1',
      eventType: 'remittance.completed',
      payload: makePayload(),
      status: 'failed',
      attempt: 3,
      maxRetries: 3,
      error: 'HTTP 500',
    });

    const letters = await store.listDeadLetters();
    expect(letters).toHaveLength(1);
    expect(letters[0].lastError).toBe('HTTP 500');

    await store.markDeadLetterReplayed(letters[0].id);
    const replayed = await store.listDeadLetters();
    expect(replayed[0].replayedAt).toBeInstanceOf(Date);
  });

  it('createWebhookStore returns an in-memory store when no pool is given', () => {
    expect(createWebhookStore()).toBeInstanceOf(InMemoryWebhookStore);
  });
});
