/** The conversation around paying in USDC. The payment itself is tested in apps/api/src/chat. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));
vi.mock("./relay-client.mts", () => ({ sendText: vi.fn(async () => ({})), startTyping: vi.fn(), stopTyping: vi.fn(), markRead: vi.fn() }));
const api = vi.hoisted(() => ({
  ChatOrderRefused: class extends Error {},
  openChatOrder: vi.fn(),
  chatWallet: vi.fn(),
  payChatOrder: vi.fn(),
  cancelChatOrder: vi.fn(),
}));
vi.mock("../../api/src/chat/orders.js", () => api);

import { acceptOfferIfOpen, getOffer, upsertLiveTrip, writeOffer } from "@manebra/db";
import { handleInbound, syncWaitingShoppers } from "./shopper-flow.mts";
import { allSessions, getOrCreateSession, persistSessionsNow, resetSession, type Session } from "./session.mts";
import { sendText } from "./relay-client.mts";

const dir = mkdtempSync(join(tmpdir(), "usdc-pay-"));
beforeAll(() => {
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ version: 1, sessions: {} }));
  vi.stubEnv("SHOPPER_SESSIONS_PATH", join(dir, "sessions.json"));
  vi.stubEnv("DEMO_MARKETPLACE_PATH", join(dir, "market.json"));
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("DEMO_LOCAL_CHAIN", "0");
  vi.stubEnv("SETTLEMENT_ENABLED", "1");
});
afterAll(() => {
  persistSessionsNow();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  for (const s of allSessions()) Object.assign(s, { step: "idle", usdcOrder: undefined, bidId: undefined });
  api.openChatOrder.mockResolvedValue({ bidId: "bid-1", escrowId: "0xe5c" });
  api.chatWallet.mockResolvedValue({ address: "0xWALLET", balanceCents: 1_000_000 });
  api.payChatOrder.mockResolvedValue("paid");
  api.cancelChatOrder.mockResolvedValue("cancelled");
});

// Item $10 + tax 0 + duty $0.50 + traveler $5, plus 15% service fee = $17.83.
const TOTAL = 1783;
let n = 0;
async function agreed(): Promise<Session> {
  const id = `usr_usdc_${++n}`;
  const s = getOrCreateSession(id, `chat_${id}`, { channel: "relay" });
  const travelerId = `usr_trav_${n}`;
  Object.assign(s, {
    step: "await_traveler_decision", bidId: `req-${id}`, chosenTravelerId: travelerId, ranked: [],
    deliveryCity: "Accra", shoppingCity: "New York", deadline: new Date("2031-01-15"), maxFeeCents: 500, category: "books_media",
    selected: { listingId: "t:1", productTitle: "Book", storeName: "Test", priceCents: 1000, taxCents: 0, includesTax: true },
  });
  await upsertLiveTrip({
    travelerId, travelerName: "Ama", originCity: "New York", destinationCity: "Accra", departureDate: new Date("2031-01-10"), optedIn: true,
  } as Parameters<typeof upsertLiveTrip>[0]);
  await writeOffer({
    id: s.bidId!, travelerId, travelerName: "Ama", item: "Book", itemCostCents: 1000, travelerFeeCents: 500, totalCents: TOTAL,
    needBy: null, destinationCity: "Accra", bidId: s.bidId!, escrowId: "", handoverCode: "", status: "offered",
    notifiedShopper: false, notifiedTraveler: true, notifiedTravelerFunded: false,
  });
  await acceptOfferIfOpen(s.bidId!);
  return s;
}
const sent = () => vi.mocked(sendText).mock.calls.map((c) => JSON.stringify(c)).join("\n");
const text = (s: Session, t: string) => handleInbound({ phone: s.phone, chatId: s.chatId, text: t, channel: "relay" });
/** Skip the wait between background checks. */
const tick = async (s: Session) => {
  if (s.usdcOrder) s.usdcOrder.nextCheckAt = 0;
  await syncWaitingShoppers();
};

