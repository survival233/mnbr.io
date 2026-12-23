/** Who may resolve a dispute, and what a release resolution changes. The money movement itself is covered in settlement.integration.test.ts. */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refundEscrowForBid, scheduleEscrowRelease, isRefundedOnChain } = vi.hoisted(() => ({
  refundEscrowForBid: vi.fn(),
  scheduleEscrowRelease: vi.fn(),
  isRefundedOnChain: vi.fn(),
}));
vi.mock("@manebra/settlement/server", () => ({
  refundEscrowForBid,
  scheduleEscrowRelease,
  isRefundedOnChain,
  DISPUTE_WINDOW_MS: 48 * 3600_000,
  DisputeAlreadyResolvedError: class extends Error {},
  EscrowNotResumableError: class extends Error {},
  EscrowStateError: class extends Error {},
  EscrowUnconfirmedError: class extends Error {},
}));
vi.mock("@manebra/db", () => ({ prisma: {} }));

import { disputesRouter } from "./disputes.js";

const bidId = randomUUID();
const disputeId = randomUUID();
const [admin, shopper, traveler, stranger] = Array.from({ length: 4 }, () => randomUUID()) as [
  string, string, string, string,
];

describe("disputes.resolveRefund authorization", () => {
  let account: { accountStatus: string; isVerified: boolean };
  let update: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv("ADMIN_USER_IDS", admin);
    account = { accountStatus: "active", isVerified: true };
    update = vi.fn();
    refundEscrowForBid.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  const refundAs = (userId: string | null) => {
    const prisma = {
      user: { findUnique: async ({ where }: any) => ({ id: where.id, ...account }) },
      dispute: { findUnique: async () => ({ id: disputeId, bidId, openedBy: shopper, status: "open" }), update },
    };
    return disputesRouter
      .createCaller({ prisma: prisma as any, userId })
      .resolveRefund({ bidId, disputeId, notes: "ok" });
  };
  const expectDenied = async (userId: string | null, code = "FORBIDDEN") => {
    await expect(refundAs(userId)).rejects.toMatchObject({ code });
    expect(refundEscrowForBid).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  };

  it("lets an admin refund and records who did it", async () => {
    await expect(refundAs(admin)).resolves.toEqual({ resolved: "refund" });
    expect(refundEscrowForBid.mock.calls).toEqual([[bidId, disputeId]]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: disputeId },
      data: expect.objectContaining({ status: "resolved_refund", resolvedBy: admin }),
    });
  });

  it.each([["shopper", shopper], ["traveler", traveler], ["unrelated user", stranger]])(
    "denies the %s",
    (_name, id) => expectDenied(id),
  );

  it("denies a caller who is not signed in", () => expectDenied(null, "UNAUTHORIZED"));

  it.each([undefined, "", " , ,", "*", "true"])("denies everyone when the allowlist is %j", async (value) => {
    vi.stubEnv("ADMIN_USER_IDS", value);
    await expectDenied(admin);
  });

  it("does not match part of an id", async () => {
    vi.stubEnv("ADMIN_USER_IDS", `${admin}0,x${admin}`);
    await expectDenied(admin);
  });

  it("accepts several ids, ignoring spaces and case", async () => {
    vi.stubEnv("ADMIN_USER_IDS", `${stranger}, ${admin.toUpperCase()} `);
    await expect(refundAs(admin)).resolves.toEqual({ resolved: "refund" });
  });

  it.each([{ accountStatus: "suspended" }, { isVerified: false }])("denies an allowlisted user with %j", async (over) => {
    Object.assign(account, over);
    await expectDenied(admin);
  });
});

