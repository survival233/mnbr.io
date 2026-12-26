/**
 * Deals agreed by text and paid on the deal page (apps/assistant-plugin), where each person
 * uses a wallet they already own. The agents write the agreed terms here, hand each person
 * their own private link, and text them what happens next. Holds no money and no keys.
 */
import { createHash, randomBytes } from "node:crypto";
import { computeFees, formatUsd } from "@manebra/shared";
import type { PluginDeal, Prisma, TextDeal } from "@prisma/client";
import { prisma } from "./client";
import type { Party } from "./deliveries";

/** The message is shown to the person. */
export class TextDealRefused extends Error {}

const DAY = 24 * 3600_000;
const LINK_TTL = 7 * DAY;
/** How long a traveler is held for a deal nobody has paid. */
export const PAY_WITHIN = DAY;
/** Give someone who is on the page time to carry on before texting them to. */
const NUDGE_AFTER = 2 * 60_000;
/** The live test lockbox takes at most $500 per deal, for at most 180 days. */
export const TEXT_DEAL_LIMIT_CENTS = 50_000;
const MAX_DAYS_AHEAD = 170;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const today = () => new Date(new Date().toISOString().slice(0, 10));

// ── what the deal page and the marketplace may ask about a payment ───────────

/** Nobody has paid yet, so the deal can still change or be called off. */
export const UNPAID = ["wallets", "traveler", "buyer"];

/** Drop a payment nobody has started, so its deal can be called off. False: too late, money is involved. */
export async function dropUnpaid(tx: Prisma.TransactionClient, offerId: string): Promise<boolean> {
  await tx.pluginDeal.deleteMany({ where: { offerId, state: { in: UNPAID } } });
  return (await tx.pluginDeal.count({ where: { offerId } })) === 0;
}

// ── making and ending a deal ─────────────────────────────────────────────────

/** An offer whose payment happens on the deal page. */
export const isTextDealOffer = (offer: { escrowId: string }) => offer.escrowId.startsWith("page:");

export type TextDealInput = Pick<
  TextDeal,
  | "marketplaceOfferId" | "shopperKey" | "shopperChatId" | "travelerKey" | "travelerName" | "item" | "itemUrl" | "fromCity" | "toCity"
  | "departs" | "deliverBy" | "itemCostCents" | "travelerFeeCents" | "totalCents"
>;

/** Save what both people agreed. Asking again for the same offer returns the same deal. */
export async function createTextDeal(a: TextDealInput): Promise<TextDeal> {
  const existing = await prisma.textDeal.findUnique({ where: { marketplaceOfferId: a.marketplaceOfferId } });
  if (existing) return existing;
  const fees = computeFees(a.itemCostCents, a.travelerFeeCents);
  // The shopper agreed to this total, so nothing else may be charged.
  if (fees.totalCents !== a.totalCents) throw new Error(`total ${a.totalCents} should be ${fees.totalCents}`);
  if (a.totalCents > TEXT_DEAL_LIMIT_CENTS) throw new TextDealRefused(`One order can be at most ${formatUsd(TEXT_DEAL_LIMIT_CENTS)} including fees for now.`);
  if (a.deliverBy < today()) throw new TextDealRefused("The date you need it by has passed.");
  if (a.deliverBy.getTime() > Date.now() + MAX_DAYS_AHEAD * DAY) throw new TextDealRefused("The date you need it by is too far away.");
  if (a.departs > a.deliverBy) throw new TextDealRefused("That traveler leaves after you need it.");
  return prisma.$transaction(async (tx) => {
    const deal = await tx.textDeal.create({
      data: {
        ...a, createdAt: new Date(), // the same clock the one-day limit is checked with
        mnbrFeeCents: fees.commissionCents, item: a.item.slice(0, 200),
        itemUrl: a.itemUrl && /^https:\/\/\S{1,1990}$/i.test(a.itemUrl) ? a.itemUrl : null,
      },
    });
    const { count } = await tx.marketplaceOffer.updateMany({
      where: { id: a.marketplaceOfferId, status: "accepted" }, data: { escrowId: `page:${deal.id}` },
    });
    if (count !== 1) throw new TextDealRefused("That traveler can’t bring it any more.");
    return deal;
  });
}

const lock = (tx: Prisma.TransactionClient, id: string) => tx.$queryRaw`SELECT 1 FROM text_deals WHERE id = ${id}::uuid FOR UPDATE`;

/** Call off a deal nobody has paid. False: the money is already on its way or locked. */
export async function cancelTextDeal(id: string, by: Party | "timeout"): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lock(tx, id); // the deal page takes the same lock, so nobody can pay in the middle of this
    const deal = await tx.textDeal.findUniqueOrThrow({ where: { id } });
    if (deal.status === "canceled") return true;
    if (deal.status !== "agreed" || !(await dropUnpaid(tx, id))) return false;
    await tx.textDeal.update({
      where: { id },
      data: { status: "canceled", ...(by === "shopper" ? { shopperTold: "canceled" } : by === "traveler" ? { travelerTold: "canceled" } : {}) },
    });
    await tx.marketplaceOffer.updateMany({
      where: { id: deal.marketplaceOfferId, status: "accepted" },
      data: { status: by === "traveler" ? "declined" : by === "shopper" ? "cancelled" : "expired", notifiedShopper: true },
    });
    return true;
  });
}

// ── private links ────────────────────────────────────────────────────────────

/** A new private link to the deal page. It replaces the person's last one. */
export async function textDealLink(base: string, id: string, party: Party): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  const until = new Date(Date.now() + LINK_TTL);
  await prisma.textDeal.update({
    where: { id },
    data: party === "shopper" ? { shopperLinkHash: hash(secret), shopperLinkUntil: until } : { travelerLinkHash: hash(secret), travelerLinkUntil: until },
  });
  return new URL(`/t/${secret}`, base).href;
}