it("asks for payment once a traveler agrees, and pays only on YES", async () => {
  const s = await agreed();
  await Promise.all([syncWaitingShoppers(), syncWaitingShoppers()]); // ticks overlap
  expect(api.openChatOrder).toHaveBeenCalledTimes(1);
  expect(api.openChatOrder.mock.calls[0]![0]).toMatchObject({ itemCostCents: 1050, travelerFeeCents: 500, totalCents: TOTAL });
  expect(sent()).toMatch(/\$17\.83.*Reply YES/s);
  const offerId = s.bidId!;
  await text(s, "yes but how does it work?");
  expect(api.payChatOrder).not.toHaveBeenCalled();
  expect((await getOffer(s.bidId!))?.status).toBe("accepted");

  await text(s, "Yes");
  expect(api.payChatOrder).toHaveBeenCalledTimes(1);
  expect(await getOffer(offerId)).toMatchObject({ status: "funded", escrowId: "0xe5c", bidId: "bid-1", notifiedTravelerFunded: false });
  // Paid orders are tracked in the database, which leaves the chat free for another.
  expect(s.usdcOrder).toBeUndefined();
  await syncWaitingShoppers();
  expect(api.cancelChatOrder).not.toHaveBeenCalled();
  expect(api.payChatOrder).toHaveBeenCalledTimes(1);
}, 30_000);

it("does not take a yes sent before the price was shown as consent", async () => {
  const s = await agreed();
  await text(s, "yes");
  await vi.waitFor(() => expect(s.usdcOrder?.asked).toBe(true), 10_000);
  expect(api.payChatOrder).not.toHaveBeenCalled();
}, 30_000);

it("gives the wallet address when short, and says when the USDC arrives", async () => {
  api.chatWallet.mockResolvedValue({ address: "0xWALLET", balanceCents: 783 });
  const s = await agreed();
  await syncWaitingShoppers();
  expect(sent()).toMatch(/\$10\.00 more/);
  expect(sent()).toContain("0xWALLET");
  await text(s, "yes");
  expect(api.payChatOrder).not.toHaveBeenCalled();
  api.chatWallet.mockResolvedValue({ address: "0xWALLET", balanceCents: TOTAL });
  vi.mocked(sendText).mockClear();
  await tick(s);
  await tick(s);
  expect(sent().match(/USDC arrived/g)).toHaveLength(1);
  expect(api.payChatOrder).not.toHaveBeenCalled(); // arriving is not consent
}, 30_000);

it("finishes a slow payment in the background, even past the pay window", async () => {
  api.payChatOrder.mockResolvedValueOnce("pending");
  const s = await agreed();
  await syncWaitingShoppers();
  await text(s, "yes");
  await text(s, "cancel"); // too late: it may land at any moment
  expect(api.cancelChatOrder).not.toHaveBeenCalled();
  const offerId = s.bidId!;
  s.payAskedAt = Date.now() - 3600_000;
  await tick(s);
  expect((await getOffer(offerId))?.status).toBe("funded");
}, 30_000);

it("frees the traveler after the pay window, unless the money is already there", async () => {
  const s = await agreed();
  await syncWaitingShoppers();
  const offerId = s.bidId!;
  s.payAskedAt = Date.now() - 31 * 60_000;
  await tick(s);
  expect(api.cancelChatOrder).toHaveBeenCalledWith("bid-1", s.phone);
  expect(s.usdcOrder).toBeUndefined();
  expect((await getOffer(offerId))?.status).toBe("expired");

  const p = await agreed();
  await syncWaitingShoppers();
  api.cancelChatOrder.mockResolvedValue("paid");
  const paidOffer = p.bidId!;
  p.payAskedAt = Date.now() - 31 * 60_000;
  await tick(p);
  expect((await getOffer(paidOffer))?.status).toBe("funded");
}, 30_000);

it("drops the order if the shopper moves on while it is being opened", async () => {
  const s = await agreed();
  api.openChatOrder.mockImplementationOnce(async () => {
    resetSession(s);
    return { bidId: "bid-1", escrowId: "0xe5c" };
  });
  await syncWaitingShoppers();
  expect(api.cancelChatOrder).toHaveBeenCalledWith("bid-1", s.phone);
  expect(sent()).not.toMatch(/Reply YES/);
}, 30_000);

it("cancels before payment", async () => {
  const s = await agreed();
  await syncWaitingShoppers();
  const offerId = s.bidId!;
  await text(s, "cancel");
  expect(api.cancelChatOrder).toHaveBeenCalledTimes(1);
  expect((await getOffer(offerId))?.status).toBe("cancelled");
  expect(s.usdcOrder).toBeUndefined();
}, 30_000);

it("keeps trying when the chain is briefly unavailable", async () => {
  api.openChatOrder.mockRejectedValueOnce(new Error("rpc down"));
  const s = await agreed();
  await syncWaitingShoppers();
  expect(s.usdcOrder?.asked).toBeUndefined();
  await tick(s);
  expect(s.usdcOrder?.asked).toBe(true);
}, 30_000);
