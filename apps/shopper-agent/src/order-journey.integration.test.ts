/**
 * One order from "yes" to payout, through both agents' real chat handlers, a real database
 * and the real contracts. Only the message transport is replaced. To run it, see
 * apps/api/src/server/routers/integration-harness.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUnits } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { integrationEnabled, setupIntegration, usdcAbi } from "../../api/src/server/routers/integration-harness.js";

const { out, relay, buy } = vi.hoisted(() => {
  const out: Array<{ to: string; text: string }> = [];
  const sendText = async (m: { conversationId: string; text: string }) => void out.push({ to: m.conversationId, text: m.text });
  return { out, relay: { sendText, startTyping: () => {}, stopTyping: () => {}, markRead: () => {} }, buy: vi.fn() };
});
vi.mock("./relay-client.mts", () => relay);
vi.mock("../../traveler-agent/src/relay-client.mts", () => relay);
vi.mock("@repo/agentcard", async (original) => ({
  ...(await original<typeof import("@repo/agentcard")>()), agentcardConfigured: () => true, buyWithUserCard: buy,
}));

const HOUR = 3600_000;
const dir = mkdtempSync(join(tmpdir(), "journey-"));

describe.skipIf(!integrationEnabled)("an order paid in USDC", () => {
  let env: Awaited<ReturnType<typeof setupIntegration>>;
  let shop: typeof import("./shopper-flow.mts");
  let shopSessions: typeof import("./session.mts");
  let trav: typeof import("../../traveler-agent/src/traveler-flow.mts");
  let deliveries: typeof import("../../traveler-agent/src/deliveries.mts");
  let paid: typeof import("./paid-orders.mts");
  let usdc: typeof import("./usdc-pay.mts");
  let api: typeof import("../../api/src/chat/orders.js");

  beforeAll(async () => {
    // The agents pause before each reply to seem human.
    const wait = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (fn: () => void, ms = 0, ...a: unknown[]) => wait(fn, ms <= 2000 ? ms / 50 : ms, ...(a as [])));
    env = await setupIntegration();
    Object.assign(process.env, {
      SETTLEMENT_ENABLED: "1", DEMO_LOCAL_CHAIN: "0", HANDOVER_CODE_SECRET: "test-code-secret",
      SHOPPER_SESSIONS_PATH: join(dir, "s.json"), TRAVELER_SESSIONS_PATH: join(dir, "t.json"),
    });
    shop = await import("./shopper-flow.mts");
    shopSessions = await import("./session.mts");
    trav = await import("../../traveler-agent/src/traveler-flow.mts");
    deliveries = await import("../../traveler-agent/src/deliveries.mts");
    paid = await import("./paid-orders.mts");
    usdc = await import("./usdc-pay.mts");
    api = await import("../../api/src/chat/orders.js");
  }, 60_000);
  afterAll(() => vi.unstubAllGlobals());
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let n = 0;
  /** A shopper and traveler who have agreed, with the shopper able to pay. */
  async function start() {
    const id = `${Date.now()}${++n}`;
    const S = { phone: `usr_s${id}`, chatId: `cs${id}` };
    const T = { phone: `usr_t${id}`, chatId: `ct${id}` };
    const { db } = env;
    await db.upsertLiveTrip({
      travelerId: T.phone, travelerName: "Ama", originCity: "New York", destinationCity: "Accra", departureDate: new Date(Date.now() + 120 * HOUR), optedIn: true,
    });
    const s = shopSessions.getOrCreateSession(S.phone, S.chatId, { channel: "relay" });
    const offerId = `req-${id}`;
    Object.assign(s, {
      step: "await_traveler_decision", bidId: offerId, chosenTravelerId: T.phone, ranked: [], deliveryCity: "Accra", shoppingCity: "New York",
      deadline: new Date(Date.now() + 200 * HOUR), maxFeeCents: 500, category: "books_media",
      selected: { listingId: "t:1", productTitle: "Book", storeName: "Test", priceCents: 1000, taxCents: 0, includesTax: true },
    });
    await db.writeOffer({
      id: offerId, travelerId: T.phone, travelerName: "Ama", item: "Book", itemCostCents: 1000, travelerFeeCents: 500, totalCents: 1783,
      needBy: null, destinationCity: "Accra", bidId: offerId, escrowId: "", handoverCode: "", status: "offered",
      shopperKey: S.phone, shopperChatId: S.chatId, notifiedShopper: false, notifiedTraveler: true, notifiedTravelerFunded: false,
    });
    const { address } = await api.chatWallet(S.phone);
    const hash = await env.server.attestorClient.writeContract({
      address: env.usdc, abi: usdcAbi, functionName: "mint", args: [address as `0x${string}`, parseUnits("20", 6)],
    } as any);
    await env.server.settlementPublicClient.waitForTransactionReceipt({ hash });

    const since = async (who: { chatId: string }, fn: () => Promise<unknown>) => {
      const from = out.length;
      await fn();
      return out.slice(from).filter((m) => m.to === who.chatId).map((m) => m.text).join("\n");
    };
    const shopper = (text: string) => since(S, () => shop.handleInbound({ ...S, text, channel: "relay" }));
    const traveler = (text: string) => since(T, () => trav.handleInbound({ ...T, text, channel: "relay" }));
    const news = async () => {
      const from = out.length;
      const say = (chat?: string) => async (s: { chatId: string | null }, ...b: string[]) => void b.forEach((text) => out.push({ to: chat ?? s.chatId!, text }));
      await Promise.all([paid.syncPaidOrders(say()), paid.syncPaidOrders(say()), deliveries.syncDeliveries(say())]);
      const to = (c: string) => out.slice(from).filter((m) => m.to === c).map((m) => m.text).join("\n");
      return { shopper: to(S.chatId), traveler: to(T.chatId) };
    };
    const bid = async () => db.prisma.bid.findUniqueOrThrow({ where: { id: (await db.getOffer(offerId))!.bidId }, include: { disputes: true } });
    return { S, T, s, offerId, shopper, traveler, news, bid, balance: async () => (await api.chatWallet(S.phone)).balanceCents };
  }
  async function payFor(o: Awaited<ReturnType<typeof start>>) {
    await o.traveler("yes");
    await shop.syncWaitingShoppers();
    expect(await o.shopper("yes")).toMatch(/locked in escrow/);
    expect((await o.news()).traveler).toMatch(/don’t spend real money/);
  }
  const codeIn = (t: string) => t.match(/code is (\d{6})/)![1]!;

  it("goes from payment to payout, and never buys with a real card", async () => {
    const o = await start();
    await payFor(o);
    expect(await o.traveler("arrived")).toMatch(/BOUGHT/); // not bought yet
    expect(await o.shopper("code")).toMatch(/once the traveler arrives/);
    expect(await o.traveler("I bought it")).toMatch(/ARRIVED/);
    expect((await o.news()).shopper).toMatch(/Ama bought Book/);

    expect(await o.traveler("landed")).toMatch(/6-digit code/);
    const first = codeIn((await o.news()).shopper);
    const code = codeIn(await o.shopper("code")); // replaces the first
    if (first !== code) expect(await o.traveler(first)).toMatch(/4 tries left/);
    expect(await o.traveler(`it's ${code}`)).toMatch(/\$15\.50.*48 hours/);
    expect((await o.bid()).status).toBe("delivered");
    expect((await o.news()).shopper).toMatch(/text PROBLEM within 48 hours/);
    expect(await o.news()).toEqual({ shopper: "", traveler: "" }); // once each
    expect((await env.server.findOverdueReleases(Date.now() + 47 * HOUR))).not.toContain((await o.bid()).id);
    expect((await env.server.findOverdueReleases(Date.now() + 50 * HOUR))).toContain((await o.bid()).id);

    expect(await env.server.onReleaseScheduled((await o.bid()).id)).toBe("released");
    const last = await o.news();
    expect(last.shopper).toMatch(/has been paid/);
    expect(last.traveler).toMatch(/paid \$15\.50/);
    expect((await env.db.getOffer(o.offerId))?.status).toBe("released");
    expect(buy).not.toHaveBeenCalled();
  }, 60_000);

  it("holds the money when the shopper reports a problem, then refunds it", async () => {
    const o = await start();
    await payFor(o);
    await o.traveler("bought");
    await o.traveler("arrived");
    await o.traveler(codeIn((await o.news()).shopper));
    expect(await o.shopper("problem")).toMatch(/1\. It’s damaged/);
    expect(await o.shopper("1")).toMatch(/stays locked/);
    expect((await o.news()).traveler).toMatch(/on hold/);
    const bid = await o.bid();
    expect(bid).toMatchObject({ status: "disputed", disputes: [{ reason: "item_damaged", status: "open" }] });
    expect(await env.server.onReleaseScheduled(bid.id)).toBe("held");

    const { sendDisputeAlerts } = await import("../../api/src/alerts/dispute-alerts.js");
    Object.assign(process.env, { RESEND_API_KEY: "k", ALERT_EMAIL_FROM: "a@example.test", ALERT_EMAIL_TO: "b@example.test" });
    const mail: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) =>
      String(url).includes("resend.com") ? (mail.push(init.body), new Response("{}")) : real(url, init)) as typeof fetch;
    try {
      await sendDisputeAlerts();
      await sendDisputeAlerts();
    } finally {
      globalThis.fetch = real;
    }
    expect(mail).toHaveLength(1);
    expect(mail[0]).toContain("Reported by the shopper: It’s damaged");
    expect(mail[0]).toContain(`refund ${bid.disputes[0]!.id}`);

    const before = await o.balance();
    const { appRouter } = await import("../../api/src/server/routers/_app.js");
    await appRouter.createCaller({ prisma: env.db.prisma, userId: env.adminId }).disputes.resolveRefund({ bidId: bid.id, disputeId: bid.disputes[0]!.id, notes: "" });
    expect((await o.balance()) - before).toBe(1783);
    expect((await o.news()).shopper).toMatch(/Refunded: \$17\.83/);
  }, 60_000);

  it("lets a traveler who cannot deliver report it, and carries on if the order stands", async () => {
    const o = await start();
    await payFor(o);
    await o.traveler("problem");
    await o.traveler("1");
    expect((await o.news()).shopper).toMatch(/problem was reported/);
    const bid = await o.bid();
    const { appRouter } = await import("../../api/src/server/routers/_app.js");
    await appRouter.createCaller({ prisma: env.db.prisma, userId: env.adminId }).disputes.resolveRelease({ bidId: bid.id, disputeId: bid.disputes[0]!.id, notes: "" });
    expect((await o.news()).shopper).toMatch(/the order stands/);
    expect(await o.traveler("bought")).toMatch(/ARRIVED/);
  }, 60_000);

  it("refuses a problem reported more than 48h after delivery", async () => {
    const o = await start();
    await payFor(o);
    const { id } = await o.bid();
    await env.db.prisma.bid.update({ where: { id }, data: { status: "delivered", deliveredAt: new Date(Date.now() - 49 * HOUR) } });
    await o.shopper("problem");
    expect(await o.shopper("2")).toMatch(/more than 48 hours/);
    expect((await o.bid()).disputes).toHaveLength(0);
  }, 60_000);

  it("locks out wrong codes until the shopper asks for a new one", async () => {
    const o = await start();
    await payFor(o);
    await o.traveler("bought");
    await o.traveler("arrived");
    const wrong = codeIn((await o.news()).shopper) === "000000" ? "000001" : "000000";
    const replies = [];
    for (let i = 0; i < 6; i++) replies.push(await o.traveler(wrong));
    expect(replies[3]).toMatch(/1 try left/);
    expect(replies[5]).toMatch(/Too many wrong codes/);
    expect((await o.bid()).status).toBe("arrived");
    expect(await o.traveler(codeIn(await o.shopper("code")))).toMatch(/right code/);
  }, 60_000);

  it("survives losing every chat session, before and after payment", async () => {
    const o = await start();
    await o.traveler("yes");
    await shop.syncWaitingShoppers();
    expect(o.s.usdcOrder?.asked).toBe(true);
    const forget = () => Object.assign(o.s, { usdcOrder: undefined, bidId: undefined, step: "idle", chatId: "gone" });
    forget();
    await usdc.restoreUsdcOrders();
    expect(await o.shopper("yes")).toMatch(/locked in escrow/);
    for (const s of shopSessions.allSessions()) if (s.phone === o.S.phone) s.chatId = "gone";
    await o.traveler("bought");
    expect((await o.news()).shopper).toMatch(/Ama bought Book/);
  }, 60_000);
});
