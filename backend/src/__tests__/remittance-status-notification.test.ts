/**
 * Remittance status notification wiring tests (#2042)
 *
 * Covers the RemittanceEventEmitter → NotificationService path:
 *   - completed remittance dispatches email + SMS to opted-in users
 *   - users who have not opted in receive nothing
 *   - no NotificationService wired → no dispatch at all
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('axios', () => ({
  default: { post: vi.fn().mockResolvedValue({ status: 200 }) },
  post: vi.fn().mockResolvedValue({ status: 200 }),
}));

import axios from 'axios';
import { RemittanceEventEmitter } from '../remittance/events';
import { NotificationService } from '../notification-service';

const ENV_KEYS = [
  'SENDGRID_API_KEY',
  'SENDGRID_FROM_EMAIL',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_FROM_NUMBER',
] as const;

const savedEnv: Record<string, string | undefined> = {};

function poolWithPrefs(rows: object[]) {
  return { query: vi.fn().mockResolvedValue({ rows }) } as any;
}

function statusEvent(overrides: Record<string, unknown> = {}) {
  return {
    remittanceId: 'rem-2042',
    status: 'completed' as const,
    amount: 250,
    currency: 'USDC',
    recipientId: 'user-2042',
    timestamp: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('RemittanceEventEmitter → NotificationService wiring (#2042)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env.SENDGRID_API_KEY = 'test-sendgrid-key';
    process.env.SENDGRID_FROM_EMAIL = 'noreply@swiftremit.io';
    process.env.TWILIO_ACCOUNT_SID = 'AC-test';
    process.env.TWILIO_AUTH_TOKEN = 'test-token';
    process.env.TWILIO_FROM_NUMBER = '+15550000000';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('sends an email and an SMS when a remittance completes', async () => {
    const pool = poolWithPrefs([
      {
        user_id: 'user-2042',
        email: 'user@example.com',
        phone: '+15551112222',
        email_opt_in: true,
        sms_opt_in: true,
        preferred_language: 'en',
      },
    ]);
    const notificationService = new NotificationService(pool);
    const emitter = new RemittanceEventEmitter();
    emitter.setNotificationService(notificationService);

    await emitter.emitStatusChange(statusEvent());

    const post = axios.post as unknown as ReturnType<typeof vi.fn>;
    expect(post).toHaveBeenCalledTimes(2);

    const urls = post.mock.calls.map(call => String(call[0]));
    expect(urls.some(url => url.includes('api.sendgrid.com'))).toBe(true);
    expect(urls.some(url => url.includes('api.twilio.com'))).toBe(true);

    const emailCall = post.mock.calls.find(call => String(call[0]).includes('api.sendgrid.com'))!;
    expect(JSON.stringify(emailCall[1])).toContain('user@example.com');

    const smsCall = post.mock.calls.find(call => String(call[0]).includes('api.twilio.com'))!;
    expect(String(smsCall[1])).toContain('%2B15551112222');
  });

  it('does not send a notification when the user has not opted in', async () => {
    const pool = poolWithPrefs([
      {
        user_id: 'user-2042',
        email: 'user@example.com',
        phone: '+15551112222',
        email_opt_in: false,
        sms_opt_in: false,
        preferred_language: 'en',
      },
    ]);
    const notificationService = new NotificationService(pool);
    const emitter = new RemittanceEventEmitter();
    emitter.setNotificationService(notificationService);

    await emitter.emitStatusChange(statusEvent());

    expect(axios.post).not.toHaveBeenCalled();
  });

  it('skips notification dispatch entirely when no NotificationService is wired', async () => {
    const emitter = new RemittanceEventEmitter();

    await emitter.emitStatusChange(statusEvent());

    expect(axios.post).not.toHaveBeenCalled();
  });
});
