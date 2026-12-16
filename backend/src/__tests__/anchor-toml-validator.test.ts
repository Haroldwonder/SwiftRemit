import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import {
  validateAnchorToml,
  fetchAnchorToml,
  invalidateTomlCache,
} from '../anchor-toml-validator';

vi.mock('axios');

const mockedAxios = vi.mocked(axios, true);

const EXPECTED_KEY = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVW';

const buildToml = (signingKey?: string): string => {
  const lines = [
    'VERSION="2.0.0"',
    'NETWORK_PASSPHRASE="Test SDF Network ; September 2015"',
    'TRANSFER_SERVER_SEP0024="https://example.com/sep24"',
    'WEB_AUTH_ENDPOINT="https://example.com/auth"',
  ];
  if (signingKey !== undefined) {
    lines.push(`SIGNING_KEY="${signingKey}"`);
  }
  return lines.join('\n');
};

describe('anchor-toml-validator', () => {
  const domains: string[] = [];

  const uniqueDomain = (label: string): string => {
    const domain = `${label}-${Math.random().toString(36).slice(2)}.example.com`;
    domains.push(domain);
    return domain;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    domains.forEach((domain) => invalidateTomlCache(domain));
    domains.length = 0;
    vi.restoreAllMocks();
  });

  it('returns true when SIGNING_KEY matches', async () => {
    const homeDomain = uniqueDomain('match');
    mockedAxios.get.mockResolvedValueOnce({ data: buildToml(EXPECTED_KEY) });

    const result = await validateAnchorToml(homeDomain, EXPECTED_KEY);

    expect(result).toBe(true);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });

  it('returns false when SIGNING_KEY does not match (spoofed anchor)', async () => {
    const homeDomain = uniqueDomain('spoofed');
    const spoofedKey = 'GSPOOFEDKEY0000000000000000000000000000000000000000000000000';
    mockedAxios.get.mockResolvedValueOnce({ data: buildToml(spoofedKey) });

    const result = await validateAnchorToml(homeDomain, EXPECTED_KEY);

    expect(result).toBe(false);
  });

  it('returns false when SIGNING_KEY is absent from the TOML', async () => {
    const homeDomain = uniqueDomain('missing-key');
    mockedAxios.get.mockResolvedValueOnce({ data: buildToml() });

    await expect(fetchAnchorToml(homeDomain)).rejects.toThrow();

    // Reset the mock for the validate call since fetchAnchorToml consumed it.
    mockedAxios.get.mockResolvedValueOnce({ data: buildToml() });

    const result = await validateAnchorToml(homeDomain, EXPECTED_KEY);

    expect(result).toBe(false);
  });

  it('returns false when fetch fails', async () => {
    const homeDomain = uniqueDomain('fetch-fail');
    mockedAxios.get.mockRejectedValueOnce(new Error('Network error'));

    const result = await validateAnchorToml(homeDomain, EXPECTED_KEY);

    expect(result).toBe(false);
  });
});