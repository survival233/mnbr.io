/**
 * Orders agreed by text and paid on the deal page: both agents' real chat handlers, the real
 * deal page over HTTP, and the live lockbox on a private local copy of Base's test network.
 * Only the message transport is replaced. Opt-in:
 *   anvil --fork-url https://sepolia.base.org --port 8573
 *   TEST_DATABASE_URL=… TEST_FORK_URL=http://127.0.0.1:8573 npm test -w @manebra/shopper-agent
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, erc20Abi, http, parseAbi, parseEther, publicActions, walletActions, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startHarness, testDatabase } from "../../assistant-plugin/src/test-harness";
import { createChain, type Chain } from "../../assistant-plugin/src/payments/chain";
import { networkFor } from "../../assistant-plugin/src/payments/networks";

const { out, relay, buy } = vi.hoisted(() => {
  const out: Array<{ to: string; text: string }> = [];
  const sendText = async (m: { conversationId: string; text: string }) => void out.push({ to: m.conversationId, text: m.text });
  return { out, relay: { sendText, startTyping: () => {}, stopTyping: () => {}, markRead: () => {} }, buy: vi.fn() };
});
vi.mock("./relay-client.mts", () => relay);
vi.mock("../../traveler-agent/src/relay-client.mts", () => relay);
// A card on file must never be used for an order paid with test money.
vi.mock("@repo/agentcard", async (original) => ({
  ...(await original<typeof import("@repo/agentcard")>()), agentcardConfigured: () => true, buyWithUserCard: buy,
}));

const fork = process.env.TEST_FORK_URL?.trim();
if (fork && !["127.0.0.1", "localhost"].includes(new URL(fork).hostname)) throw new Error("TEST_FORK_URL must be a local chain");
const LOCKBOX: Address = "0x5adb667e5aa2d1bdfc631bd7e4ebd6efbac2ff6f";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const net = networkFor("base");
const realSetTimeout = globalThis.setTimeout;
const dir = mkdtempSync(join(tmpdir(), "page-journey-"));

vi.setConfig({ hookTimeout: 45_000 }); // setup copies a public network, which can be slow
describe.skipIf(!testDatabase || !fork)("an order agreed by text and paid on the deal page", () => {
  const node = createTestClient({ mode: "anvil", chain: net.chain, transport: http(fork ?? "http://127.0.0.1:1") }).extend(publicActions).extend(walletActions);
  const treasury = privateKeyToAccount(generatePrivateKey()).address;
  const usdcOf = (a: Address) => node.readContract({ address: net.usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  let h: Awaited<ReturnType<typeof startHarness>>;
  let shop: typeof import("./shopper-flow.mts");
  let shopSessions: typeof import("./session.mts");
  let trav: typeof import("../../traveler-agent/src/traveler-flow.mts");
  let travSessions: typeof import("../../traveler-agent/src/session.mts");
  let db: typeof import("@manebra/db");
  const logs: string[] = [];

  beforeAll(async () => {
    const wait = globalThis.setTimeout; // the agents pause before each reply to seem human
    vi.stubGlobal("setTimeout", (fn: () => void, ms = 0, ...a: unknown[]) => wait(fn, ms <= 2000 ? ms / 50 : ms, ...(a as [])));
    for (const m of ["log", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.join(" ")));
    const relayerKey = generatePrivateKey();
    await node.setBalance({ address: privateKeyToAccount(relayerKey).address, value: parseEther("1") });
    await node.mine({ blocks: 65, interval: 1 });
    const chain: Chain = createChain({
      network: "base", rpcUrl: fork!, lockbox: LOCKBOX, treasury, arbitrator: privateKeyToAccount(generatePrivateKey()).address, relayerKey,
    });
    h = await startHarness([chain], { email: false }); // how it runs online without an email service
    Object.assign(process.env, {
      DEAL_PAGE_URL: h.origin, DEMO_LOCAL_CHAIN: "0", SHOPPER_SESSIONS_PATH: join(dir, "s.json"), TRAVELER_SESSIONS_PATH: join(dir, "t.json"),
    });
    delete process.env.SETTLEMENT_ENABLED;
    db = await import("@manebra/db");
    await db.kvLoad("none"); // the agents make this table on first use
    shop = await import("./shopper-flow.mts");
    shopSessions = await import("./session.mts");
    trav = await import("../../traveler-agent/src/traveler-flow.mts");
    travSessions = await import("../../traveler-agent/src/session.mts");
  }, 60_000);
  beforeEach(async () => {
    await h.reset();
    await h.prisma.$executeRawUnsafe("TRUNCATE text_deals, marketplace_offers, marketplace_trips, agent_kv");
    process.env.DEAL_PAGE_URL = h.origin;
    out.length = 0;
    // Time only moves forward, and the network keeps up with it.
    await pass(Math.max(120_000, Date.now() - Number((await node.getBlock()).timestamp) * 1000));
  });
  afterAll(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    await h?.stop();
  });

  const clock = (ms: number) => void vi.setSystemTime(ms);
  /** Time passes, and the network makes everything so far final. */
  async function pass(ms: number) {
    const last = Number((await node.getBlock()).timestamp);
    await node.setNextBlockTimestamp({ timestamp: BigInt(last + Math.max(1, Math.round(ms / 1000) - 65)) });
    await node.mine({ blocks: 1 });
    await node.mine({ blocks: 65, interval: 1 });
    clock(Math.max(Date.now() + ms, Number((await node.getBlock()).timestamp) * 1000));
  }

  let n = 0;
  async function agreed(reply = "yes") {
    const id = `${process.pid}${Math.floor(performance.now())}${++n}`;
    const S = { phone: randomUUID(), chatId: `cs${id}` };
    const T = { phone: randomUUID(), chatId: `ct${id}` };
    const travelerId = travSessions.sessionKey(T.phone); // the agents store only the digits of a UUID
    await db.upsertLiveTrip({
      travelerId, travelerName: "Ama", originCity: "Paris", destinationCity: "Lagos", departureDate: new Date(Date.now() + 5 * DAY), optedIn: true,
    });
    const s = shopSessions.getOrCreateSession(S.phone, S.chatId, { channel: "relay" });
    const offerId = `req-${id}`;
    Object.assign(s, {
      step: "await_traveler_decision", bidId: offerId, chosenTravelerId: travelerId, ranked: [], deliveryCity: "Lagos", shoppingCity: "Paris",
      deadline: new Date(Date.now() + 8 * DAY), maxFeeCents: 500, category: "books_media",
      selected: { listingId: "t:1", productTitle: "Book", storeName: "Test", priceCents: 1000, taxCents: 0, includesTax: true, productUrl: "https://shop.example.com/book" },
    });
    await db.writeOffer({
      id: offerId, travelerId, travelerName: "Ama", item: "Book", itemCostCents: 1000, travelerFeeCents: 500, totalCents: 1725,
      needBy: null, destinationCity: "Lagos", bidId: offerId, escrowId: "", handoverCode: "", status: "offered",
      shopperKey: shopSessions.sessionKey(S.phone), shopperChatId: S.chatId, notifiedShopper: false, notifiedTraveler: true, notifiedTravelerFunded: false,
    });
    const me = {
      s, S, T, offerId,
      shopper: (text: string) => shop.handleInbound({ ...S, text, channel: "relay" }),
      traveler: (text: string) => trav.handleInbound({ ...T, text, channel: "relay" }),
      heard: (who: "shopper" | "traveler") => out.filter((m) => m.to === (who === "shopper" ? S : T).chatId).map((m) => m.text),
      deal: () => h.prisma.textDeal.findUniqueOrThrow({ where: { marketplaceOfferId: offerId } }),
      offer: async () => (await db.getOffer(offerId))!,
    };
    await me.traveler(reply);
    return me;
  }
  type Order = Awaited<ReturnType<typeof agreed>>;

  /** Both agents' background checks, until this person hears something matching. */
  async function hears(o: Order, who: "shopper" | "traveler", what: RegExp) {
    for (let i = 0; i < 60; i++) {
      const found = o.heard(who).find((t) => what.test(t));
      if (found) return found;
      await tick();
    }
    throw new Error(`the ${who} never heard ${what}; heard:\n${o.heard(who).join("\n")}\nlogs:\n${logs.slice(-8).join("\n")}`);
  }
  async function tick() {
    clock(Date.now() + 6_000); // the checks run at most every 5 seconds
    await Promise.all([shop.syncWaitingShoppers(), trav.syncTravelerMarketplace()]);
    await new Promise((r) => realSetTimeout(r, 40)); // let texts that were just started go out
  }
  /** The shopper agent stops and starts again with nothing but the database. */
  async function restartShopper() {
    await shopSessions.saveSessions();
    vi.resetModules();
    shopSessions = await import("./session.mts");
    await shopSessions.initSessionStoreAsync();
    shop = await import("./shopper-flow.mts");
  }
  const lastLink = (o: Order, who: "shopper" | "traveler") => o.heard(who).filter((t) => t.includes("/t/")).at(-1)!;

  /** A person on the deal page, in their own browser with their own wallet. */
  async function open(link: string, wallet = privateKeyToAccount(generatePrivateKey())) {
    const res = await fetch(link, { redirect: "manual" });
    if (res.status !== 303) return { status: res.status, html: await res.text() } as never;
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const path = res.headers.get("location")!;
    const api = async (p: string, body?: object) => {
      const r = await fetch(`${h.origin}/api${path}${p}`, {
        method: body ? "POST" : "GET", headers: { cookie, origin: h.origin, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body),
      });
      const data: any = await r.json();
      if (!r.ok) throw new Error(data.error);
      return data;
    };
    const approve = async (step: string) => {
      const ask = await api("/prepare", { step });
      const { domain, types: { EIP712Domain: _, ...types }, primaryType, message } = JSON.parse(ask.typedData);
      const signature = await wallet.signTypedData({ domain, types, primaryType, message });
      return api("/submit", { step, dealId: ask.dealId, until: ask.until, signature });
    };
    return { status: 303, html: "", path, cookie, wallet, api, approve, connect: () => api("/wallet", { address: wallet.address, networks: ["base"] }) };
  }
  async function giveUsdc(to: Address, amount: bigint) {
    const abi = parseAbi(["function masterMinter() view returns (address)", "function configureMinter(address,uint256) returns (bool)", "function mint(address,uint256) returns (bool)"]);
    const minter = await node.readContract({ address: net.usdc, abi, functionName: "masterMinter" });
    await node.setBalance({ address: minter, value: parseEther("1") });
    await node.impersonateAccount({ address: minter });
    for (const call of [{ functionName: "configureMinter", args: [minter, amount] }, { functionName: "mint", args: [to, amount] }]) {
      await node.waitForTransactionReceipt({ hash: await node.writeContract({ address: net.usdc, abi, account: minter, ...call } as any) });
    }
  }
  async function toPaid(o: Order) {
    await hears(o, "shopper", /\/t\//);
    await hears(o, "traveler", /\/t\//);
    const buyer = await open(lastLink(o, "shopper"));
    const traveler = await open(lastLink(o, "traveler"));
    await buyer.connect();
    await traveler.connect();
    await traveler.approve("accept");
    await giveUsdc(buyer.wallet.address, 17_250_000n);
    await buyer.approve("pay");
    await pass(3 * 60_000);
    await h.app.settleDue();
    return { buyer, traveler };
  }

  it("goes from yes to payout, each person paying or being paid in their own wallet", async () => {
    const o = await agreed();
    // A real card on file, which an order paid with test money must never touch.
    await db.setConnectedCard({ identity: travSessions.sessionKey(o.T.phone), agentcardUserId: "card-user", isDefault: true });
    expect(await db.getTravelerCard(travSessions.sessionKey(o.T.phone))).toBeTruthy();
    await hears(o, "shopper", /The total is \$17\.25/);
    await hears(o, "traveler", /You’ll get \$15\.00 in test USDC for Book/);
    expect(lastLink(o, "shopper")).not.toBe(lastLink(o, "traveler"));

    const buyer = await open(lastLink(o, "shopper"));
    const traveler = await open(lastLink(o, "traveler"));
    expect(buyer.path).toBe(traveler.path);
    expect(await buyer.api("")).toMatchObject({ role: "buyer", other: "Ama", item: "Book", total: "$17.25", mnbrFee: "$2.25", from: "Paris", to: "Lagos", link: "https://shop.example.com/book" });
    expect(await traveler.api("")).toMatchObject({ role: "traveler", other: "your shopper", travelerReceives: "$15.00" });

    await traveler.connect();
    await buyer.connect();
    await pass(3 * 60_000);
    await hears(o, "traveler", /Approve the deal for Book/);
    await (await openAgain(o, "traveler", traveler)).approve("accept");
    await pass(3 * 60_000);
    await hears(o, "shopper", /You can pay \$17\.25 here/);
    expect(o.heard("traveler").join("\n")).not.toMatch(/money for Book is locked/);

    await giveUsdc(buyer.wallet.address, 17_250_000n);
    await buyer.approve("pay");
    for (let i = 0; i < 3; i++) await tick();
    // Paid, but the network could still undo it: nobody may be told it's locked.
    expect(out.map((m) => m.text).join("\n")).not.toMatch(/is locked, and|money for Book is locked/);
    await pass(3 * 60_000);
    await h.app.settleDue();
    await hears(o, "shopper", /Your \$17\.25 is locked/);
    await hears(o, "traveler", /money for Book is locked.*don’t spend real money/s);
    expect((await o.offer()).status).toBe("funded");
    expect(o.s.pageOrder).toBeUndefined();

    await buyer.approve("confirm");
    await hears(o, "traveler", /shopper confirmed they have Book/);
    await pass(2 * DAY + HOUR);
    await h.app.settleDue();
    await pass(3 * 60_000);
    await h.app.settleDue();
    await hears(o, "shopper", /Ama has been paid for Book/);
    await hears(o, "traveler", /You’ve been paid \$15\.00/);
    expect([await usdcOf(buyer.wallet.address), await usdcOf(traveler.wallet.address), await usdcOf(treasury)]).toEqual([0n, 15_000_000n, 2_250_000n]);
    expect((await o.offer()).status).toBe("released");
    await tick();
    expect(await o.deal()).toMatchObject({ status: "completed", closed: true });

    // Each thing was said once, no card was used, and no private link was kept anywhere.
    for (const who of ["shopper", "traveler"] as const) {
      const said = o.heard(who).filter((t) => !t.includes("/t/"));
      expect(said).toEqual([...new Set(said)]);
    }
    expect(buy).not.toHaveBeenCalled();
    expect(o.heard("traveler").join("\n")).not.toMatch(/Shop with your card|handover code/);
    expect(await db.listTextDeals({ shopperKey: shopSessions.sessionKey(o.S.phone) })).toEqual([]);
    const secrets = out.flatMap((m) => m.text.match(/\/t\/([\w-]{20,})/)?.[1] ?? []);
    expect(secrets.length).toBeGreaterThan(3);
    const kept = [logs.join("\n"), JSON.stringify(shopSessions.allSessions()), JSON.stringify(travSessions.allSessions()), JSON.stringify(await o.deal()), JSON.stringify(await db.kvLoad("shopper_session"))].join("\n");
    for (const x of secrets) expect(kept).not.toContain(x);
  }, 90_000);

  /** The same person and wallet, coming back through a newer link. */
  async function openAgain<T extends object>(o: Order, who: "shopper" | "traveler", was: T): Promise<T> {
    const res = await fetch(lastLink(o, who), { redirect: "manual" });
    expect(res.status).toBe(303);
    return was;
  }

  it("a higher fee both agreed on is what the deal page charges and pays", async () => {
    const o = await agreed("I’d need $8");
    await hears(o, "shopper", /\$8\.00 fee instead of \$5\.00. Your new total would be \$20\.70/);
    for (let i = 0; i < 2; i++) await tick();
    expect(await h.prisma.textDeal.count()).toBe(0); // no way to pay before they agree
    // The traveler's agent restarts while waiting. The answer still reaches them.
    const saved = new Map<string, any>();
    await (await import("../../traveler-agent/src/session-store.mts")).loadSessionsFromStore(saved);
    expect([...saved.values()].find((x) => x.phone === o.T.phone)?.feeAsk).toMatchObject({ offerId: o.offerId, cents: 800 });
    // So does the shopper's. Their "yes" still counts, and they aren't asked twice.
    await restartShopper();
    for (let i = 0; i < 2; i++) await tick();
    expect(o.heard("shopper").filter((t) => /fee instead of/.test(t))).toHaveLength(1);
    await o.shopper("yes");
    await hears(o, "traveler", /shopper agreed to \$8\.00 for Book/);
    await hears(o, "shopper", /The total is \$20\.70/);
    await hears(o, "traveler", /You’ll get \$18\.00 in test USDC for Book/);
    await restartShopper();
    await o.shopper("deal"); // and a new link still works after another restart
    const buyer = await open(lastLink(o, "shopper"));
    expect(await buyer.api("")).toMatchObject({ total: "$20.70", mnbrFee: "$2.70" });
    expect(await o.offer()).toMatchObject({ status: "accepted", travelerFeeCents: 800, totalCents: 2070 });
  }, 60_000);

  it("a link works only for its owner, only for that deal, and only until it is replaced", async () => {
    const [a, b] = [await agreed(), await agreed()];
    for (const o of [a, b]) for (const who of ["shopper", "traveler"] as const) await hears(o, who, /\/t\//);
    const first = lastLink(a, "shopper");
    const mine = await open(first);
    const other = await open(lastLink(b, "shopper"));
    await expect(mine.api("").then(() => fetch(`${h.origin}/api${other.path}`, { headers: { cookie: mine.cookie } })).then((r) => r.json())).resolves.toMatchObject({ error: expect.stringContaining("newest link") });

    await a.shopper("deal");
    expect(lastLink(a, "shopper")).not.toBe(first);
    expect((await open(first)).status).toBe(404);
    expect((await open(lastLink(a, "shopper"))).status).toBe(303);
    expect((await open(`${h.origin}/t/${"x".repeat(43)}`)).status).toBe(404);
    // Without the link, the page doesn't offer an email sign-in that couldn't work.
    const bare = await fetch(`${h.origin}${mine.path}`);
    expect([bare.status, await bare.text()]).toEqual([401, expect.stringContaining("text DEAL")]);
    // Inside a wallet app's own browser they can paste the link instead.
    const paste = (link: string) => fetch(`${h.origin}/open`, { method: "POST", redirect: "manual", body: new URLSearchParams({ link }) });
    const front = await fetch(h.origin);
    expect([front.status, await front.text()]).toEqual([200, expect.stringContaining('action="/open"')]);
    const newest = /\/t\/[\w-]+/.exec(lastLink(a, "shopper"))![0];
    const pasted = await paste(` Pay here: https://somewhere.else${newest} `);
    expect([pasted.status, pasted.headers.get("location")]).toEqual([303, newest]);
    for (const wrong of ["", "hello", "https://somewhere.else/", `/t/${"x".repeat(42)}`, `/t/${"x".repeat(44)}`]) expect((await paste(wrong)).status).toBe(400);
    clock(Date.now() + 8 * DAY);
    expect((await open(lastLink(a, "shopper"))).status).toBe(404);
  }, 60_000);

  it("the shopper can stop before paying; the traveler is told not to buy", async () => {
    const o = await agreed();
    await hears(o, "traveler", /\/t\//);
    await hears(o, "shopper", /\/t\//);
    const buyer = await open(lastLink(o, "shopper"));
    await buyer.connect();
    await o.shopper("cancel");
    expect(o.heard("shopper").at(-1)).toMatch(/weren’t charged/);
    await hears(o, "traveler", /called off before anyone paid. Don’t buy it/);
    await expect(buyer.api("")).rejects.toThrow(/called off/);
    expect((await open(lastLink(o, "traveler"))).status).toBe(404);
    expect((await o.offer()).status).toBe("cancelled");
    expect(o.s.pageOrder).toBeUndefined();
    await tick();
    expect((await o.deal()).closed).toBe(true);
  }, 60_000);

  it("the traveler can drop out before payment; the shopper is told and matched again", async () => {
    const o = await agreed();
    await hears(o, "traveler", /\/t\//);
    await hears(o, "shopper", /\/t\//);
    await o.traveler("cancel");
    expect(o.heard("traveler").at(-1)).toMatch(/not bringing Book/);
    await hears(o, "shopper", /Ama can’t bring Book any more. You weren’t charged/);
    expect(o.s.triedTravelerIds).toContain(travSessions.sessionKey(o.T.phone));
    expect(o.s.pageOrder).toBeUndefined();
  }, 60_000);

  it("lets the traveler go when nobody pays within a day", async () => {
    const o = await agreed();
    await hears(o, "traveler", /\/t\//);
    await hears(o, "shopper", /\/t\//);
    clock(Date.now() + 23 * HOUR);
    await tick();
    expect((await o.deal()).status).toBe("agreed");
    clock(Date.now() + 2 * HOUR);
    await hears(o, "shopper", /called off because nobody paid in time/);
    await hears(o, "traveler", /called off before anyone paid/);
    expect((await o.offer()).status).toBe("expired");
  }, 60_000);

  it("can't be called off by text once paid, and survives both agents losing their memory", async () => {
    const o = await agreed();
    const { buyer } = await toPaid(o);
    await o.shopper("cancel");
    expect(o.heard("shopper").join("\n")).toMatch(/already being paid, so I can’t cancel it/);
    await o.traveler("cancel");
    expect((await o.deal()).status).toBe("agreed");
    clock(Date.now() + 26 * HOUR);
    await tick();
    expect((await o.deal()).status).toBe("agreed"); // the one-day limit is only for unpaid deals

    for (const s of [shopSessions, travSessions]) for (const x of s.allSessions()) if (x.chatId === o.S.chatId || x.chatId === o.T.chatId) s.resetSession(x as never);
    out.length = 0;
    await o.shopper("order");
    expect(o.heard("shopper")[0]).toMatch(/Book: paid and locked. Ama is bringing it/);
    await o.traveler("deal");
    expect(o.heard("traveler")[0]).toMatch(/Book: the money is locked. Bring it to Lagos/);
    // A day later the page wants a fresh link, which that text gave them.
    await expect(buyer.api("")).rejects.toThrow("Sign in again.");
    await (await open(lastLink(o, "shopper"), buyer.wallet)).approve("confirm");
    await hears(o, "traveler", /shopper confirmed they have Book/);
  }, 90_000);

  it("changes nothing while the setting is off", async () => {
    delete process.env.DEAL_PAGE_URL;
    const o = await agreed();
    for (let i = 0; i < 4; i++) await tick();
    expect(await h.prisma.textDeal.count()).toBe(0);
    expect(o.s.pageOrder).toBeUndefined();
    expect(out.map((m) => m.text).join("\n")).not.toContain("/t/");
  }, 60_000);
});

it("the page address is documented where the agents are set up", () => {
  for (const app of ["shopper-agent", "traveler-agent"]) expect(readFileSync(new URL(`../../${app}/.env.example`, import.meta.url), "utf8")).toContain("DEAL_PAGE_URL");
});
