import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { WebSocket } from 'ws';
import { ConnectionManager } from './connectionManager';

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  terminated = false;
  pinged = 0;

  send(msg: string, cb?: (err?: Error) => void): void {
    this.sent.push(msg);
    if (cb) cb();
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = WebSocket.CLOSED;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }

  ping(): void {
    this.pinged++;
  }
}

function makeSocket(): FakeSocket {
  return new FakeSocket();
}

function asWs(socket: FakeSocket): WebSocket {
  return socket as unknown as WebSocket;
}

describe('ConnectionManager', () => {
  let manager: ConnectionManager;

  beforeEach(() => {
    manager = new ConnectionManager({
      maxConnectionsPerUser: 2,
      maxGlobalConnections: 3,
      heartbeatIntervalMs: 1000,
      sendQueueLimit: 2,
      eventBufferSize: 3,
    });
  });

  afterEach(() => {
    manager.stopHeartbeat();
    vi.useRealTimers();
  });

  describe('adding and tracking connections', () => {
    it('registers a connection and tracks counts', () => {
      const ws = makeSocket();
      expect(manager.addConnection('c1', asWs(ws), 'user-1')).toBe(true);

      expect(manager.getConnectionCount()).toBe(1);
      expect(manager.getUserConnectionCount('user-1')).toBe(1);
      expect(manager.getMetrics().totalConnections).toBe(1);
      expect(manager.getMetrics().activeConnections).toBe(1);
    });

    it('tracks multiple connections per user', () => {
      manager.addConnection('c1', asWs(makeSocket()), 'user-1');
      manager.addConnection('c2', asWs(makeSocket()), 'user-1');

      expect(manager.getConnectionCount()).toBe(2);
      expect(manager.getUserConnectionCount('user-1')).toBe(2);
    });

    it('returns zero for unknown users', () => {
      expect(manager.getUserConnectionCount('nobody')).toBe(0);
    });
  });

  describe('connection caps', () => {
    it('enforces the per-user cap', () => {
      expect(manager.addConnection('c1', asWs(makeSocket()), 'user-1')).toBe(true);
      expect(manager.addConnection('c2', asWs(makeSocket()), 'user-1')).toBe(true);
      expect(manager.addConnection('c3', asWs(makeSocket()), 'user-1')).toBe(false);

      expect(manager.getUserConnectionCount('user-1')).toBe(2);
      expect(manager.getMetrics().rejectedConnections).toBe(1);
    });

    it('enforces the global cap', () => {
      expect(manager.addConnection('c1', asWs(makeSocket()), 'user-1')).toBe(true);
      expect(manager.addConnection('c2', asWs(makeSocket()), 'user-2')).toBe(true);
      expect(manager.addConnection('c3', asWs(makeSocket()), 'user-3')).toBe(true);
      expect(manager.addConnection('c4', asWs(makeSocket()), 'user-4')).toBe(false);

      expect(manager.getConnectionCount()).toBe(3);
      expect(manager.getMetrics().rejectedConnections).toBe(1);
    });
  });

  describe('removing connections', () => {
    it('removes a connection explicitly', () => {
      manager.addConnection('c1', asWs(makeSocket()), 'user-1');
      manager.removeConnection('c1');

      expect(manager.getConnectionCount()).toBe(0);
      expect(manager.getUserConnectionCount('user-1')).toBe(0);
    });

    it('ignores removal of unknown connections', () => {
      expect(() => manager.removeConnection('missing')).not.toThrow();
      expect(manager.getConnectionCount()).toBe(0);
    });

    it('removes the connection when the socket closes', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');

      ws.emit('close');

      expect(manager.getConnectionCount()).toBe(0);
      expect(manager.getUserConnectionCount('user-1')).toBe(0);
    });

    it('removes the connection when the socket errors', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');

      ws.emit('error', new Error('boom'));

      expect(manager.getConnectionCount()).toBe(0);
    });

    it('keeps other connections of the same user when one closes', () => {
      const ws1 = makeSocket();
      manager.addConnection('c1', asWs(ws1), 'user-1');
      manager.addConnection('c2', asWs(makeSocket()), 'user-1');

      ws1.emit('close');

      expect(manager.getConnectionCount()).toBe(1);
      expect(manager.getUserConnectionCount('user-1')).toBe(1);
    });
  });

  describe('broadcasting and replaying events', () => {
    it('broadcasts to all open connections and returns a sequence', () => {
      const ws1 = makeSocket();
      const ws2 = makeSocket();
      manager.addConnection('c1', asWs(ws1), 'user-1');
      manager.addConnection('c2', asWs(ws2), 'user-2');

      const seq = manager.broadcast('remittances', { id: 'r1' });

      expect(seq).toBe(1);
      expect(ws1.sent).toHaveLength(1);
      expect(ws2.sent).toHaveLength(1);
      const payload = JSON.parse(ws1.sent[0]);
      expect(payload).toMatchObject({ sequence: 1, channel: 'remittances', data: { id: 'r1' } });
    });

    it('increments the sequence for each broadcast', () => {
      manager.addConnection('c1', asWs(makeSocket()), 'user-1');

      expect(manager.broadcast('a', {})).toBe(1);
      expect(manager.broadcast('a', {})).toBe(2);
    });

    it('replays missed events from a given sequence', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');
      manager.broadcast('a', { n: 1 });
      manager.broadcast('a', { n: 2 });
      manager.broadcast('a', { n: 3 });
      ws.sent = [];

      const replayed = manager.replayFrom('c1', 1);

      expect(replayed).toBe(2);
      expect(ws.sent).toHaveLength(2);
      expect(JSON.parse(ws.sent[0]).sequence).toBe(2);
      expect(JSON.parse(ws.sent[1]).sequence).toBe(3);
    });

    it('returns zero when replaying for an unknown connection', () => {
      manager.broadcast('a', { n: 1 });
      expect(manager.replayFrom('missing', 0)).toBe(0);
    });

    it('bounds the replay buffer to eventBufferSize', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');
      manager.broadcast('a', { n: 1 });
      manager.broadcast('a', { n: 2 });
      manager.broadcast('a', { n: 3 });
      manager.broadcast('a', { n: 4 });
      ws.sent = [];

      const replayed = manager.replayFrom('c1', 0);

      expect(replayed).toBe(3);
      expect(JSON.parse(ws.sent[0]).sequence).toBe(2);
    });
  });

  describe('backpressure and queue overflow', () => {
    it('drops messages when the send queue is full', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');
      // Force the queue to the limit while the socket is not open.
      ws.readyState = WebSocket.CONNECTING;
      const conn = (manager as unknown as { connections: Map<string, { sendQueue: string[] }> })
        .connections.get('c1')!;
      conn.sendQueue.push('a', 'b');

      expect(manager.sendWithBackpressure('c1', 'm3')).toBe(false);
      expect(manager.getMetrics().droppedMessages).toBe(1);
      expect(manager.getConnectionCount()).toBe(1);
    });

    it('returns false for unknown connections', () => {
      expect(manager.sendWithBackpressure('missing', 'm')).toBe(false);
    });

    it('returns false when the socket is not open', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');
      ws.readyState = WebSocket.CLOSED;

      expect(manager.sendWithBackpressure('c1', 'm')).toBe(false);
    });

    it('drops messages and disconnects on critical queue overflow', () => {
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');
      // Force the queue to the limit while the socket is not open.
      ws.readyState = WebSocket.CONNECTING;
      const conn = (manager as unknown as { connections: Map<string, { sendQueue: string[] }> })
        .connections.get('c1')!;
      conn.sendQueue.push('a', 'b', 'c', 'd');

      const result = manager.sendWithBackpressure('c1', 'overflow');

      expect(result).toBe(false);
      expect(manager.getMetrics().droppedMessages).toBe(1);
      expect(ws.closed[0]).toMatchObject({ code: 1008, reason: 'Send queue overflow' });
      expect(manager.getConnectionCount()).toBe(0);
    });
  });

  describe('heartbeat reaping', () => {
    it('pings live connections and reaps dead ones', () => {
      vi.useFakeTimers();
      const live = makeSocket();
      const dead = makeSocket();
      manager.addConnection('live', asWs(live), 'user-1');
      manager.addConnection('dead', asWs(dead), 'user-2');

      manager.startHeartbeat();
      // Advance past two heartbeat intervals so the dead connection is stale.
      vi.advanceTimersByTime(3000);

      expect(dead.terminated).toBe(true);
      expect(manager.getMetrics().reapedConnections).toBe(1);
      expect(manager.getConnectionCount()).toBe(1);
      expect(manager.getUserConnectionCount('user-2')).toBe(0);
    });

    it('does not start a second heartbeat timer', () => {
      vi.useFakeTimers();
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');

      manager.startHeartbeat();
      manager.startHeartbeat();
      vi.advanceTimersByTime(1000);

      expect(ws.pinged).toBe(1);
    });

    it('stops the heartbeat timer', () => {
      vi.useFakeTimers();
      const ws = makeSocket();
      manager.addConnection('c1', asWs(ws), 'user-1');

      manager.startHeartbeat();
      manager.stopHeartbeat();
      vi.advanceTimersByTime(5000);

      expect(ws.pinged).toBe(0);
    });
  });
});
