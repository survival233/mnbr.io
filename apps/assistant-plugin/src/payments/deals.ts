/**
 * Paying for an agreed deal. Each person approves in a wallet they already own; MNBR only
 * passes the approvals to the lockbox. The chain is the truth: our copy never overrules it.
 *
 *   both connect a wallet and say which networks they use → the deal gets one they share
 *   → traveler signs the deal → buyer signs the payment → the network makes it final → locked
 *   → delivered / confirmed / reported → paid or refunded by the lockbox's rules
 *
 * A deal is paid, settled and refunded on that one network. Nothing here moves money between
 * networks. This folder knows nothing about trips or requests: it gets the agreed terms.
 */
import { randomBytes } from "node:crypto";
import { prisma, type PluginDeal, type Prisma } from "@manebra/db";
import {
  actionTypedData, centsToUsdc, dealTypedData, LOCKBOX_ACTIONS, lockboxDealId, paymentTypedData, type LockboxDeal,
} from "@manebra/settlement";
import { formatUsd } from "@manebra/shared";
import { getAddress, getTypesForEIP712Domain, hashTypedData, isAddressEqual, isHex, keccak256, serializeTypedData, toHex, type Address, type Hex } from "viem";
import { addDays, fromDay, Refused } from "../common";
import { isUnreachable, type Chain, type OnChainDeal, type Sent } from "./chain";
import { networkFor, NETWORKS, type Network } from "./networks";
import { UNPAID } from "./status";

type Tx = Prisma.TransactionClient;
export type Step = "accept" | "pay" | "confirm" | "report" | "claim" | "cancel";
type State = "wallets" | "traveler" | "buyer" | "sending" | "securing" | "paying" | "refunding" | OnChainDeal["state"];

/** What two people agreed, as whoever runs the marketplace tells it. */
export type AgreedDeal = {
  id: string; buyer: { id: string; name: string }; traveler: { id: string; name: string };
  item: string; link: string | null; from: string; to: string; departs: Date; deliverTo: string; deliverBy: Date;
  itemCostCents: number; travelerFeeCents: number; mnbrFeeCents: number; totalCents: number;
  /** Still going, so it can be paid. */ open: boolean;
};
export interface Agreements {
  /** Do `work` while nobody can change or cancel this deal. Refuses anyone who isn't part of it. */
  hold<T>(userId: string, dealId: string, work: (tx: Tx, deal: AgreedDeal) => Promise<T>): Promise<T>;
  /** The money has reached its owner for good. */
  finished(tx: Tx, dealId: string, outcome: "paid" | "refunded"): Promise<void>;
}

const HOUR = 3600;
const DAY = 24 * HOUR;
const FUND_WITHIN = 2 * DAY;
/** Room after the promised date for the traveler to say it was delivered, before an automatic refund. */
const CLAIM_GRACE_DAYS = 3;
const PROBLEM_WINDOW = 2 * DAY;
const SILENCE_WINDOW = 7 * DAY;
const RULING_WINDOW = 7 * DAY;
/** How long one approval stays usable. */
const APPROVAL_TTL = 20 * 60;
/** New wallets MNBR pays to set up per deal. Two are normal; the rest allow for changing one's mind. */
const MAX_WALLET_SETUPS = 5;

const LOCKED = ["funded", "claimed", "confirmed", "disputed"];
/** Waiting for the network. */
const MOVING = ["sending", "securing", "paying", "refunding"];
const RANK: Record<string, number> = { funded: 1, claimed: 2, confirmed: 3, disputed: 4, paying: 5, refunding: 5 };
const nowS = () => Math.floor(Date.now() / 1000);

