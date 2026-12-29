/** Which city an order goes to, and what happens when the only trips are too late. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));
vi.mock("./relay-client.mts", () => ({ sendText: vi.fn(async () => ({})), startTyping: vi.fn(), stopTyping: vi.fn(), markRead: vi.fn() }));
const mocks = vi.hoisted(() => ({ search: vi.fn(), trips: [] as object[] }));
vi.mock("@manebra/catalog", async (o) => ({ ...(await o<object>()), hasSerpApiKey: () => true, directStoreUrlsEnabled: () => false, searchProducts: mocks.search }));
vi.mock("@manebra/db", async (o) => ({ ...(await o<object>()), listUpcomingTrips: async () => mocks.trips }));
import { getOffer } from "@manebra/db";
import { handleInbound, syncWaitingShoppers } from "./shopper-flow.mts";
import { allSessions, getOrCreateSession, resetSession } from "./session.mts";
import * as relay from "./relay-client.mts";

const wait = globalThis.setTimeout; // the agent pauses as if typing; tests don't need to wait for that
const dir = mkdtempSync(join(tmpdir(), "city-dates-"));
beforeAll(() => {
  const env = {
    SHOPPER_SESSIONS_PATH: join(dir, "s.json"), DEMO_MARKETPLACE_PATH: join(dir, "m.json"),
    DATABASE_URL: "", LINQ_LLM_EXTRACT: "0", RELAY_REPLY_DELAY_MS: "0", DEMO_LOCAL_CHAIN: "0",
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.stubGlobal("setTimeout", (f: () => void, ms = 0, ...a: []) => wait(f, ms <= 2_000 ? 0 : ms, ...a));
});
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

const item = { listingId: "test:1", productTitle: "Pocket notebook", storeName: "Test", storeSlug: "test", priceCents: 499, taxCents: 0, includesTax: true, imageUrl: "https://example.test/p.jpg", productUrl: "https://example.test/p" };
const day = (n: number) => new Date(Date.now() + n * 864e5);
const spoken = (n: number) => day(n).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
const month = (n: number) => day(n).toLocaleDateString("en-US", { month: "long" });
const trip = (n: number, who = "Ama") => ({ id: `t-${who}-${n}`, travelerId: who, travelerName: who, originCity: "Paris", destinationCity: "New York", departureDate: day(n), optedIn: true, status: "upcoming" });
let n = 0;
function chat(state: object = {}) {
  const phone = `usr_city_${process.pid}_${++n}`;
  const s = Object.assign(getOrCreateSession(phone, `c_${phone}`, { channel: "relay" }), state);
  const heard = async (act: () => Promise<unknown>) => {
    vi.mocked(relay.sendText).mockClear();
    await act();
    return vi.mocked(relay.sendText).mock.calls.map((c: any) => c[0].text).join("\n");
  };
  return { s, say: (text: string) => heard(() => handleInbound({ phone, chatId: s.chatId, text, channel: "relay" })), later: () => heard(() => syncWaitingShoppers()) };
}
beforeEach(() => {
  allSessions().forEach(resetSession);
  mocks.trips = [];
  mocks.search.mockReset().mockResolvedValue({ listings: [item, { ...item, listingId: "test:2", productTitle: "Pocket notebook two" }] });
});

it("asks for the city on every new order, even with an old one saved", async () => {
  mocks.trips = [trip(9)];
  const c = chat({ step: "await_traveler_decision", deliveryCity: "Restart", selected: item, searchQuery: "pocket notebook" });
  expect(await c.say("restart")).toMatch(/shop for/);
  await c.say("pocket notebook");
  expect(await c.say("1")).toMatch(/Which city/);
  expect(await c.say("New York")).toMatch(/When do you want it.*trip to New York/s);
  expect(await c.say(spoken(15))).toMatch(/pay the traveler/);
  expect(await c.say("$5")).toMatch(/heading to New York/); // an earlier trip is fine
  expect(await getOffer(c.s.bidId!)).toMatchObject({ travelerId: "Ama", destinationCity: "New York" });
});

const atCity = () => chat({ step: "await_delivery_city", selected: item, searchQuery: "pocket notebook", pending: { slot: "delivery_city", proposed: null, kind: "text", prompt: "Which city should it land in?" } });
it("checks a city it doesn't know instead of saving it", async () => {
  const c = atCity();
  expect(await c.say("Restrat")).toMatch(/don’t know a city called Restrat/);
  expect(c.s.deliveryCity).toBeUndefined();
  expect(await c.say("New York")).toMatch(/When do you want it/);
  expect(c.s.deliveryCity).toBe("New York");
});
it("takes an unknown city once they confirm it", async () => {
  const c = atCity();
  await c.say("Smallville");
  expect(await c.say("yes")).toMatch(/When do you want it/);
  expect(c.s.deliveryCity).toBe("Smallville");
});

/** Ordered for day 15; `trips` are what's posted. */
async function order(...trips: object[]) {
  mocks.trips = trips;
  const c = chat({ step: "await_max_fee", deliveryCity: "New York", deadline: day(15), selected: item, searchQuery: "pocket notebook", cart: { listingId: "test:1", qty: 1 } });
  return { ...c, heard: await c.say("$5") };
}
const question = (d: number) => new RegExp(`Nobody’s going to New York by .*${month(15)}.*trip on .*${month(d)}.*Does that work for you`);

it("offers a later trip, and sends the order once they say yes", async () => {
  const c = await order(trip(20));
  expect(c.heard).toMatch(question(20));
  expect(c.s.bidId).toBeUndefined(); // nobody is asked before the shopper agrees
  expect(await c.say("yes")).toMatch(/heading to New York/);
  const offer = (await getOffer(c.s.bidId!))!;
  expect(offer.travelerId).toBe("Ama");
  expect(offer.needBy!.getTime()).toBeGreaterThanOrEqual(day(20).getTime());
});

it("asks when a later trip is posted while the order waits, once", async () => {
  const c = await order();
  expect(c.heard).toMatch(/keep it up/);
  mocks.trips = [trip(20)];
  expect(await c.later()).toMatch(question(20));
  expect(await c.later()).toBe("");
  await c.say("yes");
  expect((await getOffer(c.s.bidId!))!.status).toBe("offered");
});

it("keeps looking after a no, without asking about that date again", async () => {
  const c = await order(trip(20));
  expect(await c.say("no")).toMatch(/keep looking.*New York by/);
  expect(await c.later()).toBe("");
  mocks.trips = [trip(20), trip(18, "Kofi")];
  expect(await c.later()).toMatch(question(18)); // sooner than the one they refused
  await c.say("no");
  mocks.trips = [trip(20), trip(18, "Kofi"), trip(12, "Esi")];
  await c.later();
  expect((await getOffer(c.s.bidId!))!.travelerId).toBe("Esi");
});

it("takes another date in answer to the question", async () => {
  const c = await order(trip(20));
  await c.say(spoken(25));
  expect((await getOffer(c.s.bidId!))!.travelerId).toBe("Ama");
});

it("something else than yes or no doesn't lose the order", async () => {
  const c = await order(trip(20));
  expect(await c.say("hmm")).toMatch(/Does that work for you/);
  expect(c.s.step).toBe("await_extend");
});
