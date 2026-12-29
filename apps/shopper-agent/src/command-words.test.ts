/** Someone coming back to an old chat, and someone who texts while a traveler is deciding. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));
vi.mock("./relay-client.mts", () => ({ sendText: vi.fn(async () => ({})), startTyping: vi.fn(), stopTyping: vi.fn(), markRead: vi.fn() }));
const search = vi.hoisted(() => vi.fn());
vi.mock("@manebra/catalog", async (o) => ({ ...(await o<object>()), hasSerpApiKey: () => true, directStoreUrlsEnabled: () => false, searchProducts: search }));
vi.mock("@manebra/db", async (o) => ({
  ...(await o<object>()),
  listUpcomingTrips: async () => [{ id: "t1", travelerId: "trav", travelerName: "Ama", originCity: "Paris", destinationCity: "Lagos", departureDate: new Date(Date.now() + 3 * 864e5), optedIn: true, status: "upcoming" }],
}));
import { getOffer } from "@manebra/db";
import { handleInbound } from "./shopper-flow.mts";
import { allSessions, getOrCreateSession, resetSession } from "./session.mts";
import * as relay from "./relay-client.mts";

const wait = globalThis.setTimeout; // the agent pauses as if typing; tests don't need to wait for that
const dir = mkdtempSync(join(tmpdir(), "command-words-"));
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
let n = 0;
function chat(state: object = {}) {
  const phone = `usr_words_${process.pid}_${++n}`;
  const s = Object.assign(getOrCreateSession(phone, `c_${phone}`, { channel: "relay" }), state);
  const say = async (text: string) => {
    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone, chatId: s.chatId, text, channel: "relay" });
    return vi.mocked(relay.sendText).mock.calls.map((c: any) => c[0].text).join("\n");
  };
  return { s, say };
}
beforeEach(() => {
  allSessions().forEach(resetSession);
  search.mockReset().mockResolvedValue({ listings: [item, { ...item, listingId: "test:2", productTitle: "Pocket notebook two" }] });
});

const asked = { step: "await_product", pending: { slot: "product", proposed: null, kind: "text", prompt: "What should I shop for you?" } };
it.each(["restart", "start", "menu", "hello", "thanks", "new order", "quit"])('"%s" is never searched for as a product', async (word) => {
  const c = chat(structuredClone(asked));
  expect(await c.say(word)).toMatch(/shop for/);
  expect(search).not.toHaveBeenCalled();
  expect(await c.say("pocket notebook")).toMatch(/Pocket notebook/); // and the next item still is
  expect(search).toHaveBeenCalledTimes(1);
});

/** A request is out with Ama. */
async function waiting() {
  const c = chat({ step: "await_max_fee", deliveryCity: "Lagos", deadline: new Date(Date.now() + 9 * 864e5), selected: item, searchQuery: "pocket notebook", cart: { listingId: "test:1", qty: 1 } });
  await c.say("$5");
  const id = c.s.bidId!;
  expect((await getOffer(id))!.status).toBe("offered");
  await new Promise((r) => wait(r, 5)); // a request's id is the time it was made
  return { ...c, id, status: async () => (await getOffer(id))!.status };
}
it.each(["yes", "ok thanks", "$5", "thanks", "hello"])('"%s" while a traveler decides doesn\'t send the request again', async (word) => {
  const c = await waiting();
  expect(await c.say(word)).toMatch(/hear back/);
  expect([c.s.bidId, await c.status()]).toEqual([c.id, "offered"]);
});

it("a restart while a traveler decides takes the request back", async () => {
  const c = await waiting();
  expect(await c.say("restart")).toMatch(/shop for/);
  expect([c.s.bidId, await c.status()]).toEqual([undefined, "cancelled"]);
});

it("a changed request replaces the old one, so only one can be accepted", async () => {
  const c = await waiting();
  await c.say(`actually ${new Date(Date.now() + 6 * 864e5).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}`);
  expect(c.s.bidId).not.toBe(c.id);
  expect([await c.status(), (await getOffer(c.s.bidId!))!.status]).toEqual(["expired", "offered"]);
});
