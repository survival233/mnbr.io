/** Chat orders against the real contracts and database. See integration-harness.ts for how to run. */
import { randomUUID } from "node:crypto";
import { parseUnits } from "viem";
import { beforeAll, describe, expect, it } from "vitest";
import { integrationEnabled, setupIntegration, usdcAbi } from "../server/routers/integration-harness.js";
import type { ChatOrderInput } from "./orders.js";

describe.skipIf(!integrationEnabled)("chat orders", () => {
  let env: Awaited<ReturnType<typeof setupIntegration>>;
  let orders: typeof import("./orders.js");
  beforeAll(async () => {
    env = await setupIntegration();
    orders = await import("./orders.js");
  }, 60_000);

  const order = (over: Partial<ChatOrderInput> = {}): ChatOrderInput => ({
    offerId: `req-${randomUUID()}`, shopperKey: `usr_${randomUUID()}`, travelerKey: `usr_${randomUUID()}`, travelerName: "Ama",
    itemName: "Book", category: "books_media", shoppingCity: "New York", deliveryCity: "Accra",
    departureDate: new Date("2031-01-10"), deliverBy: new Date("2031-01-15"),
    itemCostCents: 1050, travelerFeeCents: 500, totalCents: 1783, ...over,
  });
  const deposit = async (key: string, usd: string) => {
    const { address } = await orders.chatWallet(key);
    const hash = await env.server.attestorClient.writeContract({
      address: env.usdc, abi: usdcAbi, functionName: "mint", args: [address as `0x${string}`, parseUnits(usd, 6)],
    } as any);
    await env.server.settlementPublicClient.waitForTransactionReceipt({ hash });
  };
  const bid = (id: string) => env.db.prisma.bid.findUniqueOrThrow({ where: { id }, include: { itemRequest: true, ledgerEntries: true } });

  it("opens once, takes the quoted total, and never pays twice", async () => {
    const o = order();
    const first = await orders.openChatOrder(o);
    expect(await orders.openChatOrder(o)).toEqual(first);
    await expect(orders.payChatOrder(first.bidId, o.shopperKey)).rejects.toThrow(); // empty wallet
    await deposit(o.shopperKey, "20");
    expect(await Promise.all([1, 2].map(() => orders.payChatOrder(first.bidId, o.shopperKey)))).toEqual(["paid", "paid"]);
    expect(await orders.payChatOrder(first.bidId, o.shopperKey)).toBe("paid");
    expect((await orders.chatWallet(o.shopperKey)).balanceCents).toBe(2000 - 1783);
    expect(await bid(first.bidId)).toMatchObject({ status: "funded", escrowState: "funded", escrowId: first.escrowId, totalCents: 1783 });
    expect((await bid(first.bidId)).ledgerEntries.filter((e) => e.type === "escrow_fund")).toHaveLength(1);
    expect(await orders.cancelChatOrder(first.bidId, o.shopperKey)).toBe("paid");
    expect((await bid(first.bidId)).status).toBe("funded");
  }, 60_000);

  it("records a payment that landed but was not saved, instead of cancelling it", async () => {
    const o = order();
    const { bidId } = await orders.openChatOrder(o);
    await deposit(o.shopperKey, "20");
    await env.withFailingSave(bidId, async () => {
      await expect(orders.payChatOrder(bidId, o.shopperKey)).rejects.toThrow();
    });
    expect((await bid(bidId)).status).toBe("accepted");
    expect(await orders.cancelChatOrder(bidId, o.shopperKey)).toBe("paid");
    expect((await bid(bidId)).status).toBe("funded");
  }, 60_000);

  it("cannot be paid once cancelled, or by someone else", async () => {
    const o = order();
    const { bidId } = await orders.openChatOrder(o);
    await deposit(o.shopperKey, "20");
    const stranger = order().shopperKey;
    await deposit(stranger, "20");
    await expect(orders.payChatOrder(bidId, stranger)).rejects.toThrow();
    expect(await orders.cancelChatOrder(bidId, o.shopperKey)).toBe("cancelled");
    await expect(orders.payChatOrder(bidId, o.shopperKey)).rejects.toThrow();
    expect((await orders.chatWallet(o.shopperKey)).balanceCents).toBe(2000);
    expect(await bid(bidId)).toMatchObject({ status: "expired", itemRequest: { status: "canceled" } });
  }, 60_000);

  it("refuses a price that differs from the quote, a self-carry, and items above the new-traveler cap", async () => {
    await expect(orders.openChatOrder(order({ totalCents: 1550 }))).rejects.toThrow(/quoted 1550/);
    await expect(orders.openChatOrder(order({ travelerKey: "+1 (555) 010-0000", shopperKey: "15550100000" }))).rejects.toThrow(/carry your own/);
    await expect(orders.openChatOrder(order({ itemCostCents: 60_000 }))).rejects.toBeInstanceOf(orders.ChatOrderRefused);
  }, 60_000);

  it("does not lift a suspension", async () => {
    const o = order();
    await orders.openChatOrder(o);
    const id = orders.chatUserId(o.shopperKey);
    await env.db.prisma.user.update({ where: { id }, data: { accountStatus: "frozen" } });
    await expect(orders.openChatOrder({ ...o, offerId: `req-${randomUUID()}` })).rejects.toBeInstanceOf(orders.ChatOrderRefused);
  }, 60_000);
});
