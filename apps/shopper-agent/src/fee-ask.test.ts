/** A traveler asks for a higher fee, through the real chat code of both agents and their shared offers. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { out, relay } = vi.hoisted(() => {
  const out: Array<{ to: string; text: string }> = [];
  const sendText = async (m: { conversationId: string; text: string }) => void out.push({ to: m.conversationId, text: m.text });
  return { out, relay: { sendText, startTyping: () => {}, stopTyping: () => {}, markRead: () => {} } };
});
vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));
vi.mock("./relay-client.mts", () => relay);
vi.mock("../../traveler-agent/src/relay-client.mts", () => relay);
const market = vi.hoisted(() => ({ trips: [] as any[], page: null as string | null }));
vi.mock("@manebra/db", async (o) => ({ ...(await o<object>()), listUpcomingTrips: async () => market.trips, dealPageUrl: () => market.page }));
import { getActiveOfferForTraveler, getOffer } from "@manebra/db";
import * as shop from "./shopper-flow.mts";
import { allSessions, getOrCreateSession, resetSession } from "./session.mts";
import * as trav from "../../traveler-agent/src/traveler-flow.mts";
import * as travSessions from "../../traveler-agent/src/session.mts";

const wait = globalThis.setTimeout; // the agents pause as if typing; tests don't need to wait for that
const dir = mkdtempSync(join(tmpdir(), "fee-ask-"));
const HOUR = 3600_000;
beforeAll(() => {
  const env = {
    SHOPPER_SESSIONS_PATH: join(dir, "s.json"), TRAVELER_SESSIONS_PATH: join(dir, "t.json"), DEMO_MARKETPLACE_PATH: join(dir, "m.json"),
    DEMO_LOCAL_CHAIN: "0", DATABASE_URL: "", LINQ_LLM_EXTRACT: "0", RELAY_REPLY_DELAY_MS: "0",
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.stubGlobal("setTimeout", (f: () => void, ms = 0, ...a: []) => wait(f, ms <= 2_000 ? 0 : ms, ...a));
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { vi.useRealTimers(); market.page = null; out.length = 0; allSessions().forEach(resetSession); });

let n = 0;
/** A $100 book to Lagos with a $20 fee, offered to Ama. Kofi is next in line. */
async function offered() {
  const id = ++n;
  // Relay names people by UUID, and the agents store only its digits.
  const S = { phone: randomUUID(), chatId: `cs${id}` };
  const people = ["Ama", "Kofi"].map((name) => ({ name, phone: randomUUID(), chatId: `c${name}${id}` }));
  market.trips = people.map((p, i) => ({
    id: p.phone, travelerId: travSessions.sessionKey(p.phone), travelerName: p.name, originCity: "Paris", destinationCity: "Lagos", departureDate: new Date(Date.now() + (3 + i) * 24 * HOUR), optedIn: true, status: "upcoming",
  }));
  for (const p of people) travSessions.getOrCreateSession(p.phone, p.chatId, { channel: "relay" });
  const s = getOrCreateSession(S.phone, S.chatId, { channel: "relay" });
  Object.assign(s, {
    step: "await_max_fee", deliveryCity: "Lagos", deadline: new Date(Date.now() + 9 * 24 * HOUR),
    selected: { listingId: "t:1", productTitle: "Book", storeName: "Test", priceCents: 10_000, taxCents: 0, includesTax: true, imageUrl: "https://example.test/p.jpg", productUrl: "https://example.test/p" },
    pending: { slot: "delivery_fee", kind: "money", proposed: null, prompt: "How much?" },
  });
  const shopper = (text: string) => shop.handleInbound({ ...S, text, channel: "relay" });
  await shopper("$20");
  const [first, second] = s.chosenTravelerId === travSessions.sessionKey(people[0]!.phone) ? people : [...people].reverse();
  const texts = (p: { phone: string; chatId: string }) => (text: string) => trav.handleInbound({ phone: p.phone, chatId: p.chatId, text, channel: "relay" });
  const heard = (p: { chatId: string }) => out.filter((m) => m.to === p.chatId).map((m) => m.text).join("\n");
  await sync();
  return {
    s, S, first: first!, second: second!, shopper, traveler: texts(first!), heard, offerId: s.bidId!,
    toShopper: () => heard(S), toTraveler: () => heard(first!), toNext: () => heard(second!), offer: async () => (await getOffer(s.bidId!))!,
  };
}
async function sync() {
  for (let i = 0; i < 3; i++) await Promise.all([shop.syncWaitingShoppers(), trav.syncTravelerMarketplace()]);
}
const count = (text: string, what: RegExp) => text.match(new RegExp(what, "g"))?.length ?? 0;

