import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Reconciliation orchestration — the funding-gate monitoring seam. The pure
 * drift decision (classifyDrift) is covered in core/escrow-state.test.ts; here
 * we test the job wiring: query filter, batching, read-error handling, and the
 * heal-vs-escalate routing (including the idempotent ledger backfill on a
 * terminal heal). The chain client, prisma, and the event bus are mocked.
 */
const h = vi.hoisted(() => {
  const tx = {
    bid: { update: vi.fn(), findUniqueOrThrow: vi.fn() },
    payoutLedger: { findFirst: vi.fn(), create: vi.fn() },
  };
  return {
    tx,
    publicClient: { multicall: vi.fn(), getLogs: vi.fn(async () => [] as any[]) },
    prisma: {
      bid: { findMany: vi.fn() },
      $transaction: vi.fn(async (cb: any) => cb(tx)),
    },
    inngest: { send: vi.fn(async () => ({})) },
  };
});

vi.mock("viem", () => ({ createPublicClient: () => h.publicClient, http: () => ({}) }));
vi.mock("viem/chains", () => ({ base: {}, baseSepolia: {} }));
vi.mock("@manebra/db", () => ({ prisma: h.prisma, Prisma: {} }));
vi.mock("./config", () => ({
  settlementConfig: { chainEnv: "testnet", rpcUrl: "http://localhost:8545", escrowAddress: "0xESCROW" },
}));
vi.mock("./events", () => ({ inngest: h.inngest }));

import { reconcileEscrows } from "./reconcile.js";

type ChainMap = Record<string, number | "fail">;
function setChain(map: ChainMap) {
  h.publicClient.multicall.mockImplementation(async ({ contracts }: any) =>
    contracts.map((c: any) => {
      const escrowId = c.args[0] as string;
      const v = map[escrowId];
      if (v === "fail" || v === undefined) return { status: "failure", error: new Error("revert") };
      return { status: "success", result: BigInt(v) };
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  // Re-establish defaults cleared above.
  h.prisma.$transaction.mockImplementation(async (cb: any) => cb(h.tx));
  h.publicClient.getLogs.mockResolvedValue([]);
  h.inngest.send.mockResolvedValue({});
});

// On-chain enum: None=0, Opened=1, Funded=2, Released=3, Refunded=4.

describe("reconcileEscrows — drift routing", () => {
  it("counts an in-sync mirror and touches nothing", async () => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState: "funded" }]);
    setChain({ "0xE1": 2 }); // chain Funded == mirror funded

    const r = await reconcileEscrows();

    expect(r).toMatchObject({ checked: 1, inSync: 1, healed: 0 });
    expect(r.anomalies).toEqual([]);
    expect(r.readErrors).toEqual([]);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.inngest.send).not.toHaveBeenCalled();
  });

  it("heals a mirror that is behind the chain (benign forward drift)", async () => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState: "opened" }]);
    setChain({ "0xE1": 2 }); // chain Funded, mirror only opened → heal forward

    const r = await reconcileEscrows();

    expect(r).toMatchObject({ checked: 1, inSync: 0, healed: 1 });
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.tx.bid.update).toHaveBeenCalledWith({
      where: { id: "b1" },
      data: { escrowState: "funded" }, // non-terminal heal: no settle tx hash
    });
    expect(h.publicClient.getLogs).not.toHaveBeenCalled();
    expect(h.inngest.send).not.toHaveBeenCalled();
  });

  it("escalates a mirror that is AHEAD of the chain — never auto-fixes it", async () => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState: "funded" }]);
    setChain({ "0xE1": 1 }); // chain only Opened, mirror claims funded → anomaly

    const r = await reconcileEscrows();

    expect(r.healed).toBe(0);
    expect(r.anomalies).toEqual([
      { bidId: "b1", mirror: "funded", chain: "opened", reason: "mirror_ahead_of_chain" },
    ]);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.inngest.send).toHaveBeenCalledWith({
      name: "settlement/anomaly.detected",
      data: { bidId: "b1", mirror: "funded", chain: "opened", reason: "mirror_ahead_of_chain" },
    });
  });

  it.each([
    ["released", 2, "mirror_ahead_of_chain"],
    ["refunded", 2, "mirror_ahead_of_chain"],
    ["released", 4, "terminal_conflict"],
  ])("escalates a bid recorded as %s when the chain state is %i", async (escrowState, chain, reason) => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState }]);
    setChain({ "0xE1": chain });

    const r = await reconcileEscrows();

    expect(r.healed).toBe(0);
    expect(r.anomalies).toMatchObject([{ bidId: "b1", mirror: escrowState, reason }]);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("records a read error and moves on when the chain read fails", async () => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState: "funded" }]);
    setChain({ "0xE1": "fail" });

    const r = await reconcileEscrows();

    expect(r).toMatchObject({ checked: 1, inSync: 0, healed: 0 });
    expect(r.readErrors).toEqual(["b1"]);
    expect(r.anomalies).toEqual([]);
  });
});

