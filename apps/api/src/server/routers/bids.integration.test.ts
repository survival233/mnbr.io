/** bids.accept against real Postgres and the real contract. See integration-harness.ts to run. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bidIdToEscrowId, centsToUsdc } from "@manebra/settlement";
import { HandoverEscrowAbi } from "@manebra/settlement/abi";
import { integrationEnabled, setupIntegration, WALLET_SEED } from "./integration-harness.js";

const DAY = 24 * 3600;

describe.skipIf(!integrationEnabled)("bids.accept on postgres + anvil", () => {
  let env: Awaited<ReturnType<typeof setupIntegration>>;
  let db: (typeof env)["db"];
  let server: (typeof env)["server"];
  let accept: (input: { bidId: string; idempotencyKey?: string }) => Promise<unknown>;
  let bidId: string;

  beforeAll(async () => {
    env = await setupIntegration();
    ({ db, server } = env);
    const { bidsRouter } = await import("./bids.js");
    accept = bidsRouter.createCaller({ prisma: db.prisma, userId: env.shopperId }).accept;
  });
  beforeEach(async () => {
    bidId = await env.newBid();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await env.anvil("evm_setAutomine", [true]);
  });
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
        (await provider.getOrCreateWallet(env.shopperId, "shopper_agent")).address,
        (await provider.getOrCreateWallet(env.travelerId, "traveler_agent")).address,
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
    await expect(accept({ bidId: await env.newBid(), idempotencyKey: key })).rejects.toMatchObject({ code: "CONFLICT" });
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
    await env.withFailingSave(bidId, () => expect(accept(input)).rejects.toThrow());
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

  it("does not accept when the transaction is sent but reverts on-chain", async () => {
    const send = server.operatorClient.writeContract;
    const spy = vi.spyOn(server.operatorClient, "writeContract").mockImplementationOnce(((req: any) =>
      // A zero payer reverts; the explicit gas skips estimation so it is still mined.
      send({ ...req, gas: 200_000n, args: [req.args[0], `0x${"0".repeat(40)}`, ...req.args.slice(2)] })) as any);
    await expect(accept({ bidId, idempotencyKey: bidId })).rejects.toThrow(/did not succeed on-chain/);
    expect(await effects()).toEqual(untouched);
    spy.mockRestore();
    await accept({ bidId, idempotencyKey: bidId });
    expect(await effects()).toEqual(once);
  });

  it("reports TIMEOUT while unconfirmed, then resumes once the transaction lands", async () => {
    const client = server.settlementPublicClient;
    const wait = client.waitForTransactionReceipt;
    vi.spyOn(client, "waitForTransactionReceipt").mockImplementation((args) => wait({ ...args, timeout: 300 }));
    await env.anvil("evm_setAutomine", [false]);
    await expect(accept({ bidId, idempotencyKey: bidId })).rejects.toMatchObject({ code: "TIMEOUT" });
    // Retrying while the first is still pending must not double-open or record anything.
    await expect(accept({ bidId, idempotencyKey: bidId })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(await effects()).toEqual(untouched);
    await env.anvil("evm_mine");
    await accept({ bidId, idempotencyKey: bidId });
    expect(await effects()).toEqual(once);
    expect(await opens()).toHaveLength(1);
  });
});
