import crypto from 'node:crypto';

jest.mock('../database', () => ({
  saveUserKycStatus: jest.fn(),
  getPool: jest.fn(),
}));

jest.mock('../notification-service', () => ({
  sendNotification: jest.fn(),
}));

import { mapKycStatus, verifyAnchorSignature } from '../kyc-webhook-handler';

const ANCHOR_ID = 'sandbox-anchor.example';
const SECRET_ENV_KEY = 'WEBHOOK_SECRET_SANDBOX_ANCHOR_EXAMPLE';
const SECRET = 'test-webhook-secret';

function sign(timestamp: string, rawBody: string, secret: string = SECRET): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

describe('mapKycStatus', () => {
  it('maps known SEP-12 statuses', () => {
    expect(mapKycStatus('APPROVED')).toBe('approved');
    expect(mapKycStatus('REJECTED')).toBe('rejected');
    expect(mapKycStatus('PENDING')).toBe('pending');
    expect(mapKycStatus('NEEDS_INFO')).toBe('needs_info');
  });

  it('is case-insensitive', () => {
    expect(mapKycStatus('approved')).toBe('approved');
    expect(mapKycStatus('Rejected')).toBe('rejected');
    expect(mapKycStatus('needs_info')).toBe('needs_info');
  });

  it('defaults unknown values to pending', () => {
    expect(mapKycStatus('SOMETHING_ELSE')).toBe('pending');
    expect(mapKycStatus('')).toBe('pending');
  });
});

describe('verifyAnchorSignature', () => {
  const originalEnv = process.env[SECRET_ENV_KEY];

  beforeEach(() => {
    process.env[SECRET_ENV_KEY] = SECRET;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env[SECRET_ENV_KEY];
    } else {
      process.env[SECRET_ENV_KEY] = originalEnv;
    }
  });

  it('accepts a correctly signed, fresh request', () => {
    const timestamp = String(Date.now());
    const rawBody = JSON.stringify({ id: 'evt_1', status: 'APPROVED' });
    const signature = sign(timestamp, rawBody);

    const result = verifyAnchorSignature({
      anchorId: ANCHOR_ID,
      rawBody,
      signature,
      timestamp,
    });

    expect(result.valid).toBe(true);
  });

  it('rejects when no secret is configured for the anchor', () => {
    delete process.env[SECRET_ENV_KEY];

    const timestamp = String(Date.now());
    const rawBody = JSON.stringify({ id: 'evt_1', status: 'APPROVED' });
    const signature = sign(timestamp, rawBody);

    const result = verifyAnchorSignature({
      anchorId: ANCHOR_ID,
      rawBody,
      signature,
      timestamp,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/secret/i);
  });

  it('rejects a tampered body (signature no longer matches)', () => {
    const timestamp = String(Date.now());
    const originalBody = JSON.stringify({ id: 'evt_1', status: 'APPROVED' });
    const tamperedBody = JSON.stringify({ id: 'evt_1', status: 'REJECTED' });
    const signature = sign(timestamp, originalBody);

    const result = verifyAnchorSignature({
      anchorId: ANCHOR_ID,
      rawBody: tamperedBody,
      signature,
      timestamp,
    });

    expect(result.valid).toBe(false);
  });

  it('rejects a stale timestamp outside the acceptable window', () => {
    const timestamp = String(Date.now() - 10 * 60 * 1000);
    const rawBody = JSON.stringify({ id: 'evt_1', status: 'APPROVED' });
    const signature = sign(timestamp, rawBody);

    const result = verifyAnchorSignature({
      anchorId: ANCHOR_ID,
      rawBody,
      signature,
      timestamp,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/timestamp/i);
  });

  it('rejects a missing signature', () => {
    const timestamp = String(Date.now());
    const rawBody = JSON.stringify({ id: 'evt_1', status: 'APPROVED' });

    const result = verifyAnchorSignature({
      anchorId: ANCHOR_ID,
      rawBody,
      signature: '',
      timestamp,
    });

    expect(result.valid).toBe(false);
  });

  it('rejects a missing timestamp', () => {
    const rawBody = JSON.stringify({ id: 'evt_1', status: 'APPROVED' });
    const signature = sign('', rawBody);

    const result = verifyAnchorSignature({
      anchorId: ANCHOR_ID,
      rawBody,
      signature,
      timestamp: '',
    });

    expect(result.valid).toBe(false);
  });
});