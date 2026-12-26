# @swiftremit/sdk

TypeScript/JavaScript client SDK for the **SwiftRemit** Soroban smart contract on Stellar.

> **New to SwiftRemit?** See the [Quickstart guide](./QUICKSTART.md) for a complete end-to-end Node.js example.

## Installation

```bash
npm install @swiftremit/sdk @stellar/stellar-sdk
```

## Quick Start

```typescript
import { SwiftRemitClient, Networks, RpcUrls, toStroops, parseU64ReturnValue } from "@swiftremit/sdk";
import { Keypair } from "@stellar/stellar-sdk";

const client = new SwiftRemitClient({
  contractId: "CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
});

// Query remittance
const remittance = await client.getRemittance(
  "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  1n
);
console.log(remittance);

// Create remittance
const senderKeypair = Keypair.fromSecret("SXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
const tx = await client.createRemittance({
  sender: senderKeypair.publicKey(),
  agent: "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  amount: toStroops(100), // 100 USDC
});

const result = await client.submitTransaction(tx, senderKeypair);
console.log("Remittance created:", result.hash);

// The new remittance's ID comes back as the transaction's return value.
const remittanceId = parseU64ReturnValue(result);
```

### Reading a created ID

`create_remittance`, `create_escrow`, and `propose` each return the ID they just
created. `parseU64ReturnValue(result)` decodes that ID from the submitted
transaction's `returnValue`.

`getRemittanceCount()` is **not** a safe substitute. It reports the contract's
global counter at read time, so with concurrent senders it can already have moved
past your own remittance, and you would read another sender's ID.

## Features

- ✅ Fully typed TypeScript interfaces
- ✅ All contract functions wrapped (read & write)
- ✅ Automatic XDR conversion
- ✅ Transaction simulation & assembly
- ✅ Helper utilities (`toStroops`, `fromStroops`)
- ✅ Real-time event subscription via Horizon SSE (`subscribeToRemittanceEvents`)

## API Reference

