import { describe, it, expect, beforeEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import {
  getSenderRoom,
  validateSignatureProof,
  resetNonceStore,
  registerSenderSubscriptionHandlers,
  SocketEvents,
} from '../websocket-subscription';

function signProof(keypair: Keypair, timestamp: number): string {
  const message = Buffer.from(`${keypair.publicKey()}:${timestamp}`);
  return keypair.sign(message).toString('base64');
}

describe('websocket-subscription (SR-025)', () => {
  let keypair: Keypair;

  beforeEach(() => {
    resetNonceStore();
    keypair = Keypair.random();
  });

  describe('getSenderRoom', () => {
    it('returns the sender room name for an address', () => {
      const address = keypair.publicKey();
      expect(getSenderRoom(address)).toBe(`sender:${address}`);
    });
  });

  describe('validateSignatureProof', () => {
    it('accepts a subscription with a valid ed25519 signature', () => {
      const address = keypair.publicKey();
      const timestamp = Date.now();
      const signature = signProof(keypair, timestamp);

      expect(validateSignatureProof(address, signature, timestamp)).toBe(true);
    });

    it('rejects a signature produced by the wrong key', () => {
      const address = keypair.publicKey();
      const timestamp = Date.now();
      const wrongKeypair = Keypair.random();
      const signature = signProof(wrongKeypair, timestamp);

      expect(validateSignatureProof(address, signature, timestamp)).toBe(false);
    });

    it('rejects a replayed nonce (same address + timestamp used twice)', () => {
      const address = keypair.publicKey();
      const timestamp = Date.now();
      const signature = signProof(keypair, timestamp);

      expect(validateSignatureProof(address, signature, timestamp)).toBe(true);
      expect(validateSignatureProof(address, signature, timestamp)).toBe(false);
    });

    it('rejects an expired nonce (timestamp outside the 5-minute window)', () => {
      const address = keypair.publicKey();
      const timestamp = Date.now() - 6 * 60 * 1000;
      const signature = signProof(keypair, timestamp);

      expect(validateSignatureProof(address, signature, timestamp)).toBe(false);
    });

    it('rejects a subscription to a foreign address', () => {
      const foreignAddress = Keypair.random().publicKey();
      const timestamp = Date.now();
      // Signature is valid for `keypair`, but the claimed address is foreign.
      const signature = signProof(keypair, timestamp);

      expect(validateSignatureProof(foreignAddress, signature, timestamp)).toBe(false);
    });
  });

  describe('registerSenderSubscriptionHandlers', () => {
    function makeSocket(userId?: string) {
      const handlers: Record<string, (payload?: any) => void> = {};
      const emitted: Array<{ event: string; payload: any }> = [];
      const joined: string[] = [];
      const socket: any = {
        id: 'socket-1',
        data: userId ? { user: { userId } } : {},
        on: (event: string, handler: (payload?: any) => void) => {
          handlers[event] = handler;
        },
        emit: (event: string, payload: any) => emitted.push({ event, payload }),
        join: (room: string) => joined.push(room),
        leave: () => {},
      };
      return { socket, handlers, emitted, joined };
    }

    it('subscribes a socket to the sender room on a valid proof', () => {
      const { socket, handlers, emitted, joined } = makeSocket('user-1');
      registerSenderSubscriptionHandlers({} as any, socket);

      const address = keypair.publicKey();
      const timestamp = Date.now();
      handlers[SocketEvents.SUBSCRIBE_SENDER]({
        address,
        signature: signProof(keypair, timestamp),
        timestamp,
      });

      expect(joined).toContain(getSenderRoom(address));
      expect(emitted.some((e) => e.event === SocketEvents.SUBSCRIPTION_CONFIRMED)).toBe(true);
    });

    it('emits a subscription error for an invalid proof', () => {
      const { socket, handlers, emitted, joined } = makeSocket('user-1');
      registerSenderSubscriptionHandlers({} as any, socket);

      const address = keypair.publicKey();
      const timestamp = Date.now();
      handlers[SocketEvents.SUBSCRIBE_SENDER]({
        address,
        signature: signProof(Keypair.random(), timestamp),
        timestamp,
      });

      expect(joined).toHaveLength(0);
      const error = emitted.find((e) => e.event === SocketEvents.SUBSCRIPTION_ERROR);
      expect(error?.payload.code).toBe(4001);
    });
  });
});
