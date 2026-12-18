import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeToScVal, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { SwiftRemitClient } from "./client.js";
import type { FeeEstimate, RetryPolicy } from "./types.js";

const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const other = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const amount = 10_000n;
const corridor = { currency: "USD", country: "NG" };
const now = new Date("2026-01-01T00:00:00Z");

function setup() {
  const client = new SwiftRemitClient({
    contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    networkPassphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
  });
  const simulate = vi.spyOn(client as unknown as {
    simulateCall(account: string, method: string, args: xdr.ScVal[], policy?: RetryPolicy): Promise<xdr.ScVal>;
  }, "simulateCall").mockResolvedValue(nativeToScVal({
    platform_fee: 100, protocol_fee: 25, net_amount: 9875,
  }));
  return { client, simulate };
}

describe("SwiftRemitClient – estimateFee", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("simulates get_fee_breakdown and returns a typed FeeEstimate", async () => {
    const { client, simulate } = setup();
    const estimate: FeeEstimate = await client.estimateFee(amount, corridor, sender);
    expect(simulate).toHaveBeenCalledTimes(1);
    const [account, method, args] = simulate.mock.calls[0];
    expect(account).toBe(sender);
    expect(method).toBe("get_fee_breakdown");
    expect(args.map((arg) => scValToNative(arg))).toEqual([amount, "USD", "NG"]);
    expect(estimate).toEqual({
      amount, platformFee: 100n, protocolFee: 25n, totalFee: 125n,
      netAmount: 9875n, estimatedAt: now, fromCache: false,
    });
  });

  it("serves the original estimate within the 30 second TTL", async () => {
    const { client, simulate } = setup();
    const first = await client.estimateFee(amount, corridor, sender);
    vi.advanceTimersByTime(29_999);
    const cached = await client.estimateFee(amount, { ...corridor }, sender);
    expect(cached).toEqual({ ...first, fromCache: true });
    expect(first.fromCache).toBe(false);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it("refreshes at 30 seconds even if the cache was read just before expiry", async () => {
    const { client, simulate } = setup();
    await client.estimateFee(amount, corridor, sender);
    vi.advanceTimersByTime(29_999);
    expect((await client.estimateFee(amount, corridor, sender)).fromCache).toBe(true);
    simulate.mockResolvedValueOnce(nativeToScVal({
      platform_fee: 150, protocol_fee: 25, net_amount: 9825,
    }));
    vi.advanceTimersByTime(1);
    const refreshed = await client.estimateFee(amount, corridor, sender);
    expect(refreshed).toMatchObject({ fromCache: false, totalFee: 175n, netAmount: 9825n });
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it("caches each amount, currency, country and sender independently", async () => {
    const { client, simulate } = setup();
    const keys = [
      [amount, corridor, sender],
      [amount + 1n, corridor, sender],
      [amount, { ...corridor, currency: "EUR" }, sender],
      [amount, { ...corridor, country: "GH" }, sender],
      [amount, corridor, other],
    ] as const;
    for (const fromCache of [false, true]) {
      for (const [value, route, account] of keys) {
        const estimate = await client.estimateFee(value, route, account);
        expect(estimate.fromCache).toBe(fromCache);
        expect(estimate.amount).toBe(value);
      }
    }
    expect(simulate).toHaveBeenCalledTimes(keys.length);
  });

  it("forwards the explicit retry policy to simulateCall", async () => {
    const { client, simulate } = setup();
    const policy = { retries: 2, delayMs: 50, backoffFactor: 3 };
    await client.estimateFee(amount, corridor, sender, policy);
    expect(simulate).toHaveBeenCalledWith(sender, "get_fee_breakdown", expect.any(Array), policy);
  });
});
