/**
 * Paying for an agreed offer. Each person approves in a wallet they already own; MNBR only
 * passes the approvals to the lockbox. The chain is the truth: our copy never overrules it.
 *
 *   both connect a wallet → traveler signs the deal → buyer signs the payment → locked
 *   → delivered / confirmed / reported → paid or refunded by the lockbox's rules
 */
import { randomBytes } from "node:crypto";
import { prisma, type PluginDeal, type PluginOffer, type PluginRequest, type PluginTrip, type Prisma } from "@manebra/db";
import {
  actionTypedData, centsToUsdc, dealTypedData, LOCKBOX_ACTIONS, lockboxDealId, paymentTypedData, type LockboxDeal,
} from "@manebra/settlement";
import { formatUsd } from "@manebra/shared";
import { getAddress, getTypesForEIP712Domain, hashTypedData, isAddressEqual, isHex, keccak256, serializeTypedData, toHex, type Address, type Hex } from "viem";
import type { Chain, OnChainDeal } from "./chain";
import { addDays, fromDay, Refused } from "./places";

type Tx = Prisma.TransactionClient;
export type Step = "accept" | "pay" | "confirm" | "report" | "claim" | "cancel";
type State = "wallets" | "traveler" | "buyer" | "sending" | OnChainDeal["state"];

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

const LOCKED = ["funded", "claimed", "confirmed", "disputed"];
const RANK: Record<string, number> = { funded: 1, claimed: 2, confirmed: 3, disputed: 4, paid: 5, refunded: 5 };
const nowS = () => Math.floor(Date.now() / 1000);