> **Full API Documentation:** See the [generated TypeDoc documentation](https://swiftremit.github.io/sdk-docs/) for complete API reference including all 150+ methods across remittances, governance, KYC, blacklist, circuit breakers, escrow, fee management, treasury, settlements, and multi-sig operations.

The sections below provide a quick reference for the most commonly used methods. For detailed documentation of all available methods, parameter types, and return values, refer to the generated TypeDoc documentation linked above.

### Client Initialization

```typescript
const client = new SwiftRemitClient({
  contractId: string;
  networkPassphrase: string;
  rpcUrl: string;
  fee?: string; // optional, defaults to BASE_FEE
});
```

### Query Methods (Read-Only)

All query methods require a `sourceAddress` for simulation:

- `getRemittance(sourceAddress, remittanceId)` → `Remittance`
- `getRemittancesBySender(sourceAddress, sender, offset, limit)` → `bigint[]`
- `getSenderRemittances(sourceAddress, sender, start, limit)` → `bigint[]`
- `getAgentRemittances(sourceAddress, agent, start, limit)` → `bigint[]`
- `getAccumulatedFees(sourceAddress)` → `bigint`
- `isAgentRegistered(sourceAddress, agent)` → `boolean`
- `isTokenWhitelisted(sourceAddress, token)` → `boolean`
- `getPlatformFeeBps(sourceAddress)` → `number`
- `getRemittanceCount(sourceAddress)` → `bigint`
- `getTotalVolume(sourceAddress)` → `bigint`
- `getAdminCount(sourceAddress)` → `number`
- `health(sourceAddress)` → `HealthStatus`
- `getAgentStats(sourceAddress, agent)` → `AgentStats`
- `getAgentReputation(sourceAddress, agent)` → `number`
- `getCircuitBreakerStatus(sourceAddress)` → `CircuitBreakerStatus`
- `getAgentDailyCap(sourceAddress, agent)` → `bigint`
- `getDisputeWindow(sourceAddress)` → `bigint`

### Write Methods (Return Prepared Transaction)

All write methods return a `Transaction` that must be signed and submitted:

**Admin Functions:**
- `initialize(admin, params)` — One-time contract setup
- `registerAgent(admin, agent, kycHash?)` — Register new agent
- `removeAgent(admin, agent)` — Remove agent
- `updateFee(admin, feeBps)` — Update platform fee
- `withdrawFees(admin, to)` — Withdraw platform fees
- `setDailyLimit(admin, currency, country, limit)` — Set send limits
- `setAgentDailyCap(admin, agent, cap)` — Set agent withdrawal cap
- `addAdmin(caller, newAdmin)` — Add new admin
- `resolveDispute(admin, remittanceId, inFavourOfSender)` — Resolve dispute

**User Functions:**
- `createRemittance(params)` — Create new remittance
- `batchCreateRemittances(sender, entries)` — Batch create
- `confirmPayout(agent, remittanceId, proof?, recipientDetailsHash?)` — Confirm payout
- `confirmPartialPayout(agent, remittanceId, amount)` — Partial payout
- `cancelRemittance(sender, remittanceId)` — Cancel pending remittance
- `markFailed(agent, remittanceId)` — Mark as failed
- `raiseDispute(sender, remittanceId, evidenceHash)` — Raise dispute
- `processExpiredRemittances(caller, remittanceIds)` — Batch refund expired

**Integrator Functions:**
- `withdrawIntegratorFees(integrator, to)` — Withdraw integrator fees

### KYC, blacklist and remittance iteration

The SDK returns a transaction for KYC and blacklist updates. Sign and submit it
using the normal transaction flow:

```ts
const tx = await client.setKycApproved(admin, user, true, 2_000_000_000n);
const approved = await client.isKycApproved(user);
// The older form is also supported: isKycApproved(sourceAddress, user).

const blacklistTx = await client.setBlacklistStatus(admin, user, true);
```

The KYC `expiry` argument is a `bigint` Unix timestamp in seconds. Older
`blacklistUser`, `removeFromBlacklist` and `setUserBlacklisted` methods are
still available but deprecated; use `setBlacklistStatus` for new code.

```ts
for await (const id of client.iterateRemittancesBySender(sender, { pageSize: 50 })) {
  console.log(id);
}
for await (const id of client.iterateRemittancesByAgent(agent, { pageSize: 50 })) {
  console.log(id);
}
```

Both iterators default to 50 IDs per page (range 1–100), advance by the number
actually returned, and stop on an empty page. Set `sourceAddress` in the options
when the Soroban simulation account should differ from the sender or agent.

### Utilities

```typescript
import { toStroops, fromStroops, USDC_MULTIPLIER } from "@swiftremit/sdk";

toStroops(100);      // 100 USDC → 1_000_000_000n stroops
fromStroops(1_000_000_000n); // → 100 USDC
```

## Retry Behaviour

### Global configuration

Retry settings are configured once in the client constructor and apply to all read operations (simulation calls):

```typescript
const client = new SwiftRemitClient({
  contractId: "CXXX",
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
  retries: 3,           // max retry attempts on transient RPC errors (default: 3)
  retryDelayMs: 1000,   // initial delay before first retry in ms (default: 1000)
  retryBackoffFactor: 2 // multiplier applied after each retry (default: 2 → 1s, 2s, 4s)
});
```

Only transient errors trigger a retry: HTTP 429, 503, `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, network errors, and RPC timeouts. Non-transient errors (simulation failures, invalid signatures, auth errors) fail immediately.

### Per-operation retry policy

Write operations (those that call `submitTransaction`) default to **no retries** because most are non-idempotent. You can override this globally or per-call:

```typescript
import { RetryPolicies } from "@swiftremit/sdk";
import type { RetryPolicy } from "@swiftremit/sdk";

// ── Global write default ───────────────────────────────────────────────────
// Default: no retries for writes
const client = new SwiftRemitClient({
  contractId: "CXXX",
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
  writeRetryPolicy: { retries: 0 }, // default — explicit for clarity
});

// ── Per-call override ──────────────────────────────────────────────────────
const createTx = await client.createRemittance({
  sender: senderKeypair.publicKey(),
  agent: agentAddress,
  amount: toStroops(100),
  idempotencyKey: "order-abc-123", // idempotency key makes this safe to retry
});

// Supply an idempotency key → safe to retry the submit
const result = await client.submitTransaction(createTx, senderKeypair, {
  retryPolicy: RetryPolicies.AGGRESSIVE, // { retries: 5, delayMs: 500, backoffFactor: 1.5 }
});

// Non-idempotent operations — rely on the default (no retries)
const cancelTx = await client.cancelRemittance(senderKeypair.publicKey(), 1n);
await client.submitTransaction(cancelTx, senderKeypair); // 0 retries by default
```

### Custom retry policy

```typescript
import type { RetryPolicy } from "@swiftremit/sdk";

const myPolicy: RetryPolicy = { retries: 2, delayMs: 300, backoffFactor: 2 };
await client.submitTransaction(tx, keypair, { retryPolicy: myPolicy });
```

| Operation category | Default retry behaviour |
|---|---|
| Read (simulation) | Global `retries` (default 3), exponential backoff |
| Write submit (`sendTransaction`) | `writeRetryPolicy` (default: 0 retries) |
| Write confirmation polling (`getTransaction`) | Global `retries` — always safe because polling is idempotent |

## Fee Estimation

Estimate fees before committing a transaction. Results are cached for 30 seconds per unique (sender, amount, corridor) combination:

```typescript
import { toStroops, fromStroops } from "@swiftremit/sdk";
import type { Corridor, FeeEstimate } from "@swiftremit/sdk";

const amount = toStroops(100); // 100 USDC in stroops
const corridor: Corridor = { currency: "USDC", country: "NG" };

const estimate: FeeEstimate = await client.estimateFee(
  amount,
  corridor,
  senderAddress
);

console.log(`Send:          ${fromStroops(estimate.amount)} USDC`);
console.log(`Platform fee:  ${fromStroops(estimate.platformFee)} USDC`);
console.log(`Protocol fee:  ${fromStroops(estimate.protocolFee)} USDC`);
console.log(`Recipient gets: ${fromStroops(estimate.netAmount)} USDC`);
console.log(`Cached:        ${estimate.fromCache}`);
```

### With a custom retry policy

```typescript
const estimate = await client.estimateFee(amount, corridor, senderAddress, {
  retries: 2, delayMs: 200,
});
```

### `FeeEstimate` type

```typescript
interface FeeEstimate {
  amount: bigint;      // Requested send amount
  platformFee: bigint; // SwiftRemit platform fee
  protocolFee: bigint; // Stellar protocol fee
  netAmount: bigint;   // Recipient receives (amount − totalFee)
  totalFee: bigint;    // platformFee + protocolFee
  estimatedAt: Date;
  fromCache: boolean;  // true when served from the 30-second cache
}
```

## Escrow SDK methods (#1900)

The TypeScript SDK exposes `Escrow` and `EscrowStatus` (`"Pending" | "Released" | "Refunded"`). Amounts and transfer IDs are `bigint` integers in token atomic units (7 decimals for USDC), not floating-point display values.

```typescript
import type { Escrow, EscrowStatus } from "@swiftremit/sdk";

// Prepare an escrow transaction; sign and submit it with the sender's keypair.
const createTx = await client.createEscrow(senderAddress, recipientAddress, 10_000_000n);
await client.submitTransaction(createTx, senderKeypair);

// Use the returned transfer ID from the transaction result, not a guessed counter.
const escrow: Escrow = await client.getEscrow(senderAddress, transferId);
const status: EscrowStatus = escrow.status;
const ttl = await client.getEscrowTtl(senderAddress);

// Admin releases; the original sender can refund according to expiry rules.
const releaseTx = await client.releaseEscrow(adminAddress, transferId);
const refundTx = await client.refundEscrow(senderAddress, transferId);
const expireTx = await client.processExpiredEscrows(adminAddress, [transferId]);

// The sender can release on their own authority, or extend the refund expiry
// (newExpiry is a Unix timestamp in seconds and must be in the future).
const senderReleaseTx = await client.senderReleaseEscrow(senderAddress, transferId);
const extendTx = await client.extendEscrowExpiry(senderAddress, transferId, BigInt(Math.floor(Date.now() / 1000) + 86_400));
```

Read-only calls require a `sourceAddress` because the RPC simulation must be constructed using a Stellar account. Write methods prepare a transaction; they do not submit it automatically. Refunding before expiry raises `ErrorCode.EscrowNotYetExpired` (85).

## Oracle SDK methods (#1901)

```typescript
// An admin sets the oracle contract address; the optional limit is in ledgers.
const configureTx = await client.setOracle(adminAddress, oracleAddress, 120);
await client.submitTransaction(configureTx, adminKeypair);

// Read-only simulations require a source account address.
const configuredOracle: string | null = await client.getOracle(senderAddress);
const rate: number | null = await client.getOracleRate(senderAddress);
```

## Contract error enum generation (#1898, #1899)

`ErrorCode` is generated from the numeric `ContractError` discriminants in `src/errors.rs` to `sdk/src/errors.generated.ts`. Never edit the generated file by hand. From the SDK directory:

```bash
npm run gen:errors    # regenerate after changing Rust contract errors
npm run check:errors  # verify committed generated file matches Rust; also runs in SDK CI
```

`EscrowNotYetExpired = 85` returns the message **"Escrow has not expired yet"** and instructs callers to wait until the escrow expiry deadline before refunding.

## Testing with SwiftRemitMockClient

SDK consumers can write integration tests without a live Stellar network by using `SwiftRemitMockClient` from the separate `@swiftremit/sdk/testing` entry point:

```bash
npm install @swiftremit/sdk
```

```typescript
import { SwiftRemitMockClient } from "@swiftremit/sdk/testing";
import type { MockTxResult } from "@swiftremit/sdk/testing";

const AGENT = "GAGENT...";
const SENDER = "GSENDER...";

describe("payment service", () => {
  let client: SwiftRemitMockClient;

  beforeEach(() => {
    client = new SwiftRemitMockClient({ feeBps: 100 }); // 1% platform fee
    client.seedAgent(AGENT);
  });

  it("creates a pending remittance", async () => {
    const result: MockTxResult = await client.createRemittance({
      sender: SENDER,
      agent: AGENT,
      amount: 100_000_000n, // 10 USDC
    });

    expect(result.id).toBeDefined();

    const r = await client.getRemittance(SENDER, result.id!);
    expect(r.status).toBe("Pending");
  });

  it("confirms payout and accumulates fees", async () => {
    const { id } = await client.createRemittance({
      sender: SENDER, agent: AGENT, amount: 100_000_000n,
    });
    await client.confirmPayout(AGENT, id!);

    const r = await client.getRemittance(SENDER, id!);
    expect(r.status).toBe("Completed");
    expect(await client.getAccumulatedFees(SENDER)).toBeGreaterThan(0n);
  });
});
```

### Seed helpers (chainable)

```typescript
const client = new SwiftRemitMockClient()
  .seedAgent("GAGENT...")      // pre-register an agent
  .seedToken("GUSDC...")       // whitelist a token
  .seedAdmin("GADMIN...")      // add an admin
  .seedRemittance(existingR)   // inject an existing remittance
  .setFeeBps(200);             // 2% platform fee
```

### Write operation results

Unlike the real client (which returns a Stellar `Transaction` to be signed and submitted), the mock write methods apply state immediately and return a `MockTxResult`:

```typescript
interface MockTxResult {
  txHash: string;  // fake transaction hash (e.g. "MOCK_TX_00000001")
  id?: bigint;     // remittance ID, present for createRemittance
}
```

### Dependency injection

Use TypeScript structural typing to inject the mock wherever your production code uses the real client:

```typescript
// Production service accepts any compatible shape
type RemittanceReader = Pick<SwiftRemitClient, "getRemittance" | "getRemittancesBySender">;

function createDashboard(client: RemittanceReader) { /* ... */ }

// In tests
createDashboard(new SwiftRemitMockClient());

// In production
createDashboard(new SwiftRemitClient(opts));
```

## Governance

The SDK exposes four methods for interacting with the on-chain governance module.

### Types

```typescript
type ProposalState = "Pending" | "Approved" | "Executed" | "Expired";

type ProposalAction =
  | { UpdateFee: number }
  | { RegisterAgent: string }
  | { RemoveAgent: string }
  | { AddAdmin: string }
  | { RemoveAdmin: string }
  | { UpdateQuorum: number }
  | { UpdateTimelock: bigint };

interface Proposal {
  id: bigint;
  proposer: string;
  action: ProposalAction;
  state: ProposalState;
  createdAt: bigint;
  expiry: bigint;
  approvalCount: number;
  approvalTimestamp: bigint | null;
}
```

### Methods

```typescript
// Fetch a single proposal by ID (read-only)
const proposal = await client.getProposal(sourceAddress, 0n);
console.log(proposal.state); // "Pending"

// Fetch all Pending and Approved proposals (iterates IDs until NotFound)
const active = await client.getActiveProposals(sourceAddress);

// Cast an approval vote (admin only) — returns a prepared Transaction
const voteTx = await client.voteOnProposal(adminAddress, 0n);
await client.submitTransaction(voteTx, adminKeypair);

// Execute an approved proposal after the timelock (admin only)
const execTx = await client.executeProposal(adminAddress, 0n);
await client.submitTransaction(execTx, adminKeypair);
```

## Types

All contract types are exported:

```typescript
import type {
  Remittance,
  RemittanceStatus,
  AgentStats,
  CircuitBreakerStatus,
  HealthStatus,
  FeeBreakdown,
  BatchCreateEntry,
  CreateRemittanceParams,
  SettlementConfig,
} from "@swiftremit/sdk";
```

## Real-Time Event Subscription

Subscribe to contract events without polling `getRemittance` repeatedly:

```typescript
import { SwiftRemitClient, Networks, RpcUrls } from "@swiftremit/sdk";

const client = new SwiftRemitClient({
  contractId: "CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
});

// Subscribe to all events for a specific remittance
const unsubscribe = client.subscribeToRemittanceEvents(
  (event) => {
    console.log(`[${event.type}] remittance #${event.remittanceId} at ledger ${event.ledger}`);
    if (event.type === "completed") {
      console.log("Payout confirmed!");
      unsubscribe(); // stop listening once done
    }
  },
  { remittanceId: 42n } // optional filter
);

// Subscribe to all events (no filter)
const unsubAll = client.subscribeToRemittanceEvents((event) => {
  console.log(event);
});

// Stop the subscription
unsubAll();
```

### Event types

| `event.type` | Trigger |
|---|---|
| `created` | New remittance created |
| `completed` | Payout confirmed and settled |
| `cancelled` | Remittance cancelled by sender |
| `failed` | Payout marked as failed |
| `disputed` | Dispute raised on a failed remittance |

### Filtering

Pass a `SubscribeOptions` object as the second argument:

```typescript
// Filter by remittance ID
client.subscribeToRemittanceEvents(cb, { remittanceId: 42n });

// Resume from a saved cursor (paging token)
client.subscribeToRemittanceEvents(cb, { cursor: "1234567890-0" });
```

The subscription reconnects automatically with exponential back-off (1 s → 30 s) on stream disconnect.

## Example: Full Remittance Flow

```typescript
import { SwiftRemitClient, Networks, RpcUrls, toStroops } from "@swiftremit/sdk";
import { Keypair } from "@stellar/stellar-sdk";

const client = new SwiftRemitClient({
  contractId: "CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
});

const sender = Keypair.fromSecret("SXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
const agent = Keypair.fromSecret("SXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");

// 1. Create remittance
const createTx = await client.createRemittance({
  sender: sender.publicKey(),
  agent: agent.publicKey(),
  amount: toStroops(100),
});
const createResult = await client.submitTransaction(createTx, sender);
console.log("Created:", createResult.hash);

// 2. Agent confirms payout
const confirmTx = await client.confirmPayout(agent.publicKey(), 1n);
const confirmResult = await client.submitTransaction(confirmTx, agent);
console.log("Confirmed:", confirmResult.hash);

// 3. Query final state
const remittance = await client.getRemittance(sender.publicKey(), 1n);
console.log("Status:", remittance.status); // "Completed"
```

## Example: Batch Remittance Creation

Use `batchCreateRemittances` to submit up to `MAX_BATCH_SIZE` (50) remittances
in a single transaction. Each entry can optionally include `currency` and
`country` metadata for corridor-level daily-limit tracking.

```typescript
import {
  SwiftRemitClient,
  MAX_BATCH_SIZE,
  Networks,
  RpcUrls,
  toStroops,
} from "@swiftremit/sdk";
import type { BatchCreateEntry } from "@swiftremit/sdk";
import { Keypair } from "@stellar/stellar-sdk";

const client = new SwiftRemitClient({
  contractId: "CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
});

const sender = Keypair.fromSecret("SXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
const agentAddress = "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

const entries: BatchCreateEntry[] = [
  { agent: agentAddress, amount: toStroops(50),  currency: "USDC", country: "NG" },
  { agent: agentAddress, amount: toStroops(75),  currency: "USDC", country: "GH" },
  { agent: agentAddress, amount: toStroops(100), currency: "USDC", country: "KE" },
];

// Client-side validation: throws if entries.length > MAX_BATCH_SIZE (50)
const batchTx = await client.batchCreateRemittances(sender.publicKey(), entries);
const result = await client.submitTransaction(batchTx, sender);
console.log("Batch submitted:", result.hash);
```

## License

MIT

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for version history and migration guides.

## React Native

A React Native wrapper is available in `sdk/react-native/`. It wraps the core TypeScript SDK with:

- A `SwiftRemitSigner` interface so any wallet (expo-secure-store, react-native-keychain, WalletConnect) can be plugged in without changing call sites.
- `SwiftRemitRNClient` — extends `SwiftRemitClient` with a `submitSigned(tx)` method that signs via the injected signer.
- React hooks: `useMutation`, `useCreateRemittance`, `useRemittanceQuery`, `useNetworkToggle`.

### Installation

```bash
npm install @swiftremit/react-native-sdk @swiftremit/sdk @stellar/stellar-sdk
# or
yarn add @swiftremit/react-native-sdk @swiftremit/sdk @stellar/stellar-sdk
```

### Quick Start

```typescript
import { SwiftRemitRNClient, Networks, RpcUrls, toStroops } from '@swiftremit/react-native-sdk';
import * as SecureStore from 'expo-secure-store';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';

// 1. Implement the signer using expo-secure-store
const signer = {
  async getPublicKey() {
    return (await SecureStore.getItemAsync('stellar_public_key')) ?? '';
  },
  async signTransaction(xdr: string, { networkPassphrase }: { networkPassphrase: string }) {
    const secret = await SecureStore.getItemAsync('stellar_secret_key');
    if (!secret) throw new Error('No key stored');
    const keypair = Keypair.fromSecret(secret);
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    tx.sign(keypair);
    return tx.toXDR();
  },
};

// 2. Create the client
const client = new SwiftRemitRNClient({
  contractId: 'CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  networkPassphrase: Networks.TESTNET,
  rpcUrl: RpcUrls.TESTNET,
  signer,
});

// 3. Create a remittance — sign and submit in one call
const address = await client.getAddress();
const tx = await client.createRemittance({
  sender: address,
  agent: 'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  amount: toStroops(100),
});
const result = await client.submitSigned(tx);
console.log('Remittance created:', result.hash);
```

### Hooks

```tsx
import { useCreateRemittance, useNetworkToggle, toStroops } from '@swiftremit/react-native-sdk';

function SendScreen({ client }) {
  const { createRemittance, loading, error } = useCreateRemittance(client);
  const { network, toggle } = useNetworkToggle('testnet');

  return (
    <>
      <Button title={`Network: ${network}`} onPress={toggle} />
      <Button
        title={loading ? 'Sending…' : 'Send 100 USDC'}
        disabled={loading}
        onPress={() =>
          createRemittance({
            sender: '...',
            agent: '...',
            amount: toStroops(100),
          })
        }
      />
      {error && <Text>{error.message}</Text>}
    </>
  );
}
```

### Querying a remittance

`useRemittanceQuery` fetches once on mount and, with `pollMs`, keeps polling
until the remittance reaches a terminal status (`Completed`, `Cancelled`,
`Failed`, `Disputed`).

```tsx
import { useRemittanceQuery } from '@swiftremit/react-native-sdk';

function StatusScreen({ client, address, remittanceId }) {
  const { remittance, loading, error, refetch } = useRemittanceQuery(
    client,
    address,
    remittanceId,
    { pollMs: 3000 }
  );

  if (loading && !remittance) return <Text>Loading…</Text>;
  if (error) return <Text>{error.message}</Text>;
  return <Text>{remittance?.status}</Text>;
}
```

### Wrapping other write methods

`useMutation(fn)` owns the loading/error state and the mounted-ref guard, so a
new write hook only describes the operation:

```tsx
import { useCallback } from 'react';
import { useMutation } from '@swiftremit/react-native-sdk';

function useConfirmPayout(client) {
  const { mutate, loading, error } = useMutation(
    useCallback(
      async (params) => client.submitSigned(await client.confirmPayout(params)),
      [client]
    )
  );
  return { confirmPayout: mutate, loading, error };
}
```