const typedJson = (t: any) => serializeTypedData({ ...t, types: { EIP712Domain: getTypesForEIP712Domain({ domain: t.domain }), ...t.types } });
const saveTerms = (d: LockboxDeal) => JSON.parse(JSON.stringify(d, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
function loadTerms(json: unknown): LockboxDeal {
  const t = json as Record<string, string>;
  const big = Object.fromEntries(["travelerAmount", "fee", "fundBy", "claimFrom", "deliverBy", "salt"].map((k) => [k, BigInt(t[k]!)]));
  return { ...t, ...big } as unknown as LockboxDeal;
}
const line = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : e);

type Loaded = { agreed: AgreedDeal; deal: PluginDeal; role: "buyer" | "traveler" };

/**
 * Where the deal stands, given the chain now and at its last block that can't be undone.
 * Null: no change. The traveler may only rely on the money once it is final, so "funded",
 * "paid" and "refunded" wait for that.
 */
export function nextState(
  deal: Pick<PluginDeal, "state" | "sendingUntil" | "updatedAt">, seen: { latest: OnChainDeal; final: OnChainDeal; finalTime: Date },
): { state: State; deadline: Date | null } | null {
  const { latest, final, finalTime } = seen;
  const to = (state: State, deadline: Date | null = null) => (state === deal.state ? null : { state, deadline });
  /** The last final block is newer than our last change, so if it isn't there, it didn't happen. */
  const undone = finalTime.getTime() > deal.updatedAt.getTime() + 60_000;
  if (final.state === "paid" || final.state === "refunded") return to(final.state);
  if (deal.state === "sending" || deal.state === "securing") {
    if (final.state === "none") {
      if (latest.state !== "none") return to("securing");
      // Once a final block is past the approval's end and shows no payment, none can ever arrive.
      return finalTime.getTime() > deal.sendingUntil!.getTime() + 60_000 ? to("buyer") : undone ? to("sending") : null;
    }
  } else if (latest.state === "none") {
    return undone && final.state === "none" ? to("sending") : null;
  }
  const best = latest.state === "none" ? final : latest;
  const state = best.state === "paid" ? "paying" : best.state === "refunded" ? "refunding" : best.state;
  // A slow node can't take a deal back a step. Only the network undoing one can.
  if ((RANK[state] ?? 0) < (RANK[deal.state] ?? 0) && !undone) return null;
  return to(state, best.deadline);
}

export function createDeals(chains: Chain[], agreements: Agreements) {
  const offered: Network[] = NETWORKS.filter((n) => chains.some((c) => c.network.key === n.key));
  function chainOf(deal: Pick<PluginDeal, "network">): Chain {
    const chain = chains.find((c) => c.network.key === deal.network);
    if (!chain) throw new Refused(`MNBR isn't connected to ${deal.network ? networkFor(deal.network).name : "that network"} right now. Any money already locked stays safe in the lockbox.`);
    return chain;
  }
  /** Say which network is down. Never wrap sending money in this: there, no answer doesn't mean nothing happened. */
  const reach = <T>(chain: Chain, work: Promise<T>): Promise<T> =>
    work.catch((e) => {
      if (!isUnreachable(e)) throw e;
      console.error(`[mnbr-plugin] ${chain.network.fullName} can't be reached:`, line(e));
      throw new Refused(`${chain.network.name} can't be reached right now. Nothing was sent. Try again in a few minutes.`);
    });

  /** One change at a time per deal. */
  const change = <T>(userId: string, offerId: string, work: (tx: Tx, d: Loaded) => Promise<T>): Promise<T> =>
    agreements.hold(userId, offerId, async (tx, agreed) =>
      work(tx, { agreed, deal: await tx.pluginDeal.upsert({ where: { offerId }, create: { offerId }, update: {} }), role: agreed.buyer.id === userId ? "buyer" : "traveler" }));

  function agreementText(a: AgreedDeal, chain: Chain, lastClaim: Date): string {
    return [
      `MNBR deal ${a.id}`,
      `Item: ${a.item}`,
      ...(a.link ? [`Link: ${a.link}`] : []),
      `Item price ${formatUsd(a.itemCostCents)} + traveler's fee ${formatUsd(a.travelerFeeCents)} + MNBR fee ${formatUsd(a.mnbrFeeCents)} = ${formatUsd(a.totalCents)}, paid in USDC`,
      `Network: ${chain.network.fullName}, number ${chain.network.chain.id}. The payment, the payout and any refund all happen on this network`,
      `Lockbox: ${chain.lockbox}`,
      `Trip: ${a.from} to ${a.to}, leaving ${fromDay(a.departs)}`,
      `Deliver to ${a.deliverTo} by ${fromDay(a.deliverBy)}`,
      `If the buyer confirms: the traveler is paid 48 hours later unless the buyer reports a problem`,
      `If the traveler says it was delivered (from ${fromDay(a.deliverBy)}) and the buyer says nothing for 7 days: the traveler is paid`,
      `If nobody says it was delivered by the end of ${fromDay(lastClaim)} (UTC): the buyer is refunded`,
      `If the buyer reports a problem: the arbitrator ${chain.arbitrator} decides within 7 days`,
      `If the arbitrator doesn't decide: the traveler is paid if the buyer had confirmed, otherwise the buyer is refunded`,
      `The traveler can cancel at any time before the deal ends, which refunds the buyer`,
    ].join("\n");
  }

  /** Fix the terms both people will sign. Any change makes a new deal id, so old approvals are useless. */
  function draft(a: AgreedDeal, chain: Chain, buyer: Address, traveler: Address) {
    const promised = Math.floor(a.deliverBy.getTime() / 1000);
    const lastClaim = addDays(a.deliverBy, CLAIM_GRACE_DAYS);
    const deliverBy = Math.floor(lastClaim.getTime() / 1000) + DAY - 1;
    if (promised + DAY <= nowS()) throw new Refused("The delivery date has passed. Cancel this deal and agree a new date.");
    const agreement = agreementText(a, chain, lastClaim);
    const terms: LockboxDeal = {
      buyer, traveler, arbitrator: chain.arbitrator, feeRecipient: chain.treasury,
      travelerAmount: centsToUsdc(a.itemCostCents + a.travelerFeeCents), fee: centsToUsdc(a.mnbrFeeCents),
      fundBy: BigInt(Math.min(nowS() + FUND_WITHIN, promised + DAY)), claimFrom: BigInt(promised), deliverBy: BigInt(deliverBy),
      problemWindow: PROBLEM_WINDOW, silenceWindow: SILENCE_WINDOW, rulingWindow: RULING_WINDOW,
      termsHash: keccak256(toHex(agreement)), salt: BigInt(toHex(randomBytes(32))),
    };
    return {
      network: chain.network.key as string | null, agreement: agreement as string | null, terms: saveTerms(terms),
      dealId: lockboxDealId(chain.network.chain.id, chain.lockbox, terms) as string | null, travelerSignature: null, lastTx: null, state: "traveler",
    };
  }

  /** The time to pay ran out before anyone paid: same deal, fresh deadline, and the traveler signs again. */
  const wentStale = (deal: PluginDeal) =>
    (deal.state === "traveler" || deal.state === "buyer") && Number(loadTerms(deal.terms).fundBy) < nowS() + APPROVAL_TTL + 60;

  async function current(tx: Tx, d: Loaded): Promise<PluginDeal> {
    if (!wentStale(d.deal)) return d.deal;
    return tx.pluginDeal.update({
      where: { offerId: d.agreed.id }, data: draft(d.agreed, chainOf(d.deal), d.deal.buyerWallet as Address, d.deal.travelerWallet as Address),
    });
  }

  /** Networks both people can use, best first. */
  const shared = (deal: Pick<PluginDeal, "buyerNetworks" | "travelerNetworks">) =>
    offered.filter((n) => deal.buyerNetworks.includes(n.key) && deal.travelerNetworks.includes(n.key));

  async function connectWallet(userId: string, offerId: string, a: { address: string; networks: string[] }) {
    let address: Address;
    try {
      address = getAddress(a.address);
    } catch {
      throw new Refused("That isn't a wallet address.");
    }
    if (chains.some((c) => c.isReserved(address)) || /^0x0{40}$/.test(address)) throw new Refused("That wallet can't be used here.");
    const networks = offered.map((n) => n.key as string).filter((k) => a.networks.includes(k));
    if (!networks.length || networks.length !== new Set(a.networks).size) throw new Refused("Choose at least one of the networks shown.");
    await change(userId, offerId, async (tx, d) => {
      const [mine, myNetworks] = d.role === "buyer" ? (["buyerWallet", "buyerNetworks"] as const) : (["travelerWallet", "travelerNetworks"] as const);
      if (d.deal[mine] === address && String(d.deal[myNetworks]) === String(networks)) return;
      if (!UNPAID.includes(d.deal.state)) throw new Refused("This deal is already being paid, so its wallets and network can't change.");
      const other = d.role === "buyer" ? d.deal.travelerWallet : d.deal.buyerWallet;
      if (other && isAddressEqual(other as Address, address)) throw new Refused("The other person is already using that wallet. Use your own.");
      const now = { ...d.deal, [mine]: address, [myNetworks]: networks };
      const choice = { [mine]: address, [myNetworks]: networks };
      const both = shared(now);
      let rest: object = {};
      if (other && !both.length) {
        // Nothing in common, so nothing to approve. Old approvals must not survive.
        rest = { network: null, dealId: null, terms: null, agreement: null, travelerSignature: null, state: "wallets" };
      } else if (other) {
        // Keep the network they already have, so adding another doesn't undo an approval.
        const key = (both.find((n) => n.key === d.deal.network) ?? both[0]!).key;
        if (d.deal[mine] !== address || key !== d.deal.network) rest = draft(d.agreed, chainOf({ network: key }), now.buyerWallet as Address, now.travelerWallet as Address);
      }
      await tx.pluginDeal.update({ where: { offerId }, data: { ...choice, ...rest } });
    });
  }

  /** Who may take which step, and when. The lockbox checks all of this again. */
  function stepsFor(role: Loaded["role"], deal: PluginDeal): Step[] {
    const s = deal.state as State;
    const inTime = !deal.deadline || deal.deadline.getTime() > Date.now();
    if (role === "traveler") {
      if (s === "traveler") return ["accept"];
      const canClaim = s === "funded" && inTime && Number(loadTerms(deal.terms).claimFrom) <= nowS();
      return LOCKED.includes(s) ? [...(canClaim ? (["claim"] as const) : []), "cancel"] : [];
    }
    if (s === "buyer") return ["pay"];
    if (!inTime) return [];
    if (s === "funded") return ["confirm"];
    if (s === "claimed") return ["confirm", "report"];
    return s === "confirmed" ? ["report"] : [];
  }

  const typedFor = (chain: Chain, deal: PluginDeal, step: Step, until: bigint) => {
    const { chain: { id }, usdc, usdcName } = chain.network;
    const terms = loadTerms(deal.terms);
    if (step === "accept") return dealTypedData(id, chain.lockbox, terms);
    if (step === "pay") return paymentTypedData(id, chain.lockbox, usdc, usdcName, terms, until);
    return actionTypedData(id, chain.lockbox, deal.dealId as Hex, step, until);
  };

  /** Before asking anyone to sign: is the network up, does the lockbox take this much, is the money there? */
  async function assertPossible(chain: Chain, deal: PluginDeal, step: Step) {
    const { limit } = await chain.ready();
    if (step !== "accept" && step !== "pay") return;
    const { buyer, travelerAmount, fee } = loadTerms(deal.terms);
    const total = travelerAmount + fee;
    if (total > limit) throw new Refused(`This deal is too big. The test lockbox takes up to ${formatUsd(Number(limit / 10_000n))}.`);
    if (step === "pay" && (await chain.balance(buyer)) < total) throw new Refused(`Your wallet doesn't have enough test USDC on ${chain.network.fullName} for this deal yet.`);
  }

  /** What the wallet should show the person for this step. */
  async function prepare(userId: string, offerId: string, step: Step) {
    await refresh(offerId).catch(() => {}); // If the network is down, the check below says so.
    const { deal, role } = await change(userId, offerId, async (tx, d) => ({ deal: await current(tx, d), role: d.role }));
    if (!stepsFor(role, deal).includes(step)) throw new Refused("That step isn't available right now. Reload the page.");
    const chain = chainOf(deal);
    await reach(chain, assertPossible(chain, deal, step));
    const until = BigInt(nowS() + APPROVAL_TTL);
    return {
      wallet: role === "buyer" ? deal.buyerWallet : deal.travelerWallet,
      chainId: chain.network.chain.id, dealId: deal.dealId, until: until.toString(), typedData: typedJson(typedFor(chain, deal, step, until)),
    };
  }

  async function submit(userId: string, offerId: string, a: { step: Step; dealId: string; until: string; signature: string }) {
    if (!isHex(a.signature) || a.signature.length > 20_000 || !/^\d{1,12}$/.test(a.until)) throw new Refused("That approval can't be read. Try again.");
    const until = BigInt(a.until);
    if (until <= BigInt(nowS()) || until > BigInt(nowS() + APPROVAL_TTL + 60)) throw new Refused("That approval ran out of time. Try again.");
    const { deal, role } = await change(userId, offerId, async (_tx, d) => ({ deal: d.deal, role: d.role }));
    // The terms may have been redrafted while the wallet was open.
    if (deal.dealId !== a.dealId) throw new Refused("This deal changed while you were approving. Reload the page and check it again.");
    if (!stepsFor(role, deal).includes(a.step)) throw new Refused("That step isn't available right now. Reload the page.");
    const chain = chainOf(deal);
    const wallet = (role === "buyer" ? deal.buyerWallet : deal.travelerWallet) as Address;
    await reach(chain, assertPossible(chain, deal, a.step));
    const signature = await reach(chain, check(chain, deal, wallet, hashTypedData(typedFor(chain, deal, a.step, until) as any), a.signature));

    if (a.step === "accept") {
      const { count } = await prisma.pluginDeal.updateMany({
        where: { offerId, dealId: deal.dealId, state: "traveler" }, data: { travelerSignature: signature, state: "buyer" },
      });
      if (count !== 1) throw new Refused("This deal changed while you were approving. Reload the page and check it again.");
      return;
    }
    if (a.step === "pay") return pay(userId, offerId, chain, deal, until, signature);
    await refresh(offerId, await chain.act(deal.dealId as Hex, LOCKBOX_ACTIONS[a.step], until, signature));
  }

  /** This also proves the wallet works on this network, so a payout or refund can't go somewhere its owner can't use. */
  async function check(chain: Chain, deal: PluginDeal, wallet: Address, hash: Hex, signature: Hex): Promise<Hex> {
    try {
      return await chain.checkSignature(wallet, hash, signature, async () => {
        const { count } = await prisma.pluginDeal.updateMany({
          where: { offerId: deal.offerId, walletSetups: { lt: MAX_WALLET_SETUPS } }, data: { walletSetups: { increment: 1 } },
        });
        if (count !== 1) throw new Refused("Too many new wallets were tried for this deal. Use one that was already used on this network.");
      });
    } catch (e) {
      if (!(e instanceof Refused) || (await chain.hasContractWallet(wallet))) throw e;
      const found = await Promise.all(chains.filter((c) => c !== chain).map(async (c) => ((await c.hasContractWallet(wallet).catch(() => false)) ? c.network.name : null)));
      const where = found.filter(Boolean).join(" and ");
      if (!where) throw e;
      throw new Refused(`This wallet is set up on ${where} but not on ${chain.network.name}, where this deal is. Use a different wallet, or change your networks.`);
    }
  }

  async function pay(userId: string, offerId: string, chain: Chain, deal: PluginDeal, until: bigint, paymentSignature: Hex) {
    // Claim the payment under the deal's lock: from here nobody can cancel, change wallets or pay twice.
    await change(userId, offerId, async (tx, d) => {
      const { count } = await tx.pluginDeal.updateMany({
        where: { offerId, dealId: deal.dealId, state: "buyer" }, data: { state: "sending", sendingUntil: new Date(Number(until) * 1000) },
      });
      if (count !== 1 || !d.agreed.open) throw new Refused("This deal changed while you were approving. Reload the page and check it again.");
    });
    try {
      const sent = await chain.fund({ deal: loadTerms(deal.terms), travelerSignature: deal.travelerSignature as Hex, validBefore: until, paymentSignature });
      await refresh(offerId, sent);
    } catch (e) {
      // Refused means the lockbox said no before anything was sent. Otherwise it may still
      // land, so stay in "sending" until the chain shows it or the approval runs out.
      if (e instanceof Refused) await prisma.pluginDeal.updateMany({ where: { offerId, state: "sending" }, data: { state: "buyer", sendingUntil: null } });
      throw e;
    }
  }

  /** Copy the chain's state. */
  async function refresh(offerId: string, sent?: Sent) {
    if (sent) await prisma.$executeRaw`UPDATE plugin_deals SET last_tx = ${sent.hash} WHERE offer_id = ${offerId}::uuid`; // Leaves updated_at alone.
    const deal = await prisma.pluginDeal.findUnique({ where: { offerId } });
    if (!deal?.dealId || !(MOVING.includes(deal.state) || LOCKED.includes(deal.state))) return;
    const next = nextState(deal, await chainOf(deal).read(deal.dealId as Hex, sent?.block));
    if (!next) return;
    const { state } = next;
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.pluginDeal.updateMany({
        where: { offerId, dealId: deal.dealId, state: deal.state }, data: { ...next, ...(state === "buyer" ? { sendingUntil: null } : {}) },
      });
      if (count && (state === "paid" || state === "refunded")) await agreements.finished(tx, offerId, state);
    });
  }

  /** Finish deals whose time ran out. Anyone can do this on the lockbox; MNBR does it so nobody has to. */
  async function settleDue() {
    // Each network on its own, so a slow one doesn't delay payouts on the others.
    await Promise.all(chains.map(async (chain) => {
      const due = await prisma.pluginDeal.findMany({
        where: { network: chain.network.key, OR: [{ state: { in: LOCKED }, deadline: { lt: new Date() } }, { state: { in: MOVING } }] },
        orderBy: { updatedAt: "asc" }, take: 50,
      });
      for (const d of due) {
        try {
          await refresh(d.offerId);
          const latest = await prisma.pluginDeal.findUniqueOrThrow({ where: { offerId: d.offerId } });
          if (!LOCKED.includes(latest.state) || latest.deadline!.getTime() / 1000 >= Number(await chain.now())) continue;
          await refresh(d.offerId, await chain.settle(d.dealId as Hex));
        } catch (e) {
          console.error(`[mnbr-plugin] could not finish deal ${d.offerId} on ${chain.network.fullName}:`, line(e));
          if (isUnreachable(e)) return; // The rest wait for the next round.
        }
      }
    }));
  }

  /** Everything the page shows. */
  async function view(userId: string, offerId: string) {
    let reachable = true;
    await refresh(offerId).catch((e) => {
      reachable = false;
      console.error("[mnbr-plugin] could not read the chain:", line(e));
    });
    const { agreed: a, deal, role } = await change(userId, offerId, async (tx, x) => ({ ...x, deal: await current(tx, x) }));
    const wallet = role === "buyer" ? deal.buyerWallet : deal.travelerWallet;
    const total = centsToUsdc(a.totalCents);
    const chain = deal.network ? chainOf(deal) : null;
    const unpaid = UNPAID.includes(deal.state);
    const steps = stepsFor(role, deal);
    const [balance, walletSetup] = chain && wallet && reachable ? await Promise.all([
      role === "buyer" && unpaid ? chain.balance(wallet as Address).catch(() => { reachable = false; return null; }) : null,
      steps.length ? chain.walletSetup(wallet as Address) : null,
    ]) : [null, null];
    const names = (keys: string[]) => offered.filter((n) => keys.includes(n.key)).map((n) => n.name);
    const n = chain?.network;
    return {
      role, other: role === "buyer" ? a.traveler.name : a.buyer.name, state: deal.state as State, reachable,
      item: a.item, link: a.link, from: a.from, to: a.deliverTo, departs: fromDay(a.departs), deliverBy: fromDay(a.deliverBy),
      itemPrice: formatUsd(a.itemCostCents), travelerFee: formatUsd(a.travelerFeeCents), mnbrFee: formatUsd(a.mnbrFeeCents), total: formatUsd(a.totalCents),
      travelerReceives: formatUsd(a.itemCostCents + a.travelerFeeCents),
      wallet, canChangeWallet: unpaid, otherConnected: Boolean(role === "buyer" ? deal.travelerWallet : deal.buyerWallet),
      short: balance !== null && balance < total ? formatUsd(Number((total - balance + 9_999n) / 10_000n)) : null,
      deadline: deal.deadline?.toISOString() ?? null, steps,
      walletSetup,
      agreement: deal.agreement, dealId: deal.dealId, lockbox: chain?.lockbox ?? null, lastTx: deal.lastTx,
      choices: offered.map((x) => ({ key: x.key as string, name: x.name, fullName: x.fullName, chainId: x.chain.id })),
      myNetworks: role === "buyer" ? deal.buyerNetworks : deal.travelerNetworks,
      theirNetworks: names(role === "buyer" ? deal.travelerNetworks : deal.buyerNetworks),
      noSharedNetwork: Boolean(deal.buyerWallet && deal.travelerWallet && !deal.network),
      network: n ? {
        name: n.name, fullName: n.fullName, chainId: n.chain.id, explorer: n.chain.blockExplorers!.default.url, explorerName: n.chain.blockExplorers!.default.name,
        rpc: n.walletRpc, coin: n.chain.nativeCurrency, finalAfter: n.finalAfter, faucet: { coin: n.gas.symbol, url: n.gas.faucet, name: n.gas.faucetName, choose: n.gas.choose },
      } : null,
    };
  }

  return { connectWallet, prepare, submit, view, settleDue, refresh };
}

export type Deals = ReturnType<typeof createDeals>;
export type DealView = Awaited<ReturnType<Deals["view"]>>;
