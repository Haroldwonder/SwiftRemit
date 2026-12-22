import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { getProviderMock, emitMock, recordRampEventMock } = vi.hoisted(() => ({
  getProviderMock: vi.fn(),
  emitMock: vi.fn(),
  recordRampEventMock: vi.fn(),
}));

vi.mock('../ramp-provider', () => ({
  getProvider: getProviderMock,
}));

vi.mock('../ramp-event-hooks', () => ({
  rampHooks: { emit: emitMock },
  hookNameForStatus: (status: string) => `order.${status}`,
}));

vi.mock('../database', () => ({
  recordRampEvent: recordRampEventMock,
}));

import { handleRampWebhook } from '../ramp-webhook-handler';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRes() {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

function makeReq(overrides: Record<string, unknown> = {}) {
  return {
    params: { provider: 'moonpay' },
    headers: { 'x-signature': 'sig' },
    body: { id: 'ord-1' },
    ...overrides,
  } as unknown as Request & { rawBody?: string };
}

const event = {
  provider: 'moonpay',
  orderId: 'ord-1',
  direction: 'on_ramp',
  status: 'completed',
  timestamp: new Date(),
  raw: {},
};

function makeProvider(overrides: Record<string, unknown> = {}) {
  return {
    name: 'moonpay',
    verifyWebhook: vi.fn().mockReturnValue(true),
    parseEvent: vi.fn().mockReturnValue(event),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  recordRampEventMock.mockResolvedValue(true);
  emitMock.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handleRampWebhook', () => {
  it('returns 404 for an unknown provider', async () => {
    getProviderMock.mockReturnValue(undefined);
    const req = makeReq();
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('Unknown ramp provider') })
    );
  });

  it('returns 401 when signature verification fails', async () => {
    const provider = makeProvider({ verifyWebhook: vi.fn().mockReturnValue(false) });
    getProviderMock.mockReturnValue(provider);
    const req = makeReq();
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid webhook signature' });
    expect(provider.parseEvent).not.toHaveBeenCalled();
  });

  it('returns 200 and emits the hook on success', async () => {
    const provider = makeProvider();
    getProviderMock.mockReturnValue(provider);
    const req = makeReq();
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ received: true, hook: 'order.completed' });
    expect(emitMock).toHaveBeenCalledWith('order.completed', event);
  });

  it('uses rawBody when available for signature verification', async () => {
    const provider = makeProvider();
    getProviderMock.mockReturnValue(provider);
    const req = makeReq({ rawBody: '{"raw":true}' });
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(provider.verifyWebhook).toHaveBeenCalledWith('{"raw":true}', expect.any(Object));
  });

  it('falls back to JSON.stringify(body) when rawBody is absent', async () => {
    const provider = makeProvider();
    getProviderMock.mockReturnValue(provider);
    const body = { id: 'ord-1' };
    const req = makeReq({ body });
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(provider.verifyWebhook).toHaveBeenCalledWith(JSON.stringify(body), expect.any(Object));
  });

  it('returns 500 when parseEvent throws', async () => {
    const provider = makeProvider({
      parseEvent: vi.fn().mockImplementation(() => {
        throw new Error('bad payload');
      }),
    });
    getProviderMock.mockReturnValue(provider);
    const req = makeReq();
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' });
  });

  it('returns 500 when hook emission throws', async () => {
    const provider = makeProvider();
    getProviderMock.mockReturnValue(provider);
    emitMock.mockImplementation(() => {
      throw new Error('hook failure');
    });
    const req = makeReq();
    const res = makeRes();

    await handleRampWebhook(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' });
  });
});
