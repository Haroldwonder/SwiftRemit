import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextDelay, usePolling } from '../usePolling';

const intervalMs = 1000;

describe('nextDelay', () => {
  it('resets to the base interval on success', () => {
    expect(nextDelay(8000, false, { intervalMs })).toBe(intervalMs);
  });

  it('grows on failure up to the configured cap', () => {
    const options = { intervalMs, backoffFactor: 3, maxIntervalMs: 5000 };
    const first = nextDelay(intervalMs, true, options);
    expect(first).toBe(3000);
    expect(nextDelay(first, true, options)).toBe(5000);
    expect(nextDelay(5000, true, options)).toBe(5000);
  });

  it('defaults the cap to ten times the base interval', () => {
    expect(nextDelay(8000, true, { intervalMs })).toBe(10 * intervalMs);
  });
});

describe('usePolling', () => {
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function changeVisibility(state: DocumentVisibilityState) {
    await act(async () => {
      visibility = state;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  it('polls on the interval while enabled and stops on unmount', async () => {
    const poll = vi.fn();
    const { unmount } = renderHook(() => usePolling(poll, { intervalMs, enabled: true }));
    await advance(intervalMs - 1);
    expect(poll).not.toHaveBeenCalled();
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(intervalMs);
    expect(poll).toHaveBeenCalledTimes(2);
    unmount();
    await advance(intervalMs);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('runs immediately when requested', async () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, { intervalMs, immediate: true }));
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(intervalMs);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('does nothing when disabled even if immediate is requested', async () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, { intervalMs, enabled: false, immediate: true }));
    await advance(3 * intervalMs);
    expect(poll).not.toHaveBeenCalled();
  });

  it('pauses while hidden and catches up once when visible again', async () => {
    const poll = vi.fn();
    renderHook(() => usePolling(poll, { intervalMs }));
    await advance(intervalMs);
    await changeVisibility('hidden');
    await advance(5 * intervalMs);
    expect(poll).toHaveBeenCalledTimes(1);
    await changeVisibility('visible');
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(intervalMs);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('backs off after false and a rejected poll, then resets after success', async () => {
    const poll = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(true);
    renderHook(() => usePolling(poll, { intervalMs }));
    await advance(2999);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(4000);
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(3);
    await advance(intervalMs);
    expect(poll).toHaveBeenCalledTimes(4);
  });
});