const typedJson = (t: any) => serializeTypedData({ ...t, types: { EIP712Domain: getTypesForEIP712Domain({ domain: t.domain }), ...t.types } });
const saveTerms = (d: LockboxDeal) => JSON.parse(JSON.stringify(d, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
function loadTerms(json: unknown): LockboxDeal {
  const t = json as Record<string, string>;
  const big = Object.fromEntries(["travelerAmount", "fee", "fundBy", "claimFrom", "deliverBy", "salt"].map((k) => [k, BigInt(t[k]!)]));
  return { ...t, ...big } as unknown as LockboxDeal;
}

type Loaded = { offer: PluginOffer; request: PluginRequest; trip: PluginTrip; deal: PluginDeal; role: "buyer" | "traveler" };

export function createDeals(chain: Chain) {
  /** One change at a time per deal. Shares its lock with market.ts, so a deal can't be canceled mid-payment. */
  async function change<T>(userId: string, offerId: string, work: (tx: Tx, d: Loaded) => Promise<T>): Promise<T> {
    const found = await prisma.pluginOffer.findFirst({ where: { id: offerId, OR: [{ shopperId: userId }, { travelerId: userId }] } });
    if (!found) throw new Refused("That deal doesn't exist or isn't yours.");
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM plugin_requests WHERE id = ${found.requestId}::uuid FOR UPDATE`;
      const [offer, request, trip] = await Promise.all([
        tx.pluginOffer.findUniqueOrThrow({ where: { id: offerId } }),
        tx.pluginRequest.findUniqueOrThrow({ where: { id: found.requestId } }),
        tx.pluginTrip.findUniqueOrThrow({ where: { id: found.tripId } }),
      ]);
      if (!["agreed", "completed", "refunded"].includes(offer.status)) throw new Refused("This deal isn't agreed, so there is nothing to pay.");
      const deal = await tx.pluginDeal.upsert({ where: { offerId }, create: { offerId }, update: {} });
      return work(tx, { offer, request, trip, deal, role: offer.shopperId === userId ? "buyer" : "traveler" });
    });
  }

  function agreementText({ offer: o, request: r, trip: t }: Loaded, lastClaim: Date): string {
    return [
      `MNBR deal ${o.id}`,
      `Item: ${r.item}`,
      ...(r.itemUrl ? [`Link: ${r.itemUrl}`] : []),
      `Item price ${formatUsd(o.itemCostCents)} + traveler's fee ${formatUsd(o.travelerFeeCents)} + MNBR fee ${formatUsd(o.mnbrFeeCents)} = ${formatUsd(o.totalCents)}, paid in USDC`,
      `Trip: ${t.fromCity}, ${t.fromCountry} to ${t.toCity}, ${t.toCountry}, leaving ${fromDay(t.departOn)}`,
      `Deliver to ${r.toCity}, ${r.toCountry} by ${fromDay(o.deliverBy)}`,
      `If the buyer confirms: the traveler is paid 48 hours later unless the buyer reports a problem`,
      `If the traveler says it was delivered (from ${fromDay(o.deliverBy)}) and the buyer says nothing for 7 days: the traveler is paid`,
      `If nobody says it was delivered by the end of ${fromDay(lastClaim)} (UTC): the buyer is refunded`,
      `If the buyer reports a problem: the arbitrator ${chain.arbitrator} decides within 7 days`,
      `If the arbitrator doesn't decide: the traveler is paid if the buyer had confirmed, otherwise the buyer is refunded`,
      `The traveler can cancel at any time before the deal ends, which refunds the buyer`,
    ].join("\n");
  }

  /** Fix the terms both people will sign. Any change makes a new deal id, so old approvals are useless. */
  function draft(d: Loaded, buyer: Address, traveler: Address) {
    const promised = Math.floor(d.offer.deliverBy.getTime() / 1000);
    const lastClaim = addDays(d.offer.deliverBy, CLAIM_GRACE_DAYS);
    const deliverBy = Math.floor(lastClaim.getTime() / 1000) + DAY - 1;
    if (promised + DAY <= nowS()) throw new Refused("The delivery date has passed. Cancel this deal and agree a new date.");
    const agreement = agreementText(d, lastClaim);
    const terms: LockboxDeal = {
      buyer, traveler, arbitrator: chain.arbitrator, feeRecipient: chain.treasury,
      travelerAmount: centsToUsdc(d.offer.itemCostCents + d.offer.travelerFeeCents), fee: centsToUsdc(d.offer.mnbrFeeCents),
      fundBy: BigInt(Math.min(nowS() + FUND_WITHIN, promised + DAY)), claimFrom: BigInt(promised), deliverBy: BigInt(deliverBy),
      problemWindow: PROBLEM_WINDOW, silenceWindow: SILENCE_WINDOW, rulingWindow: RULING_WINDOW,
      termsHash: keccak256(toHex(agreement)), salt: BigInt(toHex(randomBytes(32))),
    };
    return {
      buyerWallet: buyer, travelerWallet: traveler, agreement, terms: saveTerms(terms),
      dealId: lockboxDealId(chain.chainId, chain.lockbox, terms), travelerSignature: null, state: "traveler",
    };
  }

  /** The time to pay ran out before anyone paid: same deal, fresh deadline, and the traveler signs again. */
  const wentStale = (deal: PluginDeal) =>
    (deal.state === "traveler" || deal.state === "buyer") && Number(loadTerms(deal.terms).fundBy) < nowS() + APPROVAL_TTL + 60;

  async function current(tx: Tx, d: Loaded): Promise<PluginDeal> {
    if (!wentStale(d.deal)) return d.deal;
    return tx.pluginDeal.update({
      where: { offerId: d.offer.id }, data: draft(d, d.deal.buyerWallet as Address, d.deal.travelerWallet as Address),
    });
  }

  async function connectWallet(userId: string, offerId: string, rawAddress: string) {
    let address: Address;
    try {
      address = getAddress(rawAddress);
    } catch {
      throw new Refused("That isn't a wallet address.");
    }
    if (chain.isReserved(address) || /^0x0{40}$/.test(address)) throw new Refused("That wallet can't be used here.");
    await change(userId, offerId, async (tx, d) => {
      const mine = d.role === "buyer" ? "buyerWallet" : "travelerWallet";
      if (d.deal[mine] === address) return;
      if (!["wallets", "traveler", "buyer"].includes(d.deal.state)) throw new Refused("This deal is already being paid, so its wallets can't change.");
      const other = d.role === "buyer" ? d.deal.travelerWallet : d.deal.buyerWallet;
      if (other && isAddressEqual(other as Address, address)) throw new Refused("The other person is already using that wallet. Use your own.");
      await tx.pluginDeal.update({
        where: { offerId },
        data: other ? (d.role === "buyer" ? draft(d, address, other as Address) : draft(d, other as Address, address)) : { [mine]: address },
      });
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

  const typedFor = (deal: PluginDeal, step: Step, until: bigint) => {
    const terms = loadTerms(deal.terms);
    if (step === "accept") return dealTypedData(chain.chainId, chain.lockbox, terms);
    if (step === "pay") return paymentTypedData(chain.chainId, chain.lockbox, chain.usdc, chain.tokenName, terms, until);
    return actionTypedData(chain.chainId, chain.lockbox, deal.dealId as Hex, step, until);
  };

  async function assertCanPay(deal: PluginDeal) {
    const terms = loadTerms(deal.terms);
    const total = terms.travelerAmount + terms.fee;
    if ((await chain.balance(terms.buyer)) < total) throw new Refused("Your wallet doesn't have enough test USDC for this deal yet.");
  }

  /** What the wallet should show the person for this step. */
  async function prepare(userId: string, offerId: string, step: Step) {
    await refresh(offerId);
    const { deal, role } = await change(userId, offerId, async (tx, d) => ({ deal: await current(tx, d), role: d.role }));
    if (!stepsFor(role, deal).includes(step)) throw new Refused("That step isn't available right now. Reload the page.");
    if (step === "pay") await assertCanPay(deal);
    const until = BigInt(nowS() + APPROVAL_TTL);
    return {
      wallet: role === "buyer" ? deal.buyerWallet : deal.travelerWallet,
      chainId: chain.chainId, dealId: deal.dealId, until: until.toString(), typedData: typedJson(typedFor(deal, step, until)),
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
    const wallet = (role === "buyer" ? deal.buyerWallet : deal.travelerWallet) as Address;
    if (a.step === "pay") await assertCanPay(deal);
    const signature = await chain.checkSignature(wallet, hashTypedData(typedFor(deal, a.step, until) as any), a.signature);

    if (a.step === "accept") {
      const { count } = await prisma.pluginDeal.updateMany({
        where: { offerId, dealId: deal.dealId, state: "traveler" }, data: { travelerSignature: signature, state: "buyer" },
      });
      if (count !== 1) throw new Refused("This deal changed while you were approving. Reload the page and check it again.");
      return;
    }
    if (a.step === "pay") return pay(userId, offerId, deal, until, signature);
    await refresh(offerId, await chain.act(deal.dealId as Hex, LOCKBOX_ACTIONS[a.step], until, signature));
  }

  async function pay(userId: string, offerId: string, deal: PluginDeal, until: bigint, paymentSignature: Hex) {
    // Claim the payment under the deal's lock: from here nobody can cancel, change wallets or pay twice.
    await change(userId, offerId, async (tx, d) => {
      const { count } = await tx.pluginDeal.updateMany({
        where: { offerId, dealId: deal.dealId, state: "buyer" }, data: { state: "sending", sendingUntil: new Date(Number(until) * 1000) },
      });
      if (count !== 1 || d.offer.status !== "agreed") throw new Refused("This deal changed while you were approving. Reload the page and check it again.");
    });
    try {
      const block = await chain.fund({ deal: loadTerms(deal.terms), travelerSignature: deal.travelerSignature as Hex, validBefore: until, paymentSignature });
      await refresh(offerId, block);
    } catch (e) {
      // Refused means the lockbox said no before anything was sent. Otherwise it may still
      // land, so stay in "sending" until the chain shows it or the approval runs out.
      if (e instanceof Refused) await prisma.pluginDeal.updateMany({ where: { offerId, state: "sending" }, data: { state: "buyer", sendingUntil: null } });
      throw e;
    }
  }

  /** Copy the chain's state. States only move forward, so a slow node can't undo a step. */
  async function refresh(offerId: string, after?: bigint) {
    const deal = await prisma.pluginDeal.findUnique({ where: { offerId } });
    if (!deal?.dealId || !(deal.state === "sending" || LOCKED.includes(deal.state))) return;
    const seen = await chain.read(deal.dealId as Hex, after);
    const same = { offerId, dealId: deal.dealId, state: deal.state };
    if (seen.state === "none") {
      if (deal.state === "sending" && (await chain.now()) > BigInt(Math.floor(deal.sendingUntil!.getTime() / 1000) + 60)) {
        // Read again: it may have landed between the two reads. After this moment it can't.
        if ((await chain.read(deal.dealId as Hex)).state === "none") {
          await prisma.pluginDeal.updateMany({ where: same, data: { state: "buyer", sendingUntil: null } });
        }
      }
      return;
    }
    if (RANK[seen.state]! < (RANK[deal.state] ?? 0)) return;
    const over = seen.state === "paid" || seen.state === "refunded";
    await prisma.$transaction([
      prisma.pluginDeal.updateMany({ where: same, data: { state: seen.state, deadline: over ? null : seen.deadline, sendingUntil: null } }),
      ...(over ? [prisma.pluginOffer.updateMany({ where: { id: offerId, status: "agreed" }, data: { status: seen.state === "paid" ? "completed" : "refunded" } })] : []),
    ]);
  }

  /** Finish deals whose time ran out. Anyone can do this on the lockbox; MNBR does it so nobody has to. */
  async function settleDue() {
    const due = await prisma.pluginDeal.findMany({
      where: { OR: [{ state: { in: LOCKED }, deadline: { lt: new Date() } }, { state: "sending" }] }, orderBy: { updatedAt: "asc" }, take: 50,
    });
    for (const d of due) {
      try {
        await refresh(d.offerId);
        const latest = await prisma.pluginDeal.findUniqueOrThrow({ where: { offerId: d.offerId } });
        if (!LOCKED.includes(latest.state) || latest.deadline!.getTime() / 1000 >= Number(await chain.now())) continue;
        await refresh(d.offerId, await chain.settle(d.dealId as Hex));
      } catch (e) {
        console.error(`[mnbr-plugin] could not finish deal ${d.offerId}:`, e instanceof Error ? e.message.split("\n")[0] : e);
      }
    }
  }

  /** Everything the page shows. */
  async function view(userId: string, offerId: string) {
    await refresh(offerId).catch((e) => console.error("[mnbr-plugin] could not read the chain:", e instanceof Error ? e.message.split("\n")[0] : e));
    const d = await change(userId, offerId, async (tx, x) => ({ ...x, deal: await current(tx, x) }));
    const { offer: o, request: r, trip: t, deal, role } = d;
    const other = await prisma.pluginUser.findUniqueOrThrow({ where: { id: role === "buyer" ? o.travelerId : o.shopperId } });
    const wallet = role === "buyer" ? deal.buyerWallet : deal.travelerWallet;
    const total = centsToUsdc(o.totalCents);
    const balance = role === "buyer" && wallet && ["wallets", "traveler", "buyer"].includes(deal.state)
      ? await chain.balance(wallet as Address).catch(() => null) : null;
    const steps = stepsFor(role, deal);
    return {
      role, other: other.name, state: deal.state as State,
      item: r.item, link: r.itemUrl, from: `${t.fromCity}, ${t.fromCountry}`, to: `${r.toCity}, ${r.toCountry}`, departs: fromDay(t.departOn), deliverBy: fromDay(o.deliverBy),
      itemPrice: formatUsd(o.itemCostCents), travelerFee: formatUsd(o.travelerFeeCents), mnbrFee: formatUsd(o.mnbrFeeCents), total: formatUsd(o.totalCents),
      travelerReceives: formatUsd(o.itemCostCents + o.travelerFeeCents),
      wallet, canChangeWallet: ["wallets", "traveler", "buyer"].includes(deal.state), otherConnected: Boolean(role === "buyer" ? deal.travelerWallet : deal.buyerWallet),
      short: balance !== null && balance < total ? formatUsd(Number((total - balance + 9_999n) / 10_000n)) : null,
      deadline: deal.deadline?.toISOString() ?? null, steps,
      setupEth: Boolean(wallet && steps.length) && (await chain.needsSetupEth(wallet as Address)),
      agreement: deal.agreement, dealId: deal.dealId, lockbox: chain.lockbox, explorer: chain.explorer, network: chain.networkName, chainId: chain.chainId,
    };
  }

  return { connectWallet, prepare, submit, view, settleDue, refresh };
}

export type Deals = ReturnType<typeof createDeals>;