describe("a traveler asks for a higher fee", () => {
  it("goes ahead at the new price once the shopper agrees", async () => {
    const o = await offered();
    expect(o.toTraveler()).toMatch(/Traveler earnings \$20\.00.*tell me the fee you’d need/s);
    await o.traveler("ok but I’d need $35");
    expect(o.toTraveler()).toMatch(/ask the shopper if \$35\.00 works. Don’t buy it yet/);
    await sync();
    expect(o.toShopper()).toMatch(/asks for a \$35\.00 fee instead of \$20\.00. Your new total would be \$135\.00/);
    expect(o.toShopper()).not.toMatch(/agreed to bring it|Ama|Kofi/); // nothing to pay, and no names, before they answer
    await o.traveler("yes");
    expect(o.toTraveler()).toMatch(/still waiting for the shopper’s answer about \$35\.00/);
    expect((await o.offer()).status).toBe("countered");

    await o.shopper("Yes please");
    expect(o.toShopper()).toMatch(/agreed to bring it. Fund \$135\.00/);
    expect(await o.offer()).toMatchObject({ id: o.offerId, status: "accepted", travelerFeeCents: 3_500, totalCents: 13_500 });
    await sync();
    expect(o.toTraveler()).toMatch(/shopper agreed to \$35\.00 for Book. The shopper hasn’t paid yet/);
    expect([count(o.toShopper(), /asks for a/), count(o.toShopper(), /agreed to bring it/), count(o.toTraveler(), /agreed to \$35/)]).toEqual([1, 1, 1]);
    expect(o.toNext()).toBe("");
  });

  it("asks the next traveler at the first price when the shopper says no", async () => {
    const o = await offered();
    await o.traveler("$35");
    await sync();
    await o.shopper("no thanks");
    await sync();
    expect(o.toShopper()).toMatch(/look for another traveler at \$20\.00/);
    expect(o.toShopper()).not.toMatch(/Fund/);
    expect((await getOffer(o.offerId))!.status).toBe("declined");
    expect(o.toTraveler()).toMatch(/\$35\.00 for Book wasn’t agreed, so you’re not bringing it/);
    expect(o.toNext()).toMatch(/Traveler earnings \$20\.00/);
    expect(await o.offer()).toMatchObject({ travelerId: travSessions.sessionKey(o.second.phone), travelerFeeCents: 2_000, totalCents: 12_000, status: "offered" });
  });

  it("a yes covers only the traveler who asked", async () => {
    const o = await offered();
    await o.traveler("$35");
    await sync();
    await o.shopper("yes");
    expect(o.s.maxFeeCents).toBe(3_500);
    o.s.step = "await_pay_confirm";
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] }); // they don't pay in time
    await sync();
    expect(await o.offer()).toMatchObject({ travelerId: travSessions.sessionKey(o.second.phone), travelerFeeCents: 2_000 });
    expect(o.s.maxFeeCents).toBe(2_000);
  });

  it("only takes a clear yes or no from the shopper", async () => {
    const o = await offered();
    await o.traveler("$35");
    await sync();
    for (const text of ["yes but only $30", "no problem", "ok if it comes sooner", "30", "hi", "status"]) {
      await o.shopper(text);
      expect(o.toShopper().split("\n").at(-1), text).toMatch(/new total would be \$135\.00/);
    }
    expect((await o.offer()).status).toBe("countered");
    expect(o.toShopper()).not.toMatch(/Fund/);
  });

  it("asks which fee when it isn't clear, and never treats that as a yes", async () => {
    const o = await offered();
    for (const text of ["yes but I need more", "€35", "$35 or $40"]) await o.traveler(text);
    expect(count(o.toTraveler(), /What fee would you need, in US dollars/)).toBe(3);
    await o.traveler("$10");
    expect(o.toTraveler()).toMatch(/already offering \$20\.00/);
    expect((await o.offer()).status).toBe("offered");
    await o.traveler("yes");
    expect(await o.offer()).toMatchObject({ status: "accepted", travelerFeeCents: 2_000 });
  });

  it("lets the traveler drop out while waiting, and tells the shopper", async () => {
    const o = await offered();
    await o.traveler("$35");
    await sync();
    await o.traveler("cancel");
    expect(o.toTraveler()).toMatch(/not bringing Book/);
    await o.shopper("yes"); // too late
    await sync();
    expect(o.toShopper()).toMatch(/That traveler can’t bring it any more/);
    expect(o.toShopper()).not.toMatch(/Fund/);
    expect(o.toTraveler()).not.toMatch(/agreed/);
    expect((await o.offer()).travelerId).toBe(travSessions.sessionKey(o.second.phone));
  });

  it("lets the shopper call the whole order off, and tells the traveler", async () => {
    const o = await offered();
    await o.traveler("$35");
    await sync();
    await o.shopper("cancel");
    await sync();
    expect((await getOffer(o.offerId))!.status).toBe("cancelled");
    expect(o.toTraveler()).toMatch(/wasn’t agreed, so you’re not bringing it/);
    expect(o.s.feeAsk).toBeUndefined();
    expect(o.toNext()).toBe("");
  });

  it("stops waiting for the shopper after two hours", async () => {
    const o = await offered();
    await o.traveler("$35");
    await sync();
    vi.useFakeTimers({ now: Date.now() + 2 * HOUR + 60_000, toFake: ["Date"] });
    await sync();
    expect((await getOffer(o.offerId))!.status).toBe("expired");
    expect(o.toTraveler()).toMatch(/wasn’t agreed/);
    expect((await o.offer()).travelerId).toBe(travSessions.sessionKey(o.second.phone));
    expect(await getActiveOfferForTraveler(travSessions.sessionKey(o.first.phone))).toBeNull();
  });

  it("adds MNBR's fee to the new total, and doesn't ask for more than one order may cost", async () => {
    market.page = "https://deals.example.test";
    const a = await offered();
    await a.traveler("$35");
    await sync();
    expect(a.toShopper()).toMatch(/new total would be \$155\.25/); // $135 + 15%
    resetSession(a.s);
    const b = await offered();
    await b.traveler("$400");
    await sync();
    expect(b.toShopper()).not.toMatch(/asks for a/);
    expect(b.toTraveler()).toMatch(/\$400\.00 for Book wasn’t agreed/);
    expect(await b.offer()).toMatchObject({ travelerId: travSessions.sessionKey(b.second.phone), travelerFeeCents: 2_000 });
  });
});

