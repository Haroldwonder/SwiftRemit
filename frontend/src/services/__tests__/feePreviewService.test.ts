import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFeePreview, subscribeToFxQuotes } from '../feePreviewService';

const fetchMock = vi.fn();

describe('feePreviewService', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should fetch a fee preview successfully', async () => {
    const quote = {
      platformFeeBps: 100, platformFeeAmount: 1, protocolFeeAmount: 0.5,
      integratorFeeAmount: 0.25, corridorFeeAmount: 0.25, totalFeeAmount: 2,
      netAmount: 98, token: 'USDC', corridor: 'GB-NG',
      quoteExpiresAt: '2026-01-01T12:00:30Z', fxRate: 1500,
    };
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => quote });
    await expect(getFeePreview(100, 'GB-NG')).resolves.toEqual(quote);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/api\/contract\/get-fee-breakdown$/);
    expect(options.method).toBe('POST');
    expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(options.body)).toEqual({
      method: 'get_fee_breakdown', amount: 100, token: 'USDC',
      corridor: 'GB-NG', fromCountry: 'GB', toCountry: 'NG',
    });
  });

  it('normalizes numeric strings and calculates missing totals and expiry', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T12:00:00Z'));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ platform_fee: '2', protocol_fee: '1.5', fx_rate: 1200 }),
    });
    await expect(getFeePreview(50, 'US/NG')).resolves.toEqual({
      platformFeeBps: 0, platformFeeAmount: 2, protocolFeeAmount: 1.5,
      integratorFeeAmount: 0, corridorFeeAmount: 0, totalFeeAmount: 3.5,
      netAmount: 46.5, token: 'USDC', corridor: 'US/NG', fxRate: 1200,
      quoteExpiresAt: '2026-01-01T12:00:30.000Z',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      fromCountry: 'US', toCountry: 'NG',
    });
  });

  it.each([0, -1, NaN])('should throw for invalid amount %s before fetching', async (amount) => {
    await expect(getFeePreview(amount, 'GB-NG')).rejects.toThrow('Amount must be positive');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('should throw on API failure without reading a quote', async () => {
    const json = vi.fn();
    fetchMock.mockResolvedValueOnce({ ok: false, statusText: 'Service Unavailable', json });
    await expect(getFeePreview(50, 'GB-NG')).rejects.toThrow('Fee preview failed: Service Unavailable');
    expect(json).not.toHaveBeenCalled();
  });

  it('propagates a failed network request', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Offline'));
    await expect(getFeePreview(10, 'GB-NG')).rejects.toThrow('Offline');
  });

  it('subscribes to normalized FX pairs, forwards quotes and closes the socket', () => {
    const socket = Object.assign(new EventTarget(), { send: vi.fn(), close: vi.fn() });
    vi.stubGlobal('WebSocket', function MockSocket() { return socket; });
    const onQuote = vi.fn();
    const onError = vi.fn();
    const stop = subscribeToFxQuotes('GB-NG', onQuote, onError);
    socket.dispatchEvent(new Event('open'));
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', pairs: ['GB/NG'] }));
    const quote = { pair: 'GB/NG', rate: 1500, timestamp: '2026-01-01T12:00:00Z' };
    socket.dispatchEvent(new MessageEvent('message', { data: '{}' }));
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(quote) }));
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote).toHaveBeenCalledWith(quote);
    socket.dispatchEvent(new Event('error'));
    expect(onError).toHaveBeenCalledTimes(1);
    stop();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('provides safe cleanup when WebSocket is unavailable', () => {
    vi.stubGlobal('WebSocket', undefined);
    const stop = subscribeToFxQuotes('GB-NG', vi.fn());
    expect(stop).not.toThrow();
  });
});
