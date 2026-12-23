/** Who may refund a dispute. The money movement itself is covered in settlement.integration.test.ts. */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refundEscrowForBid = vi.hoisted(() => vi.fn());
vi.mock("@manebra/settlement/server", () => ({ refundEscrowForBid }));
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
    expect(refundEscrowForBid.mock.calls).toEqual([[bidId]]);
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
