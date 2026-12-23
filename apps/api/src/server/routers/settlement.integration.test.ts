/**
 * Fund, release and refund against real Postgres and the real contracts, checking
 * that the DB never claims money moved when it did not, that a retry always
 * finishes the job, and that USDC moves exactly once. See integration-harness.ts to run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bidIdToEscrowId, centsToUsdc } from "@manebra/settlement";
import type { Address } from "viem";
import { integrationEnabled, setupIntegration, TREASURY, usdcAbi, WALLET_SEED } from "./integration-harness.js";

// No Inngest server here: record what would be sent; tests run the release step themselves.
const inngestSend = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock("inngest", () => ({ Inngest: class { send = inngestSend; } }));

type Step = "fund" | "release" | "refund";
const SUBTOTAL = centsToUsdc(12_000);
const FEE = centsToUsdc(1_200);
const TOTAL = SUBTOTAL + FEE;

describe.skipIf(!integrationEnabled)("escrow settlement on postgres + anvil", () => {
  let env: Awaited<ReturnType<typeof setupIntegration>>;
  let db: (typeof env)["db"];
  let server: (typeof env)["server"];
  let shopper: Address;
  let traveler: Address;
  let accept: () => Promise<unknown>;
  let run: Record<Step, () => Promise<unknown>>;
  let disputeId: string;
  let bidId: string;
  let refundAs: (userId: string) => Promise<unknown>;
  let resolveReleaseAs: (userId: string, disputeId: string) => Promise<unknown>;

  beforeAll(async () => {
    env = await setupIntegration();
    ({ db, server } = env);
    const ctx = { prisma: db.prisma, userId: env.shopperId };
    const bids = (await import("./bids.js")).bidsRouter.createCaller(ctx);
    const settlement = (await import("./settlement.js")).settlementRouter.createCaller(ctx);
    const { disputesRouter } = await import("./disputes.js");
    refundAs = (userId) =>
      disputesRouter.createCaller({ prisma: db.prisma, userId }).resolveRefund({ bidId, disputeId, notes: "test" });
    resolveReleaseAs = (userId, id) =>
      disputesRouter
        .createCaller({ prisma: db.prisma, userId })
        .resolveRelease({ bidId, disputeId: id, notes: "for the traveler" });
    const wallets = server.localWalletProvider(WALLET_SEED);
    shopper = (await wallets.getOrCreateWallet(env.shopperId, "shopper_agent")).address;
    traveler = (await wallets.getOrCreateWallet(env.travelerId, "traveler_agent")).address;
    accept = () => bids.accept({ bidId });
    run = {
      fund: () => settlement.fundBid({ bidId }),
      release: () => server.onReleaseScheduled(bidId),
      refund: () => refundAs(env.adminId),
    };
  });
  beforeEach(async () => {
    bidId = await env.newBid();
    await accept();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await env.anvil("evm_setAutomine", [true]);
  });
  afterAll(() => db.prisma.$disconnect());

  const mint = async () => {
    const hash = await server.operatorClient.writeContract({
      address: env.usdc, abi: usdcAbi, functionName: "mint", args: [shopper, TOTAL],
    });
    await server.settlementPublicClient.waitForTransactionReceipt({ hash });
  };
  /** Bring the bid to the point where `step` is the next thing to happen. */
  const prepare = async (step: Step) => {
    await mint();
    if (step === "fund") return;
    await run.fund();
    await db.prisma.bid.update({
      where: { id: bidId },
      data: { status: step === "release" ? "delivered" : "disputed" },
    });
    if (step === "refund") {
      disputeId = (
        await db.prisma.dispute.create({ data: { bidId, openedBy: env.shopperId, reason: "no_show" } })
      ).id;
    }
  };
  const recorded = async () => {
    const bid = await db.prisma.bid.findUniqueOrThrow({ where: { id: bidId }, include: { ledgerEntries: true } });
    return {
      status: bid.status,
      escrowState: bid.escrowState,
      ledger: bid.ledgerEntries.map((e) => `${e.type}:${e.amountCents}`).sort(),
    };
  };
  const balances = async () => {
    const [s, t, f, e] = await Promise.all(
      [shopper, traveler, TREASURY, env.escrow].map((a) =>
        server.settlementPublicClient.readContract({
          address: env.usdc, abi: usdcAbi, functionName: "balanceOf", args: [a],
        }),
      ),
    );
    return { shopper: s!, traveler: t!, treasury: f!, escrow: e! };
  };
  const moved = async (before: Awaited<ReturnType<typeof balances>>) => {
    const after = await balances();
    return Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - before[k as keyof typeof before]]));
  };
  const none = { shopper: 0n, traveler: 0n, treasury: 0n, escrow: 0n };
  const OPEN = "escrow_open:13200";
  const FUND = "escrow_fund:13200";
  const done = {
    fund: {
      record: { status: "funded", escrowState: "funded", ledger: [FUND, OPEN] },
      moved: { ...none, shopper: -TOTAL, escrow: TOTAL },
    },
    release: {
      record: {
        status: "delivered", escrowState: "released",
        ledger: [FUND, OPEN, "escrow_release:1200", "escrow_release:12000"],
      },
      moved: { ...none, traveler: SUBTOTAL, treasury: FEE, escrow: -TOTAL },
    },
    refund: {
      record: { status: "refunded", escrowState: "refunded", ledger: [FUND, OPEN, "escrow_refund:13200"] },
      moved: { ...none, shopper: TOTAL, escrow: -TOTAL },
    },
  } as const;
  /** Skip gas estimation so a doomed transaction is still sent and reverts on-chain. */
  const sendDoomed = () => {
    const send = server.attestorClient.writeContract;
    return vi.spyOn(server.attestorClient, "writeContract").mockImplementationOnce(((req: any) => {
      const args = [...req.args];
      if (req.functionName === "fundWithAuthorization") args[3] = `0x${"11".repeat(32)}`; // nonce not signed for
      else args[1] = args[1] + 1n; // deadline not signed for
      return send({ ...req, args, gas: 300_000n });
    }) as any);
  };

  describe.each(["fund", "release", "refund"] as const)("%s", (step) => {
    let before: Awaited<ReturnType<typeof balances>>;
    let start: Awaited<ReturnType<typeof recorded>>;
    beforeEach(async () => {
      await prepare(step);
      before = await balances();
      start = await recorded();
    });
    const expectDone = async () => {
      expect(await recorded()).toEqual(done[step].record);
      expect(await moved(before)).toEqual(done[step].moved);
      if (step === "refund") {
        expect(await db.prisma.dispute.findUniqueOrThrow({ where: { id: disputeId } })).toMatchObject({
          status: "resolved_refund",
          resolvedBy: env.adminId,
        });
      }
    };
    const expectUntouched = async () => {
      expect(await recorded()).toEqual(start);
      expect(await moved(before)).toEqual(none);
    };

    it("moves the money and records it", async () => {
      await run[step]();
      await expectDone();
    });

    it("records nothing when the payment is sent but fails on-chain, then succeeds on retry", async () => {
      sendDoomed();
      await expect(run[step]()).rejects.toThrow(/did not succeed on-chain/);
      await expectUntouched();
      await run[step]();
      await expectDone();
    });

    it("records nothing while unconfirmed, then finishes without paying twice", async () => {
      const client = server.settlementPublicClient;
      const wait = client.waitForTransactionReceipt;
      vi.spyOn(client, "waitForTransactionReceipt").mockImplementation((a) => wait({ ...a, timeout: 300 }));
      await env.anvil("evm_setAutomine", [false]);
      await expect(run[step]()).rejects.toThrow(/not confirmed yet/);
      await expect(run[step]()).rejects.toThrow(/not confirmed yet/); // retry while still pending
      await expectUntouched();
      await env.anvil("evm_mine");
      await run[step]();
      await expectDone();
    });

    it("finishes on retry when the save failed after the money moved", async () => {
      await env.withFailingSave(bidId, () => expect(run[step]()).rejects.toThrow());
      expect(await recorded()).toEqual(start);
      expect(await moved(before)).toEqual(done[step].moved);
      await run[step]();
      await expectDone();
    });

    it("pays and records once under concurrent calls", async () => {
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => run[step]()));
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      await expectDone();
    });
  });

  it.each(["fund", "refund"] as const)("%s still finishes after reconciliation healed the mirror first", async (step) => {
    await prepare(step);
    const before = await balances();
    await env.withFailingSave(bidId, () => expect(run[step]()).rejects.toThrow());
    await db.prisma.bid.update({
      where: { id: bidId },
      data: { escrowState: step === "fund" ? "funded" : "refunded" },
    });
    await run[step]();
    expect(await recorded()).toEqual(done[step].record);
    expect(await moved(before)).toEqual(done[step].moved);
  });

  it.each(["shopperId", "travelerId"] as const)("does not let the bid's own %s refund it", async (party) => {
    await prepare("refund");
    const before = await balances();
    const start = await recorded();
    await expect(refundAs(env[party])).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await recorded()).toEqual(start);
    expect(await moved(before)).toEqual(none);
    expect(await db.prisma.dispute.findUniqueOrThrow({ where: { id: disputeId } })).toMatchObject({
      status: "open",
      resolvedBy: null,
    });
  });

  it("closes the dispute on retry when only that last step failed", async () => {
    await prepare("refund");
    await server.refundEscrowForBid(bidId); // refund landed and was recorded, dispute still open
    await run.refund();
    expect(await recorded()).toEqual(done.refund.record);
    expect((await db.prisma.dispute.findUniqueOrThrow({ where: { id: disputeId } })).status).toBe("resolved_refund");
  });

  it("never records a release for an escrow that was refunded", async () => {
    await prepare("release");
    const { deadline, signature } = await server.signRefund(bidIdToEscrowId(bidId));
    const hash = await server.attestorClient.writeContract({
      address: env.escrow,
      abi: (await import("@manebra/settlement/abi")).HandoverEscrowAbi,
      functionName: "refund",
      args: [bidIdToEscrowId(bidId), deadline, signature],
    });
    await server.settlementPublicClient.waitForTransactionReceipt({ hash });
    const start = await recorded();
    await expect(run.release()).rejects.toThrow(/refunded on-chain/);
    expect(await recorded()).toEqual(start);
  });

  it("does not mark a bid funded when the shopper cannot pay", async () => {
    // Earlier refunds left USDC in this wallet, so make the token refuse to move it.
    const code = await server.settlementPublicClient.getCode({ address: env.usdc });
    const send = server.attestorClient.writeContract;
    vi.spyOn(server.attestorClient, "writeContract").mockImplementationOnce((async (req: any) => {
      await env.anvil("anvil_setCode", [env.usdc, "0x60006000fd"]); // always reverts
      return send({ ...req, gas: 300_000n });
    }) as any);
    try {
      await expect(run.fund()).rejects.toThrow(/did not succeed on-chain/);
    } finally {
      await env.anvil("anvil_setCode", [env.usdc, code]);
    }
    expect(await recorded()).toEqual({ status: "accepted", escrowState: "opened", ledger: [OPEN] });
  });

  describe("release with a dispute", () => {
    // Opened before delivery, so Bid.status moved on to `delivered` regardless.
    const openDispute = (status: "open" | "under_review" = "open") =>
      db.prisma.dispute.create({ data: { bidId, openedBy: env.shopperId, reason: "no_show", status } });
    let before: Awaited<ReturnType<typeof balances>>;
    let start: Awaited<ReturnType<typeof recorded>>;
    beforeEach(async () => {
      await prepare("release");
      before = await balances();
      start = await recorded();
    });

    it.each(["open", "under_review"] as const)("pays nothing and records nothing while it is %s", async (status) => {
      await openDispute(status);
      const send = vi.spyOn(server.attestorClient, "writeContract");
      expect(await run.release()).toBe("held");
      expect(send).not.toHaveBeenCalled();
      expect(await recorded()).toEqual(start);
      expect(await moved(before)).toEqual(none);
    });

    it("pays exactly once after it is resolved for the traveler", async () => {
      const { id } = await openDispute();
      expect(await run.release()).toBe("held");
      await db.prisma.dispute.update({ where: { id }, data: { status: "resolved_release" } });
      expect(await run.release()).toBe("released");
      expect(await run.release()).toBe("not_releasable");
      expect(await recorded()).toEqual(done.release.record);
      expect(await moved(before)).toEqual(done.release.moved);
    });

    it("still holds when only one of two disputes is resolved", async () => {
      const { id } = await openDispute();
      await openDispute();
      await db.prisma.dispute.update({ where: { id }, data: { status: "resolved_release" } });
      expect(await run.release()).toBe("held");
      expect(await moved(before)).toEqual(none);
    });

    it("can still be refunded by an admin", async () => {
      disputeId = (await openDispute()).id;
      expect(await run.release()).toBe("held");
      await run.refund();
      expect(await recorded()).toEqual(done.refund.record);
      expect(await moved(before)).toEqual(done.refund.moved);
      expect(await run.release()).toBe("not_releasable");
    });

    it("cannot be refunded from delivered without a dispute", async () => {
      await expect(server.refundEscrowForBid(bidId)).rejects.toThrow(/Illegal bid transition/);
      expect(await moved(before)).toEqual(none);
    });

    it("sees a dispute that was being opened when release started", async () => {
      let release!: Promise<unknown>;
      await db.prisma.$transaction(async (tx) => {
        await tx.dispute.create({ data: { bidId, openedBy: env.shopperId, reason: "no_show" } });
        release = run.release(); // the dispute is not committed yet
        await new Promise((r) => setTimeout(r, 500));
      });
      expect(await release).toBe("held");
      expect(await recorded()).toEqual(start);
      expect(await moved(before)).toEqual(none);
    });

    it("makes a dispute wait for a release that is already paying", async () => {
      const send = server.attestorClient.writeContract;
      const order: string[] = [];
      let dispute!: Promise<unknown>;
      vi.spyOn(server.attestorClient, "writeContract").mockImplementationOnce((async (req: any) => {
        dispute = openDispute().then(() => order.push("dispute"));
        await new Promise((r) => setTimeout(r, 500));
        order.push("pay");
        return send(req);
      }) as any);
      expect(await run.release()).toBe("released");
      await dispute;
      expect(order).toEqual(["pay", "dispute"]);
      expect(await recorded()).toEqual(done.release.record);
      expect(await moved(before)).toEqual(done.release.moved);
    });
  });

  it("finds a delivered bid that was never paid, unless a dispute holds it", async () => {
    const HOUR = 3600_000;
    await prepare("release");
    const deliveredAt = new Date();
    await db.prisma.bid.update({ where: { id: bidId }, data: { deliveredAt } });
    const overdue = async (hours: number) =>
      (await server.findOverdueReleases(deliveredAt.getTime() + hours * HOUR)).includes(bidId);
    expect(await overdue(47)).toBe(false);
    expect(await overdue(48.5)).toBe(false); // the scheduled run goes first
    expect(await overdue(50)).toBe(true);
    const { id } = await db.prisma.dispute.create({ data: { bidId, openedBy: env.shopperId, reason: "no_show" } });
    expect(await overdue(50)).toBe(false);
    await db.prisma.dispute.update({ where: { id }, data: { status: "resolved_release" } });
    expect(await overdue(50)).toBe(true);
    await run.release();
    expect(await overdue(50)).toBe(false);
  });

  describe("resolving a dispute for the traveler", () => {
    const HOUR = 3600_000;
    const dispute = async () =>
      (await db.prisma.dispute.create({ data: { bidId, openedBy: env.shopperId, reason: "no_show" } })).id;
    const disputeRow = (id: string) => db.prisma.dispute.findUniqueOrThrow({ where: { id } });
    const setBid = (data: object) => db.prisma.bid.update({ where: { id: bidId }, data });
    const deliveredAt = new Date(Date.now() - 72 * HOUR);
    let before: Awaited<ReturnType<typeof balances>>;
    let start: Awaited<ReturnType<typeof recorded>>;
    let id: string;
    beforeEach(async () => {
      await prepare("release");
      await setBid({ status: "disputed", deliveredAt });
      id = await dispute();
      before = await balances();
      start = await recorded();
      inngestSend.mockClear();
    });

    it("moves no money itself, then the release pays exactly once", async () => {
      expect(await run.release()).toBe("held");
      await resolveReleaseAs(env.adminId, id);
      expect(await disputeRow(id)).toMatchObject({
        status: "resolved_release", resolvedBy: env.adminId, resolutionNotes: "for the traveler",
        resolvedAt: expect.any(Date),
      });
      expect(await recorded()).toEqual({ ...start, status: "delivered" });
      expect((await db.prisma.bid.findUniqueOrThrow({ where: { id: bidId } })).deliveredAt).toEqual(deliveredAt);
      expect(await moved(before)).toEqual(none);

      // The original run and the re-sent one may overlap.
      const outcomes = await Promise.all([run.release(), run.release(), run.release()]);
      expect(outcomes.sort()).toEqual(["not_releasable", "not_releasable", "released"]);
      expect(await recorded()).toEqual(done.release.record);
      expect(await moved(before)).toEqual(done.release.moved);
    });

    it("never schedules the payout before the 48h window ends", async () => {
      const recent = new Date(Date.now() - 10 * HOUR);
      await setBid({ deliveredAt: recent });
      await resolveReleaseAs(env.adminId, id);
      expect(inngestSend.mock.calls).toEqual([
        [{ name: "settlement/escrow.release.scheduled", data: { bidId, notBefore: recent.getTime() + 48 * HOUR } }],
      ]);
    });

    it("pays nothing until every dispute is resolved", async () => {
      const other = await dispute();
      await resolveReleaseAs(env.adminId, id);
      expect(await run.release()).toBe("held");
      expect(await moved(before)).toEqual(none);
      await resolveReleaseAs(env.adminId, other);
      expect(await run.release()).toBe("released");
      expect(await recorded()).toEqual(done.release.record);
      expect(await moved(before)).toEqual(done.release.moved);
    });

    it.each(["shopperId", "travelerId"] as const)("does not let the bid's own %s do it", async (party) => {
      await expect(resolveReleaseAs(env[party], id)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await disputeRow(id)).toMatchObject({ status: "open", resolvedBy: null });
      expect(await recorded()).toEqual(start);
      expect(await run.release()).toBe("held");
    });

    it("does not pay a bid that is still on its way", async () => {
      await setBid({ status: "in_transit", deliveredAt: null });
      await resolveReleaseAs(env.adminId, id);
      expect(await recorded()).toEqual({ ...start, status: "in_transit" });
      expect(inngestSend).not.toHaveBeenCalled();
      expect(await run.release()).toBe("not_releasable");
      expect(await moved(before)).toEqual(none);
    });

    it("changes nothing when a disputed bid was never delivered", async () => {
      await setBid({ deliveredAt: null });
      await expect(resolveReleaseAs(env.adminId, id)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await disputeRow(id)).status).toBe("open");
      expect(await recorded()).toEqual(start);
    });

    it("accepts one of several simultaneous attempts", async () => {
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => resolveReleaseAs(env.adminId, id)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(inngestSend).toHaveBeenCalledTimes(1);
    });

    it("loses cleanly to a refund that is already under way", async () => {
      disputeId = id;
      const send = server.attestorClient.writeContract;
      let release!: Promise<unknown>;
      vi.spyOn(server.attestorClient, "writeContract").mockImplementationOnce((async (req: any) => {
        release = resolveReleaseAs(env.adminId, id).then(() => "resolved", (e) => e.code);
        await new Promise((r) => setTimeout(r, 500));
        return send(req);
      }) as any);
      await run.refund();
      expect(await release).toBe("CONFLICT");
      expect((await disputeRow(id)).status).toBe("resolved_refund");
      expect(await recorded()).toEqual(done.refund.record);
      expect(await moved(before)).toEqual(done.refund.moved);
    });

    it("beats a refund that checked the dispute first but had not locked the bid", async () => {
      await setBid({ status: "in_transit", deliveredAt: null }); // refundable without a dispute
      const { disputesRouter } = await import("./disputes.js");
      const dispute = {
        update: db.prisma.dispute.update,
        findUnique: async (args: any) => {
          const seen = await db.prisma.dispute.findUnique(args);
          await resolveReleaseAs(env.adminId, id); // commits between the refund's check and its lock
          return seen;
        },
      };
      const prisma = new Proxy(db.prisma, { get: (t: any, key) => (key === "dispute" ? dispute : t[key]) });
      const refund = disputesRouter.createCaller({ prisma, userId: env.adminId }).resolveRefund({ bidId, disputeId: id, notes: "" });
      await expect(refund).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await disputeRow(id)).status).toBe("resolved_release");
      expect(await recorded()).toEqual({ ...start, status: "in_transit" });
      expect(await moved(before)).toEqual(none);
    });

    it("refuses after a refund that landed but was not recorded, which can then finish", async () => {
      disputeId = id;
      await env.withFailingSave(bidId, () => expect(run.refund()).rejects.toThrow());
      await expect(resolveReleaseAs(env.adminId, id)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await disputeRow(id)).status).toBe("open");
      await run.refund();
      expect(await recorded()).toEqual(done.refund.record);
      expect(await moved(before)).toEqual(done.refund.moved);
    });

    it("refuses while a refund is sent but unconfirmed", async () => {
      disputeId = id;
      const client = server.settlementPublicClient;
      const wait = client.waitForTransactionReceipt;
      vi.spyOn(client, "waitForTransactionReceipt").mockImplementation((a) => wait({ ...a, timeout: 300 }));
      await env.anvil("evm_setAutomine", [false]);
      await expect(run.refund()).rejects.toThrow(/not confirmed yet/);
      await expect(resolveReleaseAs(env.adminId, id)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await recorded()).toEqual(start);
      await env.anvil("evm_mine");
    });

    it("beats a refund that starts after it", async () => {
      await resolveReleaseAs(env.adminId, id);
      await expect(server.refundEscrowForBid(bidId)).rejects.toThrow(/Illegal bid transition/);
      expect(await run.release()).toBe("released");
      expect(await moved(before)).toEqual(done.release.moved);
    });
  });
});