describe("reconcileEscrows — terminal heal backfills the payout ledger (idempotent)", () => {
  it("writes an escrow_release ledger row with the recovered tx hash", async () => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState: "funded" }]);
    setChain({ "0xE1": 3 }); // chain Released, mirror funded → terminal heal
    h.publicClient.getLogs.mockResolvedValue([{ transactionHash: "0xTX" }]);
    h.tx.payoutLedger.findFirst.mockResolvedValue(null); // not yet recorded
    h.tx.bid.findUniqueOrThrow.mockResolvedValue({
      id: "b1",
      itemCostCentsSnapshot: 10_000,
      travelerFeeCents: 2_000,
      commissionCents: 1_800,
      totalCents: 13_800,
      currency: "USD",
    });

    const r = await reconcileEscrows();

    expect(r.healed).toBe(1);
    expect(h.publicClient.getLogs).toHaveBeenCalledTimes(1);
    expect(h.tx.bid.update).toHaveBeenCalledWith({
      where: { id: "b1" },
      data: { escrowState: "released", escrowSettleTxHash: "0xTX" },
    });
    expect(h.tx.payoutLedger.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bidId: "b1",
          type: "escrow_release",
          amountCents: 12_000, // itemCostCentsSnapshot + travelerFeeCents
          onchainTxHash: "0xTX",
          status: "succeeded",
          metadata: { healedByReconciliation: true },
        }),
      }),
    );
    expect(h.tx.payoutLedger.create.mock.calls.map(([c]) => [c.data.amountCents, c.data.metadata?.leg])).toEqual([
      [12_000, undefined],
      [1_800, "commission"],
    ]);
  });

  it("does not double-write the ledger row when it already exists", async () => {
    h.prisma.bid.findMany.mockResolvedValue([{ id: "b1", escrowId: "0xE1", escrowState: "funded" }]);
    setChain({ "0xE1": 4 }); // chain Refunded → terminal heal
    h.publicClient.getLogs.mockResolvedValue([{ transactionHash: "0xTX" }]);
    h.tx.payoutLedger.findFirst.mockResolvedValue({ id: "ledger_existing" });

    const r = await reconcileEscrows();

    expect(r.healed).toBe(1);
    expect(h.tx.bid.update).toHaveBeenCalledWith({
      where: { id: "b1" },
      data: { escrowState: "refunded", escrowSettleTxHash: "0xTX" },
    });
    expect(h.tx.payoutLedger.create).not.toHaveBeenCalled();
  });
});

describe("reconcileEscrows — query scope and batching", () => {
  it("scans open bids and recently settled ones, older than the grace window", async () => {
    h.prisma.bid.findMany.mockResolvedValue([]);
    const before = Date.now();

    await reconcileEscrows({ graceMs: 1_000 });

    const where = h.prisma.bid.findMany.mock.calls[0]![0].where;
    expect(where.escrowId).toEqual({ not: null });
    const [open, settled] = where.OR;
    expect(open).toEqual({ escrowState: { in: ["none", "opened", "funded"] } });
    expect(settled.escrowState).toEqual({ in: ["released", "refunded"] });
    expect(before - settled.updatedAt.gte.getTime()).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
    expect(where.updatedAt.lt).toBeInstanceOf(Date);
    const cutoff = where.updatedAt.lt.getTime();
    expect(cutoff).toBeLessThanOrEqual(before - 1_000 + 5); // ~now - graceMs
  });

  it("chunks reads into multicall batches of batchSize", async () => {
    h.prisma.bid.findMany.mockResolvedValue([
      { id: "b1", escrowId: "0xE1", escrowState: "opened" },
      { id: "b2", escrowId: "0xE2", escrowState: "opened" },
      { id: "b3", escrowId: "0xE3", escrowState: "opened" },
    ]);
    setChain({ "0xE1": 1, "0xE2": 1, "0xE3": 1 }); // all in sync (opened)

    const r = await reconcileEscrows({ batchSize: 2 });

    expect(r).toMatchObject({ checked: 3, inSync: 3 });
    expect(h.publicClient.multicall).toHaveBeenCalledTimes(2);
    expect(h.publicClient.multicall.mock.calls[0]![0].contracts).toHaveLength(2);
    expect(h.publicClient.multicall.mock.calls[1]![0].contracts).toHaveLength(1);
  });
});