describe("disputes.resolveRelease", () => {
  const HOUR = 3600_000;
  const now = new Date("2027-01-10T12:00:00Z");
  const hoursAgo = (n: number) => new Date(now.getTime() - n * HOUR);
  let account: { accountStatus: string; isVerified: boolean };
  let bid: Record<string, unknown>;
  let dispute: Record<string, unknown>;
  let bidUpdate: ReturnType<typeof vi.fn>;
  let disputeUpdate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers({ now });
    vi.stubEnv("ADMIN_USER_IDS", admin);
    account = { accountStatus: "active", isVerified: true };
    bid = { id: bidId, status: "disputed", escrowState: "funded", deliveredAt: hoursAgo(72) };
    dispute = { id: disputeId, bidId, status: "open" };
    bidUpdate = vi.fn();
    disputeUpdate = vi.fn();
    scheduleEscrowRelease.mockReset().mockResolvedValue(undefined);
    isRefundedOnChain.mockReset().mockResolvedValue(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const releaseAs = (userId: string | null) => {
    const tx = {
      $queryRaw: vi.fn(),
      dispute: { findUnique: async () => ({ ...dispute, bid }), update: disputeUpdate },
      bid: { update: bidUpdate },
    };
    const prisma = {
      user: { findUnique: async ({ where }: any) => ({ id: where.id, ...account }) },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    };
    return disputesRouter
      .createCaller({ prisma: prisma as any, userId })
      .resolveRelease({ bidId, disputeId, notes: "item was fine" });
  };
  const expectRefused = async (userId: string | null, code: string) => {
    await expect(releaseAs(userId)).rejects.toMatchObject({ code });
    for (const effect of [bidUpdate, disputeUpdate, scheduleEscrowRelease]) expect(effect).not.toHaveBeenCalled();
  };

  it("records the decision and returns a disputed bid to delivered", async () => {
    await expect(releaseAs(admin)).resolves.toEqual({ resolved: "release" });
    expect(disputeUpdate.mock.calls).toEqual([
      [{
        where: { id: disputeId },
        data: { status: "resolved_release", resolutionNotes: "item was fine", resolvedBy: admin, resolvedAt: now },
      }],
    ]);
    // Exactly this: touching deliveredAt would move the dispute window.
    expect(bidUpdate.mock.calls).toEqual([[{ where: { id: bidId }, data: { status: "delivered" } }]]);
  });

  it.each([["shopper", shopper], ["traveler", traveler], ["unrelated user", stranger]])(
    "denies the %s",
    (_name, id) => expectRefused(id, "FORBIDDEN"),
  );
  it("denies a caller who is not signed in", () => expectRefused(null, "UNAUTHORIZED"));
  it("denies everyone when the allowlist is empty", async () => {
    vi.stubEnv("ADMIN_USER_IDS", "");
    await expectRefused(admin, "FORBIDDEN");
  });
  it.each([{ accountStatus: "suspended" }, { isVerified: false }])("denies an allowlisted user with %j", async (over) => {
    Object.assign(account, over);
    await expectRefused(admin, "FORBIDDEN");
  });

  it.each(["under_review", "resolved_refund", "resolved_release", "closed"])("refuses a dispute that is %s", async (status) => {
    dispute.status = status;
    await expectRefused(admin, "CONFLICT");
  });
  it("refuses a dispute of another bid", async () => {
    dispute.bidId = randomUUID();
    await expectRefused(admin, "CONFLICT");
  });
  it("refuses to call a bid delivered that never was", async () => {
    bid.deliveredAt = null;
    await expectRefused(admin, "CONFLICT");
  });
  it.each([{ status: "refunded" }, { escrowState: "refunded" }])("refuses once the money went back: %j", async (over) => {
    Object.assign(bid, over);
    await expectRefused(admin, "CONFLICT");
  });

  it("refuses when only the chain shows the refund", async () => {
    isRefundedOnChain.mockResolvedValue(true);
    await expectRefused(admin, "CONFLICT");
  });

  it("leaves a bid that is still on its way where it is, and schedules nothing", async () => {
    Object.assign(bid, { status: "in_transit", deliveredAt: null });
    await releaseAs(admin);
    expect(disputeUpdate).toHaveBeenCalledTimes(1);
    expect(bidUpdate).not.toHaveBeenCalled();
    expect(scheduleEscrowRelease).not.toHaveBeenCalled();
  });

  it("schedules the payout now once the 48h window is over", async () => {
    await releaseAs(admin);
    expect(scheduleEscrowRelease.mock.calls).toEqual([[bidId, now.getTime()]]);
  });
  it("waits for the rest of the 48h window", async () => {
    bid.deliveredAt = hoursAgo(10);
    await releaseAs(admin);
    expect(scheduleEscrowRelease.mock.calls).toEqual([[bidId, now.getTime() + 38 * HOUR]]);
  });
  it("schedules nothing when the payout already happened", async () => {
    Object.assign(bid, { status: "delivered", escrowState: "released" });
    await releaseAs(admin);
    expect(scheduleEscrowRelease).not.toHaveBeenCalled();
  });
  it("still succeeds when scheduling fails, since the original run also pays", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    scheduleEscrowRelease.mockRejectedValue(new Error("inngest down"));
    await expect(releaseAs(admin)).resolves.toEqual({ resolved: "release" });
    expect(log).toHaveBeenCalledTimes(1);
  });
});
