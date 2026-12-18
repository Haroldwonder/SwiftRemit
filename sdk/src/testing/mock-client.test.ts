import { beforeEach, describe, expect, it } from "vitest";
import { SwiftRemitMockClient } from "./mock-client.js";
import { ErrorCode, SwiftRemitError } from "../errors.js";
import type { Remittance } from "../types.js";

const source = "GSOURCE";
const token = "CTOKEN";
const params = { sender: "GSENDER", agent: "GAGENT", amount: 100_000n };
let client: SwiftRemitMockClient;

beforeEach(() => {
  client = new SwiftRemitMockClient({ feeBps: 100 });
});

describe("SwiftRemitMockClient – seed helpers", () => {
  it("seedAgent registers only the supplied agent", async () => {
    expect(await client.isAgentRegistered(source, params.agent)).toBe(false);
    client.seedAgent(params.agent);
    expect(await client.isAgentRegistered(source, params.agent)).toBe(true);
    expect(await client.isAgentRegistered(source, "GOTHER")).toBe(false);
  });

  it("seedToken whitelists the supplied token", async () => {
    expect(await client.isTokenWhitelisted(source, token)).toBe(false);
    client.seedToken(token);
    expect(await client.isTokenWhitelisted(source, token)).toBe(true);
  });

  it("seedRemittance makes a record queryable by its original id", async () => {
    const record: Remittance = {
      ...params, id: 42n, token, fee: 1_000n, status: "Completed",
      createdAt: 100n, failedAt: null, expiry: null, expiresAt: null,
    };
    client.seedRemittance({ ...record });
    await expect(client.getRemittance(source, record.id)).resolves.toEqual(record);
  });

  it("setFeeBps changes the fee only for subsequent remittances", async () => {
    client.seedAgent(params.agent);
    const first = await client.createRemittance(params);
    client.setFeeBps(250);
    const second = await client.createRemittance(params);
    expect((await client.getRemittance(source, first.id!)).fee).toBe(1_000n);
    expect((await client.getRemittance(source, second.id!)).fee).toBe(2_500n);
  });
});

describe("SwiftRemitMockClient – createRemittance", () => {
  it("returns a distinct bigint id for each remittance", async () => {
    client.seedAgent(params.agent);
    const first = await client.createRemittance(params);
    const second = await client.createRemittance(params);
    expect(typeof first.id).toBe("bigint");
    expect(typeof second.id).toBe("bigint");
    expect(second.id).not.toBe(first.id);
  });

  it("stores a new remittance as Pending", async () => {
    client.seedAgent(params.agent);
    const { id } = await client.createRemittance(params);
    await expect(client.getRemittance(source, id!)).resolves.toMatchObject({
      ...params, id, status: "Pending",
    });
  });

  it("rejects unregistered agents with AgentNotRegistered", async () => {
    const result = client.createRemittance(params);
    await expect(result).rejects.toBeInstanceOf(SwiftRemitError);
    await expect(result).rejects.toMatchObject({ code: ErrorCode.AgentNotRegistered });
  });
});
