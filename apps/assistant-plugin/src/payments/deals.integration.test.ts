/**
 * Whole deals against the lockbox and real test USDC, on a private local copy of one test
 * network, with ordinary wallets and new Coinbase wallets. Opt-in, once per network:
 *   anvil --fork-url https://sepolia.base.org --port 8573
 *   TEST_DATABASE_URL=… TEST_FORK_URL=http://127.0.0.1:8573 npm test -w @manebra/assistant-plugin
 * For the others, copy that network instead and also set TEST_NETWORK=ethereum or avalanche.
 * They have no public lockbox yet, so TEST_LOCKBOX_ARTIFACT (forge's DealLockbox.json) is put
 * on the local copy.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestClient, erc20Abi, hashTypedData, http, keccak256, pad, parseAbi, parseEther, parseErc6492Signature, publicActions, serializeErc6492Signature, walletActions, type Address, type Hex } from "viem";
import { toCoinbaseSmartAccount, toWebAuthnAccount } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { LAPTOP, startHarness, terms, testDatabase, TRIP } from "../test-harness";
import { createChain, WrongSettings, type Chain } from "./chain";
import { networkFor, NETWORKS, type NetworkKey } from "./networks";

const fork = process.env.TEST_FORK_URL?.trim();
if (fork && !["127.0.0.1", "localhost"].includes(new URL(fork).hostname)) throw new Error("TEST_FORK_URL must be a local chain");

const net = networkFor(process.env.TEST_NETWORK ?? "base");
const [other, third] = NETWORKS.filter((n) => n !== net) as [typeof net, typeof net];
const artifact = process.env.TEST_LOCKBOX_ARTIFACT;
let LOCKBOX: Address = "0x5adb667e5aa2d1bdfc631bd7e4ebd6efbac2ff6f";
const HOUR = 3600;
const DAY = 24 * HOUR;
type Signer = { address: Address; sign: (typedData: string) => Promise<Hex> };

describe.skipIf(!testDatabase || !fork)(`paying for a deal from people's own wallets, on ${net.fullName}`, () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let chain: Chain;
  let snapshot: Hex;
  /** Stands in for Base itself and for the networks this run isn't about: it only knows what wallets are there. */
  const upgraded = new Set<string>();
  const smart = new Set<string>();
  let homeUp = true;
  const home = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { id, method, params } = JSON.parse(body);
    if (!homeUp || method !== "eth_getCode") return void res.writeHead(503).end();
    const code = upgraded.has(String(params[0]).toLowerCase()) ? "0xef01007702cb554e6bfb442cb743a7df23154544a7176c" : smart.has(String(params[0]).toLowerCase()) ? "0x6080" : "0x";
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: code }));
  });
  const relayerKey = generatePrivateKey();
  const arbitrator = privateKeyToAccount(generatePrivateKey());
  const treasury = privateKeyToAccount(generatePrivateKey()).address;
  const node = createTestClient({ mode: "anvil", chain: net.chain, transport: http(fork ?? "http://127.0.0.1:1") }).extend(publicActions).extend(walletActions);

  const usdcOf = (a: Address) => node.readContract({ address: net.usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  /** What this test locked. The live lockbox may already hold other people's deals. */
  let already = 0n;
  const locked = async () => (await usdcOf(LOCKBOX)) - already;
  async function giveUsdc(to: Address, amount: bigint) {
    const abi = parseAbi(["function masterMinter() view returns (address)", "function configureMinter(address,uint256) returns (bool)", "function mint(address,uint256) returns (bool)"]);
    const minter = await node.readContract({ address: net.usdc, abi, functionName: "masterMinter" });
    await node.setBalance({ address: minter, value: parseEther("1") });
    await node.impersonateAccount({ address: minter });
    for (const call of [
      { functionName: "configureMinter", args: [minter, amount] } as const, { functionName: "mint", args: [to, amount] } as const,
    ]) await node.waitForTransactionReceipt({ hash: await node.writeContract({ address: net.usdc, abi, account: minter, ...call } as any) });
  }
  const unpack = (json: string) => {
    const { domain, types, primaryType, message } = JSON.parse(json);
    const { EIP712Domain: _, ...rest } = types;
    return { domain, types: rest, primaryType, message } as any;
  };
  /** An ordinary wallet, such as MetaMask. */
  const ordinary = (): Signer => {
    const a = privateKeyToAccount(generatePrivateKey());
    return { address: a.address, sign: (t) => a.signTypedData(unpack(t)) };
  };
  /** A Coinbase wallet nobody has used on this network yet. */
  const coinbase = (version: "1" | "1.1") => async (): Promise<Signer> => {
    const a = await toCoinbaseSmartAccount({ client: node as any, owners: [privateKeyToAccount(generatePrivateKey())], version });
    return { address: a.address, sign: (t) => a.signTypedData(unpack(t)) };
  };
  /** A Coinbase wallet locked with a passkey, which is what most people have. */
  async function passkey(): Promise<Signer> {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const hex = (b64: string) => Buffer.from(b64, "base64url").toString("hex").padStart(64, "0");
    const rpId = "keys.coinbase.com";
    const getFn = async (o: any) => {
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: "webauthn.get", challenge: Buffer.from(o.publicKey.challenge).toString("base64url"), origin: `https://${rpId}`, crossOrigin: false,
      }));
      const authenticatorData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([5, 0, 0, 0, 0])]);
      const signature = sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), key.privateKey);
      const ab = (b: Buffer) => new Uint8Array(b).buffer;
      return { id: "test", response: { authenticatorData: ab(authenticatorData), clientDataJSON: ab(clientDataJSON), signature: ab(signature) } };
    };
    const owner = toWebAuthnAccount({ credential: { id: "dGVzdA", publicKey: `0x${hex(jwk.x!)}${hex(jwk.y!)}` as Hex }, getFn: getFn as any, rpId });
    const a = await toCoinbaseSmartAccount({ client: node as any, owners: [owner], version: "1.1" });
    return { address: a.address, sign: (t) => a.signTypedData(unpack(t)) };
  }
  async function pass(seconds: number) {
    const to = Number((await node.getBlock()).timestamp) + seconds;
    await node.setNextBlockTimestamp({ timestamp: BigInt(to) });
    await node.mine({ blocks: 1 });
    vi.setSystemTime(to * 1000);
  }

  /** Enough new blocks that nothing so far can be undone, and MNBR has looked. */
  async function final() {
    await node.mine({ blocks: 65, interval: 1 });
    vi.setSystemTime(Number((await node.getBlock()).timestamp) * 1000);
    await h.app.settleDue();
  }

  async function browser(email: string, offerId: string) {
    const page = await h.open(`${h.origin}/deal/${offerId}`);
    await h.post("email", { flow: page.flow, email }, page.cookie);
    const done = await h.post("code", { flow: page.flow, code: h.codes.get(email)! }, page.cookie);
    expect(done.headers.get("location")).toBe(`/deal/${offerId}`);
    const cookie = done.headers.getSetCookie().find((c) => c.startsWith("mnbr_session="))!.split(";")[0]!;
    const api = async (path = "", body?: object, origin = h.origin) => {
      const r = await fetch(`${h.origin}/api/deal/${offerId}${path}`, {
        method: body ? "POST" : "GET", headers: { cookie, origin, "content-type": "application/json" }, body: body && JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as any };
    };
    const ok = async (path = "", body?: object) => {
      const r = await api(path, body);
      if (r.status !== 200) throw new Error(r.body.error);
      return r.body;
    };
    const approve = async (step: string, by: Signer) => {
      const ask = await ok("/prepare", { step });
      return ok("/submit", { step, dealId: ask.dealId, until: ask.until, signature: await by.sign(ask.typedData) });
    };
    return { cookie, api, ok, approve };
  }

  async function agreed(buyer: Signer = ordinary(), traveler: Signer = ordinary()) {
    const { ama, kofi, ids } = await h.pair();
    const offer = await ama.call("make_offer", { ...ids, ...terms });
    await kofi.call("answer_offer", { offerId: offer.offerId, answer: "accept", totalUsd: 391 });
    const id = offer.offerId as string;
    const [shopper, carrier] = [await browser("ama@example.test", id), await browser("kofi@example.test", id)];
    return { id, ama, kofi, buyer, traveler, shopper, carrier };
  }
  type Deal = Awaited<ReturnType<typeof agreed>>;
  async function connected(buyer?: Signer, traveler?: Signer) {
    const d = await agreed(buyer, traveler);
    await d.shopper.ok("/wallet", { address: d.buyer.address, networks: [net.key] });
    await d.carrier.ok("/wallet", { address: d.traveler.address, networks: [net.key] });
    return d;
  }
  async function funded(buyer?: Signer, traveler?: Signer) {
    const d = await connected(buyer, traveler);
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    await d.shopper.approve("pay", d.buyer);
    await final();
    return d;
  }
  /** Browser sessions end after 12 hours. The database's own clock isn't faked, so extend them instead of signing in again. */
  const staySignedIn = () => h.prisma.pluginToken.updateMany({ where: { kind: "web" }, data: { expiresAt: new Date(Date.now() + HOUR * 1000) } });
  const state = async (d: Deal) => (await h.prisma.pluginDeal.findUniqueOrThrow({ where: { offerId: d.id } })).state;

  beforeAll(async () => {
    await new Promise<void>((r) => home.listen(0, "127.0.0.1", r));
    const homeRpcUrl = `http://127.0.0.1:${(home.address() as { port: number }).port}`;
    if (net.key !== "base") {
      const { abi, bytecode } = JSON.parse(readFileSync(artifact!, "utf8"));
      const account = privateKeyToAccount(generatePrivateKey());
      await node.setBalance({ address: account.address, value: parseEther("1") });
      const receipt = await node.waitForTransactionReceipt({ hash: await node.deployContract({ abi, bytecode: bytecode.object, args: [net.usdc, 500_000_000n], account }) });
      LOCKBOX = receipt.contractAddress!;
    }
    await node.mine({ blocks: 65, interval: 1 }); // So the lockbox is there in the final blocks too.
    const make = (network: NetworkKey, rpcUrl: string) =>
      createChain({ network, homeRpcUrl, rpcUrl, lockbox: LOCKBOX, treasury, arbitrator: arbitrator.address, relayerKey });
    chain = make(net.key, fork!);
    await chain.ready();
    h = await startHarness(NETWORKS.map((n) => (n === net ? chain : make(n.key, homeRpcUrl))));
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await h.reset();
    snapshot = await node.snapshot();
    already = await usdcOf(LOCKBOX);
    await node.setBalance({ address: privateKeyToAccount(relayerKey).address, value: parseEther("1") });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await node.revert({ id: snapshot });
    // The local chain keeps its next fee when it goes back; one test raises it.
    await node.setNextBlockBaseFeePerGas({ baseFeePerGas: (await node.getBlock()).baseFeePerGas! });
    await node.request({ method: "evm_setTime" as any, params: [Date.now()] as any }).catch(() => {});
  });
  afterAll(async () => {
    home.close();
    await h?.stop();
  });

  for (const [name, make] of [["ordinary wallets", async () => ordinary()], ["new Coinbase wallets", coinbase("1")], ["new Coinbase wallets (v1.1)", coinbase("1.1")], ["new Coinbase wallets that use a passkey", passkey]] as const) {
    it(`takes a deal from payment to payout with ${name}`, async () => {
      const d = await connected(await make(), await make());
      expect((await d.shopper.ok()).short).toBe("$391.00");
      await giveUsdc(d.buyer.address, 391_000_000n);
      expect(await d.carrier.ok()).toMatchObject({ state: "traveler", steps: ["accept"] });
      await d.carrier.approve("accept", d.traveler);
      expect(await d.shopper.ok()).toMatchObject({ state: "buyer", steps: ["pay"], short: null });
      await d.shopper.approve("pay", d.buyer);
      await final();
      expect(await usdcOf(d.buyer.address)).toBe(0n);
      expect(await locked()).toBe(391_000_000n);
      expect((await d.kofi.call("my_mnbr")).agreedDeals[0].payment).toMatch(/money is locked/);

      await d.shopper.approve("confirm", d.buyer);
      expect(await state(d)).toBe("confirmed");
      await h.app.settleDue();
      expect(await usdcOf(d.traveler.address)).toBe(0n);
      await pass(2 * DAY + 60);
      await h.app.settleDue();
      expect([await usdcOf(d.traveler.address), await usdcOf(treasury), await locked()]).toEqual([340_000_000n, 51_000_000n, 0n]);
      expect(await state(d)).toBe("paying");
      await final();
      expect(await state(d)).toBe("paid");
      expect((await h.prisma.pluginOffer.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("completed");
    });
  }

  it("pays the traveler if the buyer goes quiet after delivery", async () => {
    const d = await funded();
    await expect(d.carrier.approve("claim", d.traveler)).rejects.toThrow(/isn't available/);
    await pass(8 * DAY);
    await staySignedIn();
    await d.carrier.approve("claim", d.traveler);
    expect((await d.shopper.ok()).steps).toEqual(["confirm", "report"]);
    await pass(7 * DAY + 60);
    await h.app.settleDue();
    expect(await usdcOf(d.traveler.address)).toBe(340_000_000n);
  });

  it("refunds the buyer in full if nobody says it was delivered", async () => {
    const d = await funded();
    await pass(12 * DAY);
    await h.app.settleDue();
    await final();
    expect(await usdcOf(d.buyer.address)).toBe(391_000_000n);
    expect((await h.prisma.pluginOffer.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("refunded");
  });

  it("refunds the buyer in full when the traveler cancels", async () => {
    const d = await funded();
    await d.carrier.approve("cancel", d.traveler);
    expect(await usdcOf(d.buyer.address)).toBe(391_000_000n);
    expect(await state(d)).toBe("refunding");
    await final();
    expect(await state(d)).toBe("refunded");
  });

  it("stops the payout when the buyer reports a problem", async () => {
    const d = await funded();
    await d.shopper.approve("confirm", d.buyer);
    await d.shopper.approve("report", d.buyer);
    await pass(3 * DAY);
    await h.app.settleDue();
    expect(await state(d)).toBe("disputed");
    expect(await locked()).toBe(391_000_000n);
    // The arbitrator never answers. The buyer had confirmed, so the agreement pays the traveler.
    await pass(5 * DAY);
    await h.app.settleDue();
    await final();
    expect(await state(d)).toBe("paid");
    expect(await usdcOf(d.traveler.address)).toBe(340_000_000n);
  });

  it("refuses approvals from any other wallet", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    await expect(d.carrier.approve("accept", ordinary())).rejects.toThrow(/doesn't match/);
    await expect(d.shopper.approve("accept", d.buyer)).rejects.toThrow(/isn't available/);
    for (const signature of ["0x", "0x12", `0x${"6492".repeat(20)}`, `0x${"00".repeat(65)}`, "hello"]) {
      const { dealId, until } = await d.carrier.ok("/prepare", { step: "accept" });
      expect((await d.carrier.api("/submit", { step: "accept", dealId, until, signature })).status).toBe(400);
    }
    await d.carrier.approve("accept", d.traveler);
    await expect(d.shopper.approve("pay", ordinary())).rejects.toThrow(/doesn't match/);
    expect(await state(d)).toBe("buyer");
    expect(await usdcOf(d.buyer.address)).toBe(391_000_000n);
  });

  it("never calls a wallet factory it doesn't know", async () => {
    // A valid wallet in every way, but made by a stranger's copy of the factory.
    const factory: Address = "0x1111111111111111111111111111111111111111";
    await node.setCode({ address: factory, bytecode: (await node.getCode({ address: "0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a" }))! });
    const owner = privateKeyToAccount(generatePrivateKey());
    const address = await node.readContract({
      address: factory, abi: parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]),
      functionName: "getAddress", args: [[pad(owner.address)], 0n],
    });
    const wallet = await toCoinbaseSmartAccount({ client: node as any, owners: [owner], version: "1", address });
    const d = await connected(undefined, { address, sign: async () => "0x" });
    const ask = await d.carrier.ok("/prepare", { step: "accept" });
    const typed = unpack(ask.typedData);
    const { data, signature: inner } = parseErc6492Signature(await wallet.signTypedData(typed)) as { data: Hex; signature: Hex };
    const signature = serializeErc6492Signature({ address: factory, data, signature: inner });
    expect(await node.verifyHash({ address, hash: hashTypedData(typed), signature })).toBe(true);
    const sent = () => node.getTransactionCount({ address: privateKeyToAccount(relayerKey).address });
    const before = await sent();
    expect((await d.carrier.api("/submit", { step: "accept", dealId: ask.dealId, until: ask.until, signature })).body.error).toMatch(/isn't set up on/);
    expect(await sent()).toBe(before);
  });

  it("throws old approvals away when a wallet changes", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    const old = await d.shopper.ok("/prepare", { step: "pay" });
    const signature = await d.buyer.sign(old.typedData);
    const next = ordinary();
    await d.carrier.ok("/wallet", { address: next.address, networks: [net.key] });
    expect((await d.shopper.api("/submit", { step: "pay", dealId: old.dealId, until: old.until, signature })).body.error).toMatch(/changed/);
    expect(await d.shopper.ok()).toMatchObject({ state: "traveler", steps: [] });
    await d.carrier.approve("accept", next);
    await d.shopper.approve("pay", d.buyer);
    await expect(d.carrier.ok("/wallet", { address: ordinary().address, networks: [net.key] })).rejects.toThrow(/can't change/);
  });

  it("asks the traveler to approve again when nobody paid in time", async () => {
    const d = await connected();
    await d.carrier.approve("accept", d.traveler);
    const before = (await d.shopper.ok()).dealId;
    await pass(2 * DAY);
    await staySignedIn();
    const v = await d.carrier.ok();
    expect(v).toMatchObject({ state: "traveler", steps: ["accept"] });
    expect(v.dealId).not.toBe(before);
  });

  it("pays once, even when the button is pressed twice", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 800_000_000n);
    await d.carrier.approve("accept", d.traveler);
    const r = await Promise.allSettled([d.shopper.approve("pay", d.buyer), d.shopper.approve("pay", d.buyer)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    // The second press stops at MNBR; it doesn't rely on the lockbox to refuse it.
    expect(String((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/changed while|isn't available/);
    expect(await usdcOf(d.buyer.address)).toBe(409_000_000n);
    expect(await state(d)).toBe("securing");
  });

  it("doesn't let an assistant cancel a deal whose money is locked", async () => {
    const d = await funded();
    for (const who of [d.ama, d.kofi]) expect((await who.raw("cancel", { what: "offer", id: d.id })).text).toMatch(/already locked/);
    expect(await state(d)).toBe("funded");
  });

  it("frees a payment that never arrived, and only after it can't arrive", async () => {
    const d = await connected();
    await d.carrier.approve("accept", d.traveler);
    const until = new Date(Date.now() + 20 * 60_000);
    await h.prisma.pluginDeal.update({ where: { offerId: d.id }, data: { state: "sending", sendingUntil: until } });
    await h.app.settleDue();
    expect(await state(d)).toBe("sending");
    await pass(25 * 60);
    await h.app.settleDue();
    // Time is up, but a payment could still be in the blocks that aren't final.
    expect(await state(d)).toBe("sending");
    await final();
    expect(await state(d)).toBe("buyer");
  });

  it("notices a payment that landed while MNBR was down", async () => {
    const d = await funded();
    await h.prisma.pluginDeal.update({ where: { offerId: d.id }, data: { state: "sending", sendingUntil: new Date(Date.now() + 60_000), deadline: null } });
    await h.app.settleDue();
    expect(await state(d)).toBe("funded");
  });

  it("offers and accepts only the step that is due", async () => {
    const d = await connected();
    const until = String(Math.floor(Date.now() / 1000) + 600);
    const { dealId } = await d.carrier.ok();
    for (const [who, step] of [[d.shopper, "accept"], [d.shopper, "pay"], [d.carrier, "claim"], [d.carrier, "cancel"], [d.carrier, "pay"]] as const) {
      expect((await who.api("/prepare", { step })).body.error).toMatch(/isn't available/);
      expect((await who.api("/submit", { step, dealId, until, signature: `0x${"11".repeat(65)}` })).body.error).toMatch(/isn't available/);
    }
    expect((await d.carrier.api("/prepare", { step: "payTraveler" })).body.error).toMatch(/doesn't exist/);
  });

  it("refuses old approvals, and ones that would stay usable too long", async () => {
    const d = await connected();
    const ask = await d.carrier.ok("/prepare", { step: "accept" });
    const signature = await d.traveler.sign(ask.typedData);
    for (const until of [Math.floor(Date.now() / 1000) - 5, Math.floor(Date.now() / 1000) + 2 * HOUR]) {
      expect((await d.carrier.api("/submit", { step: "accept", dealId: ask.dealId, until: String(until), signature })).body.error).toMatch(/ran out of time/);
    }
  });

  it("keeps the traveler's approval when a wallet reconnects unchanged", async () => {
    const d = await connected();
    await d.carrier.approve("accept", d.traveler);
    await d.shopper.ok("/wallet", { address: d.buyer.address, networks: [net.key] });
    expect(await state(d)).toBe("buyer");
  });

  it("asks for a payment only from a wallet that can cover it", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 390_999_999n);
    await d.carrier.approve("accept", d.traveler);
    expect((await d.shopper.ok()).short).toBe("$0.01");
    expect((await d.shopper.api("/prepare", { step: "pay" })).body.error).toMatch(/enough test USDC/);
  });

  it("won't start a payment once the delivery date has passed", async () => {
    const d = await agreed();
    await h.prisma.pluginOffer.update({ where: { id: d.id }, data: { deliverBy: new Date(Date.now() - 2 * DAY * 1000) } });
    await d.shopper.ok("/wallet", { address: d.buyer.address, networks: [net.key] });
    await expect(d.carrier.ok("/wallet", { address: d.traveler.address, networks: [net.key] })).rejects.toThrow(/date has passed/);
  });

  it("isn't taken back a step by a network node that lags behind", async () => {
    const d = await funded();
    await h.prisma.pluginDeal.update({ where: { offerId: d.id }, data: { state: "claimed", updatedAt: new Date(Date.now() + HOUR * 1000) } });
    expect((await d.shopper.ok()).state).toBe("claimed");
  });

  it("sends its transactions one at a time", async () => {
    const wallets = await Promise.all([1, 2, 3].map(() => coinbase("1")()));
    const typed = JSON.stringify({ domain: { name: "t" }, types: { T: [{ name: "a", type: "uint256" }] }, primaryType: "T", message: { a: 1 } });
    const hash = hashTypedData(unpack(typed));
    await Promise.all(wallets.map(async (w) => chain.checkSignature(w.address, hash, await w.sign(typed), async () => {})));
    for (const w of wallets) expect(await node.getCode({ address: w.address })).toBeTruthy();
  });

  it("won't let a wallet burn MNBR's network fees", async () => {
    // Says yes to every signature, after a very long loop.
    const greedy: Signer = { address: "0x2222222222222222222222222222222222222222", sign: async () => `0x${"12".repeat(65)}` };
    await node.setCode({ address: greedy.address, bytecode: "0x620300005b600190038060045750631626ba7e60e01b60005260206000f3" });
    const d = await connected(undefined, greedy);
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", greedy);
    await expect(d.shopper.approve("pay", d.buyer)).rejects.toThrow(/too much network power/);
    expect(await state(d)).toBe("buyer");
  });

  it("forgets the payment details of a deal that is called off", async () => {
    const d = await connected();
    await d.kofi.call("cancel", { what: "offer", id: d.id });
    expect(await h.prisma.pluginDeal.count()).toBe(0);
    expect((await d.shopper.api()).body.error).toMatch(/isn't agreed/);
  });

  it("warns before Coinbase charges to set a wallet up here", async () => {
    upgraded.clear();
    homeUp = true;
    const expected = net.coinbaseUpgrade ? "fee" : "unsupported";
    const d = await connected();
    expect((await d.carrier.ok()).walletSetup).toBe(null);
    // An ordinary Coinbase smart wallet: MNBR sets those up, so there is no fee.
    smart.add(d.traveler.address.toLowerCase());
    expect((await d.carrier.ok()).walletSetup).toBe(null);
    for (const w of [d.buyer, d.traveler]) upgraded.add(w.address.toLowerCase());
    expect((await d.carrier.ok()).walletSetup).toBe(expected);
    // Nothing to sign yet, so nothing to warn about.
    expect((await d.shopper.ok()).walletSetup).toBe(null);
    homeUp = false;
    expect(await d.carrier.ok()).toMatchObject({ walletSetup: null, steps: ["accept"] });
    homeUp = true;
    await node.setBalance({ address: d.traveler.address, value: 4_000_000_000_000n });
    expect((await d.carrier.ok()).walletSetup).toBe(expected);
    await node.setBalance({ address: d.traveler.address, value: 5_000_000_000_000n });
    expect((await d.carrier.ok()).walletSetup).toBe(net.coinbaseUpgrade ? null : "unsupported");
    await node.setBalance({ address: d.traveler.address, value: 0n });
    await node.setCode({ address: d.traveler.address, bytecode: "0xef01007702cb554e6bfb442cb743a7df23154544a7176c" });
    expect((await d.carrier.ok()).walletSetup).toBe(null);
  });

  const choose = (who: Deal["shopper"], by: Signer, ...networks: string[]) => who.api("/wallet", { address: by.address, networks });

  it("puts the deal on a network both people chose", async () => {
    const d = await agreed();
    await choose(d.shopper, d.buyer, net.key, other.key);
    expect(await d.shopper.ok()).toMatchObject({ network: null, noSharedNetwork: false, myNetworks: NETWORKS.filter((n) => n === net || n === other).map((n) => n.key) });
    await choose(d.carrier, d.traveler, third.key, net.key);
    const v = await d.carrier.ok();
    expect(v).toMatchObject({ state: "traveler", network: { fullName: net.fullName, chainId: net.chain.id } });
    expect(v.agreement).toContain(`Network: ${net.fullName}, number ${net.chain.id}`);
    expect(v.agreement).toContain(LOCKBOX);
    const ask = JSON.parse((await d.carrier.ok("/prepare", { step: "accept" })).typedData);
    expect([Number(ask.domain.chainId), ask.domain.verifyingContract]).toEqual([net.chain.id, LOCKBOX]);
    expect((await d.kofi.call("my_mnbr")).agreedDeals[0].network).toContain(net.fullName);
  });

  it("prefers Base when people share several", async () => {
    const d = await agreed();
    for (const [who, by] of [[d.shopper, d.buyer], [d.carrier, d.traveler]] as const) await choose(who, by, "avalanche", "ethereum", "base");
    expect((await d.shopper.ok()).network.name).toBe("Base");
  });

  it("says so when people share no network, and carries on once they do", async () => {
    const d = await agreed();
    await choose(d.shopper, d.buyer, net.key);
    await choose(d.carrier, d.traveler, other.key);
    expect(await d.shopper.ok()).toMatchObject({ state: "wallets", noSharedNetwork: true, network: null, steps: [], theirNetworks: [other.name] });
    expect((await d.carrier.api("/prepare", { step: "accept" })).body.error).toMatch(/isn't available/);
    await choose(d.carrier, d.traveler, other.key, net.key);
    expect(await d.carrier.ok()).toMatchObject({ state: "traveler", noSharedNetwork: false, network: { name: net.name } });
  });

  it("keeps an approval when a network is added, and drops it when the network changes", async () => {
    const d = await agreed();
    await choose(d.shopper, d.buyer, net.key);
    await choose(d.carrier, d.traveler, net.key, other.key);
    await d.carrier.approve("accept", d.traveler);
    const { dealId } = await d.shopper.ok();
    await choose(d.shopper, d.buyer, net.key, other.key);
    expect(await d.shopper.ok()).toMatchObject({ dealId, state: "buyer", network: { name: net.name } });
    await choose(d.shopper, d.buyer, other.key);
    const moved = await d.shopper.ok();
    expect(moved).toMatchObject({ state: "traveler", network: { name: other.name } });
    expect(moved.dealId).not.toBe(dealId);
    await choose(d.shopper, d.buyer, third.key);
    expect(await h.prisma.pluginDeal.findUniqueOrThrow({ where: { offerId: d.id } })).toMatchObject({ state: "wallets", dealId: null, travelerSignature: null, network: null, terms: null });
  });

  it("only offers the test networks it knows, and fixes the choice once paid", async () => {
    const d = await agreed();
    for (const networks of [[], ["solana"], ["mainnet", net.key], [String(net.chain.id)]]) expect((await choose(d.shopper, d.buyer, ...networks)).body.error).toMatch(/at least one/);
    expect((await d.shopper.api("/wallet", { address: d.buyer.address })).status).toBe(400);
    const paid = await funded();
    expect((await choose(paid.shopper, paid.buyer, net.key, other.key)).body.error).toMatch(/can't change/);
  });

  it("refuses an approval made for another network or lockbox", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    const elsewhere = (by: Signer, domain: object): Signer => ({ ...by, sign: (t) => { const x = JSON.parse(t); return by.sign(JSON.stringify({ ...x, domain: { ...x.domain, ...domain } })); } });
    await expect(d.carrier.approve("accept", elsewhere(d.traveler, { chainId: other.chain.id }))).rejects.toThrow(/doesn't match/);
    await expect(d.carrier.approve("accept", elsewhere(d.traveler, { verifyingContract: treasury }))).rejects.toThrow(/doesn't match/);
    await d.carrier.approve("accept", d.traveler);
    await expect(d.shopper.approve("pay", elsewhere(d.buyer, { chainId: other.chain.id }))).rejects.toThrow(/doesn't match/);
    expect(await locked()).toBe(0n);
  });

  it("doesn't tell the traveler to buy until the payment is final", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    await d.shopper.approve("pay", d.buyer);
    expect(await d.carrier.ok()).toMatchObject({ state: "securing", steps: [], lastTx: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect((await d.kofi.call("my_mnbr")).agreedDeals[0].payment).toMatch(/Don't buy/);
    expect((await d.kofi.raw("cancel", { what: "offer", id: d.id })).text).toMatch(/already locked/);
    await final();
    expect(await d.carrier.ok()).toMatchObject({ state: "funded", steps: ["cancel"] });
  });

  it("lets the buyer pay again if the network undoes the payment", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    const before = await node.snapshot();
    await d.shopper.approve("pay", d.buyer);
    expect(await state(d)).toBe("securing");
    await node.revert({ id: before });
    expect(await usdcOf(d.buyer.address)).toBe(391_000_000n);
    await pass(25 * 60);
    await final();
    await final();
    expect(await state(d)).toBe("buyer");
    await d.shopper.approve("pay", d.buyer);
    await final();
    expect(await state(d)).toBe("funded");
    expect(await usdcOf(d.buyer.address)).toBe(0n);
  });

  it("doesn't start a payment when fees are too high, but still protects people who paid", async () => {
    const paid = await funded();
    const dear = async () => { await node.setNextBlockBaseFeePerGas({ baseFeePerGas: net.maxFee / 60_000n }); await node.mine({ blocks: 1 }); };
    await node.setBalance({ address: privateKeyToAccount(relayerKey).address, value: parseEther("1000") });
    await dear();
    await paid.shopper.approve("confirm", paid.buyer);
    await dear();
    await paid.shopper.approve("report", paid.buyer);
    expect(await state(paid)).toBe("disputed");
    await h.reset();
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    await dear();
    await expect(d.shopper.approve("pay", d.buyer)).rejects.toThrow(/too high right now/);
    expect(await state(d)).toBe("buyer");
  });

  it("doesn't start a payment it may not be able to finish", async () => {
    const d = await connected();
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    const { baseFeePerGas } = await node.getBlock();
    await node.setBalance({ address: privateKeyToAccount(relayerKey).address, value: (baseFeePerGas! + (await node.estimateMaxPriorityFeePerGas())) * 700_000n });
    await expect(d.shopper.approve("pay", d.buyer)).rejects.toThrow(/can't start new payments/);
    expect(await state(d)).toBe("buyer");
  });

  it("keeps other networks working when one is down", async () => {
    const stuck = await agreed();
    await choose(stuck.shopper, stuck.buyer, other.key);
    await choose(stuck.carrier, stuck.traveler, other.key);
    expect((await stuck.carrier.api("/prepare", { step: "accept" })).body.error).toBe(`${other.name} can't be reached right now. Nothing was sent. Try again in a few minutes.`);
    await h.prisma.pluginDeal.update({ where: { offerId: stuck.id }, data: { state: "confirmed", deadline: new Date(Date.now() - 1000) } });
    expect(await stuck.carrier.ok()).toMatchObject({ state: "confirmed", reachable: false });

    const offer = await stuck.ama.call("add_request", { ...LAPTOP, item: "Phone" });
    const trip = await stuck.kofi.call("add_trip", TRIP);
    const { offerId: id } = await stuck.ama.call("make_offer", { requestId: offer.requestId, tripId: trip.tripId, ...terms });
    await stuck.kofi.call("answer_offer", { offerId: id, answer: "accept", totalUsd: 391 });
    const d = { ...stuck, id, buyer: ordinary(), traveler: ordinary(), shopper: await browser("ama@example.test", id), carrier: await browser("kofi@example.test", id) };
    await choose(d.shopper, d.buyer, net.key);
    await choose(d.carrier, d.traveler, net.key);
    await giveUsdc(d.buyer.address, 391_000_000n);
    await d.carrier.approve("accept", d.traveler);
    await d.shopper.approve("pay", d.buyer);
    await final();
    await d.shopper.approve("confirm", d.buyer);
    await pass(2 * DAY + 60);
    await h.app.settleDue();
    expect(await usdcOf(d.traveler.address)).toBe(340_000_000n);
    expect(await state(stuck)).toBe("confirmed");
  });

  it("explains a wallet that exists on another network but not this one", async () => {
    const d = await connected();
    homeUp = true;
    smart.add(d.traveler.address.toLowerCase());
    await expect(d.carrier.approve("accept", ordinary())).rejects.toThrow(new RegExp(`set up on .*${other.name}.* but not on ${net.name}`));
  });

  it("limits how many new wallets MNBR pays to set up", async () => {
    const d = await connected(undefined, await coinbase("1.1")());
    await h.prisma.pluginDeal.update({ where: { offerId: d.id }, data: { walletSetups: 5 } });
    await expect(d.carrier.approve("accept", d.traveler)).rejects.toThrow(/Too many new wallets/);
    await h.prisma.pluginDeal.update({ where: { offerId: d.id }, data: { walletSetups: 4 } });
    await d.carrier.approve("accept", d.traveler);
  });

  it("refuses a deal bigger than the lockbox takes", async () => {
    const d = await agreed();
    await h.prisma.pluginOffer.update({ where: { id: d.id }, data: { itemCostCents: 50_000, totalCents: 59_100 } });
    await choose(d.shopper, d.buyer, net.key);
    await choose(d.carrier, d.traveler, net.key);
    expect((await d.carrier.api("/prepare", { step: "accept" })).body.error).toMatch(/up to \$500\.00/);
  });

  it("refuses to run with settings for the wrong network or lockbox", async () => {
    const c = { rpcUrl: fork!, treasury, arbitrator: arbitrator.address, relayerKey };
    await expect(createChain({ ...c, network: other.key, lockbox: LOCKBOX }).ready()).rejects.toThrow(WrongSettings);
    await expect(createChain({ ...c, network: net.key, lockbox: treasury }).ready()).rejects.toThrow(/no lockbox/);
    const wrongToken: Address = "0x3333333333333333333333333333333333333333";
    const code = (await node.getCode({ address: LOCKBOX }))!.toLowerCase();
    await node.setCode({ address: wrongToken, bytecode: code.replaceAll(net.usdc.slice(2).toLowerCase(), treasury.slice(2).toLowerCase()) as Hex });
    await expect(createChain({ ...c, network: net.key, lockbox: wrongToken }).ready()).rejects.toThrow(/Circle's test USDC/);
    expect(() => createChain({ ...c, network: "mainnet" as NetworkKey, lockbox: LOCKBOX })).toThrow(/isn't a network/);
  });

  it("ends a browser session when its time is up", async () => {
    const d = await agreed();
    await h.prisma.pluginToken.updateMany({ where: { kind: "web" }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await d.shopper.api()).status).toBe(401);
  });

  it("keeps deals private and other sites out", async () => {
    const d = await agreed();
    await h.connect("eve@example.test", "Eve");
    const eve = await browser("eve@example.test", d.id);
    expect(await eve.api()).toMatchObject({ status: 400, body: { error: expect.stringMatching(/isn't yours/) } });
    expect((await eve.api("/wallet", { address: ordinary().address, networks: [net.key] })).status).toBe(400);
    expect((await d.shopper.api("/wallet", { address: ordinary().address, networks: [net.key] }, "https://evil.example")).status).toBe(403);
    expect((await fetch(`${h.origin}/api/deal/${d.id}`)).status).toBe(401);
    // An assistant's token isn't a browser session.
    const token = (d.ama.saved as any).tokens.access_token;
    expect((await fetch(`${h.origin}/api/deal/${d.id}`, { headers: { cookie: `mnbr_session=${token}` } })).status).toBe(401);
    // And a browser session isn't an assistant's token.
    const session = d.shopper.cookie.split("=")[1]!;
    expect((await fetch(`${h.origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${session}` } })).status).toBe(401);
    await fetch(`${h.origin}/signout`, { method: "POST", headers: { cookie: d.shopper.cookie, origin: h.origin } });
    expect((await d.shopper.api()).status).toBe(401);
  });

  it("only signs in people who already use MNBR", async () => {
    const d = await agreed();
    const page = await h.open(`${h.origin}/deal/${d.id}`);
    await h.post("email", { flow: page.flow, email: "new@example.test" }, page.cookie);
    const r = await h.post("code", { flow: page.flow, code: h.codes.get("new@example.test")! }, page.cookie);
    expect(r.status).toBe(400);
    expect(r.headers.getSetCookie().some((c) => c.startsWith("mnbr_session="))).toBe(false);
    expect(await h.prisma.pluginUser.count()).toBe(2);
  });

  it("refuses wallets that would break the deal", async () => {
    const d = await agreed();
    for (const address of [LOCKBOX, ...NETWORKS.map((n) => n.usdc), treasury, arbitrator.address, "0x0000000000000000000000000000000000000000", "nonsense"]) {
      expect((await d.shopper.api("/wallet", { address, networks: [net.key] })).status).toBe(400);
    }
    await d.shopper.ok("/wallet", { address: d.buyer.address, networks: [net.key] });
    await expect(d.carrier.ok("/wallet", { address: d.buyer.address, networks: [net.key] })).rejects.toThrow(/other person/);
  });

  it("has both people sign the terms they were shown", async () => {
    const d = await connected();
    const v = await d.carrier.ok();
    expect(v.agreement).toContain("Item price $300.00 + traveler's fee $40.00 + MNBR fee $51.00 = $391.00");
    const { message } = JSON.parse((await d.carrier.ok("/prepare", { step: "accept" })).typedData);
    expect(message.termsHash).toBe(keccak256(new TextEncoder().encode(v.agreement)));
    expect(BigInt(message.travelerAmount)).toBe(340_000_000n);
    expect(BigInt(message.fee)).toBe(51_000_000n);
  });
});
