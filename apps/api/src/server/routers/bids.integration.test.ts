/**
 * bids.accept against a REAL Postgres and the REAL HandoverEscrow contract. Opt-in:
 *   npm run contracts:build -w @manebra/settlement && anvil --chain-id 84532
 *   TEST_DATABASE_URL=<migrated throwaway db> TEST_RPC_URL=http://127.0.0.1:8545 npx vitest run
 * Use a separate database from @manebra/db's integration tests, which drop tables.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bidIdToEscrowId, centsToUsdc } from "@manebra/settlement";
import { HandoverEscrowAbi } from "@manebra/settlement/abi";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const url = process.env.TEST_DATABASE_URL?.trim();
const rpc = process.env.TEST_RPC_URL?.trim();
for (const target of [url, rpc]) {
  if (target && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(target).hostname)) {
    throw new Error("TEST_DATABASE_URL and TEST_RPC_URL must be local and throwaway");
  }
}
// Anvil's public dev account #1: deployer, operator and attestor on the local chain.
const DEV_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const DAY = 24 * 3600;
const WALLET_SEED = "integration-test-wallet-seed";

describe.skipIf(!url || !rpc)("bids.accept on postgres + anvil", () => {
  let db: typeof import("@manebra/db");
  let server: typeof import("@manebra/settlement/server");
  let shopperId: string;
  let accept: (input: { bidId: string; idempotencyKey?: string }) => Promise<unknown>;
  let bidId: string;
  let itemRequestId: string;
  let travelerId: string;
  let tripId: string;

  const newBid = async () =>
    (
      await db.prisma.bid.create({
        data: {
          itemRequestId, travelerId, tripId,
          itemCostCentsSnapshot: 10_000, travelerFeeCents: 2_000, commissionCents: 1_200, totalCents: 13_200,
          promisedDeliveryDate: new Date("2027-01-10"),
        },
      })
    ).id;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const account = privateKeyToAccount(DEV_KEY);
    const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });
    const artifact = JSON.parse(
      readFileSync(
        new URL("../../../../../packages/settlement/contracts/out/HandoverEscrow.sol/HandoverEscrow.json", import.meta.url),
        "utf8",
      ),
    );
    const hash = await wallet.deployContract({
      abi: HandoverEscrowAbi,
      bytecode: artifact.bytecode.object as Hex,
      args: [account.address, account.address, account.address, account.address, account.address],
    });
    const { contractAddress } = await createPublicClient({
      chain: baseSepolia,
      transport: http(rpc),
    }).waitForTransactionReceipt({ hash });
    // Settlement config is parsed on import, so set it before importing the router.
    Object.assign(process.env, {
      CHAIN_ENV: "testnet",
      RPC_URL: rpc,
      HANDOVER_ESCROW_ADDRESS: contractAddress,
      ATTESTOR_PRIVATE_KEY: DEV_KEY,
      OPERATOR_PRIVATE_KEY: DEV_KEY,
      WALLET_PROVIDER: "local",
      LOCAL_WALLET_SEED: WALLET_SEED,
    });
    server = await import("@manebra/settlement/server");
    db = await import("@manebra/db");
    const { bidsRouter } = await import("./bids.js");
    const user = (role: "shopper" | "traveler") => {
      const id = randomUUID();
      return db.prisma.user.create({
        data: { id, email: `${id}@example.test`, fullName: role, userRole: role, isVerified: true },
      });
    };
    const shopper = await user("shopper");
    shopperId = shopper.id;
    travelerId = (await user("traveler")).id;
    tripId = (
      await db.prisma.travelerTrip.create({
        data: {
          travelerId, direction: "us_to_gh", departureCity: "Newark", destinationCity: "Accra",
          departureDate: new Date("2027-01-05"), luggageCapacityKg: 10,
        },
      })
    ).id;
    itemRequestId = (
      await db.prisma.itemRequest.create({
        data: {
          shopperId: shopper.id, itemName: "Phone", itemCostCents: 10_000, category: "electronics",
          direction: "us_to_gh", destinationCity: "Accra", expiresAt: new Date("2027-02-01"),
        },
      })
    ).id;
    accept = bidsRouter.createCaller({ prisma: db.prisma, userId: shopper.id }).accept;
  });
  beforeEach(async () => {
    bidId = await newBid();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => db.prisma.$disconnect());

  const effects = async () => ({
    status: (await db.prisma.bid.findUniqueOrThrow({ where: { id: bidId } })).status,
    ledger: await db.prisma.payoutLedger.count({ where: { bidId } }),
    events: (await db.outboxStore().fetchUnpublished(1000)).filter((e) => (e.payload as any).bidId === bidId).length,
  });
  const opens = async (id = bidId) =>
    server.settlementPublicClient.getContractEvents({
      address: server.settlementConfig.escrowAddress,
      abi: HandoverEscrowAbi,
      eventName: "EscrowOpened",
      args: { escrowId: bidIdToEscrowId(id) },
      fromBlock: "earliest",
    });
  /** Open this bid's escrow outside accept, as an earlier attempt would have. */
  const preOpen = async (over: { fee?: number; deadlineIn?: number } = {}) => {
    const provider = server.localWalletProvider(WALLET_SEED);
    const hash = await server.operatorClient.writeContract({
      address: server.settlementConfig.escrowAddress,
      abi: HandoverEscrowAbi,
      functionName: "open",
      args: [
        bidIdToEscrowId(bidId),
        (await provider.getOrCreateWallet(shopperId, "shopper_agent")).address,
        (await provider.getOrCreateWallet(travelerId, "traveler_agent")).address,
        centsToUsdc(12_000),
        centsToUsdc(over.fee ?? 1_200),
        BigInt(Math.floor(Date.now() / 1000) + (over.deadlineIn ?? 14 * DAY)),
      ],
    });
    await server.settlementPublicClient.waitForTransactionReceipt({ hash });
    return hash;
  };
  const untouched = { status: "pending", ledger: 0, events: 0 };
  const once = { status: "accepted", ledger: 1, events: 1 };

  it("records status, ledger and event once", async () => {
    await accept({ bidId });
    expect(await effects()).toEqual(once);
  });

  it("replays a retry with the same key without touching the chain again", async () => {
    const first = await accept({ bidId, idempotencyKey: bidId });
    expect(await accept({ bidId, idempotencyKey: bidId })).toEqual(first);
    expect(await opens()).toHaveLength(1);
    expect(await effects()).toEqual(once);
  });

  it("opens one escrow for concurrent requests sharing a key", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => accept({ bidId, idempotencyKey: bidId })));
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason.code).toBe("CONFLICT");
    expect(await opens()).toHaveLength(1);
    expect(await effects()).toEqual(once);
  });

  it("reports a key reused for another bid as CONFLICT", async () => {
    const key = randomUUID();
    await accept({ bidId, idempotencyKey: key });
    await expect(accept({ bidId: await newBid(), idempotencyKey: key })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("leaves no trace when the chain call fails, and a retry succeeds", async () => {
    const rpcDown = vi.spyOn(server.operatorClient, "writeContract").mockRejectedValue(new Error("rpc down"));
    await expect(accept({ bidId, idempotencyKey: bidId })).rejects.toThrow("rpc down");
    expect(await effects()).toEqual(untouched);
    rpcDown.mockRestore();
    await accept({ bidId, idempotencyKey: bidId });
    expect(await effects()).toEqual(once);
  });

  it.each([true, false])("recovers when the save fails after the escrow opened (keyed: %s)", async (keyed) => {
    const input = { bidId, ...(keyed ? { idempotencyKey: bidId } : {}) };
    const name = `f_${bidId.replace(/-/g, "_")}`;
    await db.prisma.$executeRawUnsafe(
      `ALTER TABLE payout_ledger ADD CONSTRAINT "${name}" CHECK (bid_id <> '${bidId}') NOT VALID`,
    );
    try {
      await expect(accept(input)).rejects.toThrow();
    } finally {
      await db.prisma.$executeRawUnsafe(`ALTER TABLE payout_ledger DROP CONSTRAINT "${name}"`);
    }
    expect(await effects()).toEqual(untouched);
    const [opened] = await opens();
    expect(opened).toBeDefined();

    await accept(input);
    expect(await effects()).toEqual(once);
    expect(await opens()).toHaveLength(1);
    expect(await db.prisma.payoutLedger.findFirstOrThrow({ where: { bidId } })).toMatchObject({
      onchainTxHash: opened!.transactionHash,
      metadata: { resumedEscrow: true },
    });
  });

  it("records once when concurrent accepts resume the same escrow", async () => {
    await preOpen();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => accept({ bidId })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason.code).toBe("CONFLICT");
    expect(await effects()).toEqual(once);
  });

  it.each([
    ["different terms", { fee: 1 }, /terms_mismatch/],
    ["a nearly expired deadline", { deadlineIn: DAY }, /deadline_too_close/],
  ])("refuses to adopt an escrow with %s", async (_name, over, message) => {
    await preOpen(over);
    await expect(accept({ bidId })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(message),
    });
    expect(await effects()).toEqual(untouched);
  });
});
