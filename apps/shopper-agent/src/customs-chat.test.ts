/** Quantities and customs, through the real chat code of both agents. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));
vi.mock("./relay-client.mts", () => ({ sendText: vi.fn(async () => ({})), startTyping: vi.fn(), stopTyping: vi.fn(), markRead: vi.fn() }));
const phone = (n: number) => ({ listingId: `test:${n}`, productTitle: `Apple iPhone ${n}`, storeName: "Test", storeSlug: "test", priceCents: 10_000, taxCents: 0, includesTax: true, imageUrl: "https://example.test/p.jpg", productUrl: "https://example.test/p" });
const search = vi.hoisted(() => vi.fn());
vi.mock("@manebra/catalog", async (o) => ({ ...(await o<object>()), hasSerpApiKey: () => true, directStoreUrlsEnabled: () => false, searchProducts: search }));
const market = vi.hoisted(() => ({ trips: [] as any[], offers: [] as any[] }));
vi.mock("@manebra/db", async (o) => ({
  ...(await o<object>()),
  listUpcomingTrips: async () => market.trips,
  writeOffer: async (x: any) => void market.offers.push(x),
}));
import { handleInbound } from "./shopper-flow.mts";
import { getOrCreateSession } from "./session.mts";
import * as relay from "./relay-client.mts";
import { travelerCustoms } from "../../traveler-agent/src/travel-flow.mts";

// The agent pauses as if typing. Tests don't need to wait for that.
const wait = globalThis.setTimeout;
const dir = mkdtempSync(join(tmpdir(), "customs-chat-"));
beforeAll(() => {
  for (const [k, v] of Object.entries({ SHOPPER_SESSIONS_PATH: join(dir, "s.json"), DEMO_LOCAL_CHAIN: "0", DATABASE_URL: "", LINQ_LLM_EXTRACT: "0", RELAY_REPLY_DELAY_MS: "0" })) vi.stubEnv(k, v);
  vi.stubGlobal("setTimeout", (f: () => void, ms = 0, ...a: []) => wait(f, ms <= 2_000 ? 0 : ms, ...a));
});
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  vi.clearAllMocks();
  market.offers.length = 0;
  search.mockResolvedValue({ listings: [phone(17), phone(16)] });
});

let n = 0;
function chat(city: string) {
  const key = `usr_customs_${++n}`;
  market.trips = [{ id: "t1", travelerId: "trav", travelerName: "Ama", originCity: "Paris", destinationCity: city, departureDate: new Date(Date.now() + 3 * 864e5), optedIn: true, status: "upcoming" }];
  const s = getOrCreateSession(key, `chat_${key}`, { channel: "relay" });
  const heard = () => vi.mocked(relay.sendText).mock.calls.map((c) => JSON.stringify(c)).join("\n");
  const say = (text: string) => handleInbound({ phone: key, chatId: s.chatId, text, channel: "relay" });
  /** An item is picked and only the traveler's pay is missing. */
  const atPay = (quantity: number) => Object.assign(s, {
    step: "await_max_fee", deliveryCity: city, deadline: new Date(Date.now() + 9 * 864e5), selected: phone(17), cart: { listingId: "test:17", qty: quantity },
    pending: { slot: "delivery_fee", kind: "money", proposed: null, prompt: "How much?" },
  });
  return { s, say, heard, atPay };
}
const traveler = (offer: any, origin: string, to: string) => travelerCustoms({ trip: { origin } } as any, offer, to);

describe("customs in the chat", () => {
  it.each(["Lagos", "Accra", "New York", "Tokyo"])("adds no charge for a personal amount to %s, and doesn't promise there's none", async (city) => {
    const c = chat(city);
    c.atPay(2);
    await c.say("$20");
    expect(c.heard()).toMatch(/2 × Apple iPhone 17/);
    expect(c.heard()).toMatch(/Customs isn’t included.*may still charge/);
    expect(c.heard()).not.toMatch(/Import duty/);
    expect(c.s.totalCents).toBe(22_000);
    expect(market.offers).toMatchObject([{ item: "2 × Apple iPhone 17", itemCostCents: 20_000, totalCents: 22_000 }]);
    expect(traveler(market.offers[0], "Paris", city)).toMatch(/may have to declare.*won’t cover a charge/);
    expect(traveler(market.offers[0], city, city)).toBeNull();
  });

  it("adds Ghana's estimate to a larger amount going there, and tells the traveler to declare it", async () => {
    const c = chat("Accra");
    c.atPay(3);
    await c.say("$20");
    expect(c.heard()).toMatch(/Import duty \(est\.\) \$90\.00/);
    expect(c.s.totalCents).toBe(41_000);
    expect(traveler(market.offers[0], "Paris", "Accra")).toMatch(/more than a personal amount, so you’d have to declare/);
  });

  it("doesn't offer a larger amount anywhere else, and carries on with a smaller one", async () => {
    const c = chat("Lagos");
    c.atPay(10);
    await c.say("$20");
    expect(c.heard()).toMatch(/only carries personal amounts to Lagos.*1 to 2\?/);
    expect(market.offers).toEqual([]);
    await c.say("5");
    await c.say("ok");
    expect(market.offers).toEqual([]);
    await c.say("just 2 please");
    expect(market.offers).toMatchObject([{ item: "2 × Apple iPhone 17", totalCents: 22_000 }]);
  });

  it("lets them stop instead", async () => {
    const c = chat("Lagos");
    c.atPay(10);
    await c.say("$20");
    await c.say("never mind");
    expect(c.s.step).toBe("await_product");
    expect(c.s.selected).toBeUndefined();
    expect(market.offers).toEqual([]);
  });

  it("remembers how many they asked for, until they ask for something else", async () => {
    const c = chat("Lagos");
    await c.say("I need 10 iPhones");
    expect(search.mock.calls.at(-1)![0].query).toMatch(/^iphones?$/i);
    expect(c.s.step).toBe("await_listing");
    await c.say("1");
    expect(c.s.cart).toEqual({ listingId: "test:17", qty: 10 });

    const d = chat("Lagos");
    await d.say("I need 10 iPhones");
    d.s.searchQuery = "wool scarf";
    await d.say("2"); // the second option, not two of them
    expect(d.s.cart).toEqual({ listingId: "test:16", qty: 1 });
  });
});
