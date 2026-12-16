import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnchorCircuitBreaker,
  getAnchorCircuitBreaker,
  resetAnchorCircuitBreaker,
} from '../anchor-circuit-breaker';

describe('AnchorCircuitBreaker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('closed state', () => {
    it('stays closed while consecutive failures are below the threshold', () => {
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 3,
        resetTimeoutMs: 1000,
      });

      expect(breaker.getState('anchor-a')).toBe('closed');
      expect(breaker.isOpen('anchor-a')).toBe(false);

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('closed');
      expect(breaker.isOpen('anchor-a')).toBe(false);
      expect(breaker.shouldSkip('anchor-a')).toBe(false);
    });

    it('resets the failure count after a success', () => {
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 3,
        resetTimeoutMs: 1000,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');
      breaker.recordSuccess('anchor-a');
      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('closed');
      expect(breaker.shouldSkip('anchor-a')).toBe(false);
    });
  });

  describe('opening the circuit', () => {
    it('opens after reaching the failure threshold and skips further calls', () => {
      const onOpen = vi.fn();
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 3,
        resetTimeoutMs: 1000,
        onOpen,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');
      expect(breaker.getState('anchor-a')).toBe('closed');

      breaker.recordFailure('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('open');
      expect(breaker.isOpen('anchor-a')).toBe(true);
      expect(breaker.shouldSkip('anchor-a')).toBe(true);
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onOpen).toHaveBeenCalledWith('anchor-a');
    });

    it('does not fire onOpen again for additional failures while open', () => {
      const onOpen = vi.fn();
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1000,
        onOpen,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('open');
      expect(onOpen).toHaveBeenCalledTimes(1);
    });
  });

  describe('half-open state', () => {
    it('moves to half-open after the reset timeout and closes on a successful probe', () => {
      const onOpen = vi.fn();
      const onClose = vi.fn();
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1000,
        onOpen,
        onClose,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');
      expect(breaker.getState('anchor-a')).toBe('open');
      expect(breaker.shouldSkip('anchor-a')).toBe(true);

      vi.advanceTimersByTime(1000);

      expect(breaker.shouldSkip('anchor-a')).toBe(false);
      expect(breaker.getState('anchor-a')).toBe('half-open');

      breaker.recordSuccess('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('closed');
      expect(breaker.isOpen('anchor-a')).toBe(false);
      expect(breaker.shouldSkip('anchor-a')).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith('anchor-a');

      // Failures were reset, so a single failure should not re-open the circuit.
      breaker.recordFailure('anchor-a');
      expect(breaker.getState('anchor-a')).toBe('closed');
    });

    it('re-opens the circuit when the half-open probe fails and restarts the reset timer', () => {
      const onOpen = vi.fn();
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1000,
        onOpen,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');
      expect(breaker.getState('anchor-a')).toBe('open');

      vi.advanceTimersByTime(1000);
      expect(breaker.shouldSkip('anchor-a')).toBe(false);
      expect(breaker.getState('anchor-a')).toBe('half-open');

      breaker.recordFailure('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('open');
      expect(breaker.isOpen('anchor-a')).toBe(true);
      expect(breaker.shouldSkip('anchor-a')).toBe(true);

      // The reset timer restarted: still open just before the timeout elapses.
      vi.advanceTimersByTime(999);
      expect(breaker.shouldSkip('anchor-a')).toBe(true);
      expect(breaker.getState('anchor-a')).toBe('open');

      // Once the full timeout elapses from the re-open, it becomes half-open again.
      vi.advanceTimersByTime(1);
      expect(breaker.shouldSkip('anchor-a')).toBe(false);
      expect(breaker.getState('anchor-a')).toBe('half-open');
    });
  });

  describe('per-anchor isolation', () => {
    it('tracks circuit state independently per anchorId', () => {
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1000,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('open');
      expect(breaker.shouldSkip('anchor-a')).toBe(true);

      expect(breaker.getState('anchor-b')).toBe('closed');
      expect(breaker.isOpen('anchor-b')).toBe(false);
      expect(breaker.shouldSkip('anchor-b')).toBe(false);

      breaker.recordFailure('anchor-b');
      expect(breaker.getState('anchor-b')).toBe('closed');
      expect(breaker.shouldSkip('anchor-b')).toBe(false);
    });
  });

  describe('reset', () => {
    it('resets a single anchor back to closed', () => {
      const breaker = new AnchorCircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1000,
      });

      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-a');
      breaker.recordFailure('anchor-b');
      breaker.recordFailure('anchor-b');

      expect(breaker.getState('anchor-a')).toBe('open');
      expect(breaker.getState('anchor-b')).toBe('open');

      breaker.reset('anchor-a');

      expect(breaker.getState('anchor-a')).toBe('closed');
      expect(breaker.shouldSkip('anchor-a')).toBe(false);
      expect(breaker.getState('anchor-b')).toBe('open');
    });
  });

  describe('singleton helpers', () => {
    it('returns the same instance for getAnchorCircuitBreaker and resets it via resetAnchorCircuitBreaker', () => {
      const first = getAnchorCircuitBreaker();
      const second = getAnchorCircuitBreaker();

      expect(first).toBe(second);

      first.recordFailure('anchor-a');
      first.recordFailure('anchor-a');
      first.recordFailure('anchor-a');
      first.recordFailure('anchor-a');
      first.recordFailure('anchor-a');

      expect(first.getState('anchor-a')).toBe('open');

      resetAnchorCircuitBreaker();

      const afterReset = getAnchorCircuitBreaker();
      expect(afterReset.getState('anchor-a')).toBe('closed');
      expect(afterReset.shouldSkip('anchor-a')).toBe(false);
    });
  });
});