describe("a request finds its traveler", () => {
  const listing = (id: string, productTitle: string) => ({ listingId: id, productTitle, storeName: "Test", priceCents: 10_000, taxCents: 0, includesTax: true, imageUrl: "https://example.test/p.jpg", productUrl: "https://example.test/p" });
  const trip = (p: { phone: string }) => ({ id: p.phone, travelerId: travSessions.sessionKey(p.phone), travelerName: "Ama", originCity: "New York", destinationCity: "Accra", departureDate: new Date(Date.now() + 5 * 24 * HOUR), optedIn: true, status: "upcoming" });
  const heard = (chatId: string) => out.filter((m) => m.to === chatId).map((m) => m.text).join("\n");

  it("sends waiting AirPods to a traveler whose trip is added later", async () => {
    const S = { phone: randomUUID(), chatId: "c_pods_s" }, T = { phone: randomUUID(), chatId: "c_pods_t" };
    market.trips = [];
    travSessions.getOrCreateSession(T.phone, T.chatId, { channel: "relay" });
    const s = getOrCreateSession(S.phone, S.chatId, { channel: "relay" });
    Object.assign(s, {
      step: "await_max_fee", deliveryCity: "Accra", deadline: new Date(Date.now() + 6 * 24 * HOUR), selected: listing("p:1", "Apple AirPods Pro 3"),
      pending: { slot: "delivery_fee", kind: "money", proposed: null, prompt: "How much?" },
    });
    await shop.handleInbound({ ...S, text: "50", channel: "relay" });
    expect(heard(S.chatId)).toMatch(/Nobody on a trip to Accra has taken it yet/);
    market.trips = [trip(T)];
    await sync();
    expect(heard(T.chatId)).toMatch(/AirPods Pro 3/);
    expect(heard(T.chatId)).toMatch(/\$50\.00/);
  });

  it("asks a traveler who passed on the last item about a new one, and closes the old one", async () => {
    const o = await offered();
    const old = o.offerId;
    await o.traveler("no");
    await sync();
    const next = o.s.bidId!; // now with the second traveler
    Object.assign(o.s, { step: "await_listing", listings: [listing("n:1", "Pocket notebook"), listing("n:2", "Pocket notebook two")], pending: null });
    await o.shopper("1");
    expect((await getOffer(old))!.status).toBe("declined");
    expect((await getOffer(next))!.status).toBe("cancelled");
    expect(o.s.triedTravelerIds).toBeUndefined();
    await sync();
    expect((await o.offer()).item).toMatch(/Pocket notebook/);
    expect((await o.offer()).travelerId).toBe(travSessions.sessionKey(o.first.phone));
  });
});