/** Whose link this is, or null if it is old, replaced or made up. */
export async function openTextDealLink(secret: string): Promise<{ dealId: string; userId: string } | null> {
  const h = hash(secret);
  const deal = await prisma.textDeal.findFirst({
    where: { status: { not: "canceled" }, OR: [{ shopperLinkHash: h, shopperLinkUntil: { gt: new Date() } }, { travelerLinkHash: h, travelerLinkUntil: { gt: new Date() } }] },
  });
  return deal && { dealId: deal.id, userId: deal.shopperLinkHash === h ? deal.buyerId : deal.travelerId };
}

// ── what to text people ──────────────────────────────────────────────────────

export type TextDealNews =
  | "start" | "networks" | "approve" | "pay" | "funded" | "claimed" | "confirmed" | "disputed" | "paid" | "refunded" | "canceled";
type Paying = Pick<PluginDeal, "state" | "updatedAt" | "buyerWallet" | "travelerWallet" | "network">;

/** What this person should hear about now, or null if nothing changed for them. */
export function newsFor(party: Party, deal: Pick<TextDeal, "status" | "shopperTold" | "travelerTold">, pay: Paying | null, now = Date.now()): TextDealNews | null {
  const told = party === "shopper" ? deal.shopperTold : deal.travelerTold;
  const news = ((): TextDealNews | null => {
    if (deal.status === "canceled") return "canceled";
    if (!told) return "start";
    if (!pay) return null;
    const settled = now - pay.updatedAt.getTime() > NUDGE_AFTER;
    switch (pay.state) {
      case "wallets": return settled && pay.buyerWallet && pay.travelerWallet && !pay.network ? "networks" : null;
      case "traveler": return settled && party === "traveler" ? "approve" : null;
      case "buyer": return settled && party === "shopper" ? "pay" : null;
      case "claimed": return party === "shopper" ? "claimed" : null;
      case "confirmed": return party === "traveler" ? "confirmed" : null;
      case "funded": case "disputed": case "paid": case "refunded": return pay.state;
      default: return null;
    }
  })();
  return news === told ? null : news;
}

const paymentsOf = async (deals: TextDeal[]) =>
  new Map((await prisma.pluginDeal.findMany({ where: { offerId: { in: deals.map((d) => d.id) } } })).map((p) => [p.offerId, p]));

export type TextDealNow = TextDeal & { state: string };

/** This person's deals that aren't over, oldest first, with where the money is. */
export async function listTextDeals(who: { shopperKey: string } | { travelerKey: string }): Promise<TextDealNow[]> {
  const deals = await prisma.textDeal.findMany({ where: { ...who, status: "agreed" }, orderBy: { createdAt: "asc" } });
  const pays = await paymentsOf(deals);
  return deals.map((d) => ({ ...d, state: pays.get(d.id)?.state ?? "wallets" }));
}

const queue: Partial<Record<Party, Promise<void>>> = {};
/**
 * Text one side what changed, once each. News counts as told only after `tell` succeeds;
 * `tell` returns false if there is no way to reach them yet. One pass at a time per side.
 */
export function notifyTextDeals(party: Party, tell: (d: TextDeal, news: TextDealNews) => Promise<boolean>): Promise<void> {
  const run = (queue[party] ?? Promise.resolve()).then(() => notify(party, tell));
  queue[party] = run.catch(() => {});
  return run;
}

async function notify(party: Party, tell: (d: TextDeal, news: TextDealNews) => Promise<boolean>): Promise<void> {
  const deals = await prisma.textDeal.findMany({ where: { closed: false }, orderBy: { createdAt: "asc" }, take: 500 });
  const pays = await paymentsOf(deals);
  for (const d of deals) {
    try {
      const pay = pays.get(d.id) ?? null;
      if (d.status === "agreed" && UNPAID.includes(pay?.state ?? "wallets")) {
        if (Date.now() - d.createdAt.getTime() > PAY_WITHIN) {
          if (await cancelTextDeal(d.id, "timeout")) d.status = "canceled";
        }
      } else if (d.status !== "canceled") {
        // Once money is involved, the offer must not run out like an unanswered one.
        await prisma.marketplaceOffer.updateMany({ where: { id: d.marketplaceOfferId, status: "accepted" }, data: { status: "funded" } });
      }
      const news = newsFor(party, d, pay);
      if (news) {
        if (!(await tell(d, news))) continue;
        await prisma.textDeal.update({ where: { id: d.id }, data: party === "shopper" ? { shopperTold: news } : { travelerTold: news } });
      }
      if (d.status !== "agreed") await closeIfTold(d);
    } catch (e: any) {
      console.warn(`[text-deals] could not tell the ${party} about ${d.id}: ${e?.message ?? e}`);
    }
  }
}

async function closeIfTold({ id, status }: TextDeal) {
  const last = status === "completed" ? "paid" : status;
  await prisma.textDeal.updateMany({ where: { id, shopperTold: last, travelerTold: last }, data: { closed: true } });
}

/** Where the deal page is, if deals agreed by text are paid there. Off unless DEAL_PAGE_URL is set. */
export function dealPageUrl(): string | null {
  const raw = process.env.DEAL_PAGE_URL?.trim();
  if (!raw || !process.env.DATABASE_URL?.trim()) return null;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  const local = url && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url && (url.protocol === "https:" || (local && url.protocol === "http:"))) return url.origin;
  // A private link must never travel in the clear.
  throw new Error("DEAL_PAGE_URL must be an https address");
}
