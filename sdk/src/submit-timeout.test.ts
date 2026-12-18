import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc, type Transaction } from "@stellar/stellar-sdk";
import {
  CONFIRMATION_POLL_INTERVAL_MS as interval,
  DEFAULT_CONFIRMATION_WAIT_MS,
  MAX_CONFIRMATION_POLLS,
  SwiftRemitClient,
} from "./client.js";
import { TransactionTimeoutError } from "./errors.js";

const sendTransaction = vi.fn();
const getTransaction = vi.fn();

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class {
        sendTransaction = sendTransaction;
        getTransaction = getTransaction;
      },
    },
  };
});

const hash = "ab".repeat(32);
const tx = {} as Transaction;
const missing = { status: rpc.Api.GetTransactionStatus.NOT_FOUND };

describe("submitSignedTransaction – confirmation bounds", () => {
  let client: SwiftRemitClient;

  beforeEach(() => {
    vi.useFakeTimers();
    sendTransaction.mockReset().mockResolvedValue({ status: "PENDING", hash });
    getTransaction.mockReset().mockResolvedValue(missing);
    client = new SwiftRemitClient({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      networkPassphrase: "Test SDF Network ; September 2015",
      rpcUrl: "https://soroban-testnet.stellar.org",
      retries: 0,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects with TransactionTimeoutError if the transaction never confirms", async () => {
    const result = client.submitSignedTransaction(tx, { maxWaitMs: interval });
    const check = expect(result).rejects.toBeInstanceOf(TransactionTimeoutError);
    await vi.advanceTimersByTimeAsync(interval);
    await check;
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("reports the hash, elapsed time and initial poll plus two retries", async () => {
    const result = client.submitSignedTransaction(tx, { maxWaitMs: 2 * interval });
    const check = expect(result).rejects.toMatchObject({
      hash, waitedMs: 2 * interval, polls: 3,
    });
    await vi.advanceTimersByTimeAsync(2 * interval);
    await check;
    expect(getTransaction).toHaveBeenCalledTimes(3);
    expect(getTransaction).toHaveBeenLastCalledWith(hash);
  });

  it("stops at the poll cap even when the time budget is much larger", async () => {
    const result = client.submitSignedTransaction(tx, {
      maxWaitMs: 2 * MAX_CONFIRMATION_POLLS * interval,
    });
    const check = expect(result).rejects.toMatchObject({
      polls: MAX_CONFIRMATION_POLLS,
      waitedMs: (MAX_CONFIRMATION_POLLS - 1) * interval,
    });
    await vi.advanceTimersByTimeAsync(MAX_CONFIRMATION_POLLS * interval);
    await check;
    await vi.advanceTimersByTimeAsync(5 * interval);
    expect(getTransaction).toHaveBeenCalledTimes(MAX_CONFIRMATION_POLLS);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns the successful response before the deadline and stops polling", async () => {
    const success = { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 42 };
    getTransaction.mockResolvedValueOnce(missing).mockResolvedValueOnce(success);
    const result = client.submitSignedTransaction(tx, { maxWaitMs: 3 * interval });
    await vi.advanceTimersByTimeAsync(interval);
    await expect(result).resolves.toEqual(success);
    await vi.advanceTimersByTimeAsync(3 * interval);
    expect(getTransaction).toHaveBeenCalledTimes(2);
  });

  it("uses the default wait budget when maxWaitMs is omitted", async () => {
    const result = client.submitSignedTransaction(tx);
    const check = expect(result).rejects.toMatchObject({
      waitedMs: DEFAULT_CONFIRMATION_WAIT_MS,
      polls: 1 + DEFAULT_CONFIRMATION_WAIT_MS / interval,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_CONFIRMATION_WAIT_MS - 1);
    expect(getTransaction).toHaveBeenCalledTimes(DEFAULT_CONFIRMATION_WAIT_MS / interval);
    await vi.advanceTimersByTimeAsync(1);
    await check;
  });
});
