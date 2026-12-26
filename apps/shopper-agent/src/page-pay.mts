/**
 * Paying for an order on MNBR's deal page, from a wallet the shopper already owns.
 * On when DEAL_PAGE_URL is set. MNBR makes no wallet and never holds the money.
 *
 * A traveler agrees → both get their own private link → the traveler approves → the shopper
 * pays into the lockbox → only then is the traveler told to buy.
 *
 * The database is the record, so an order survives restarts. The session only remembers
 * which unpaid order this chat is about.
 */
import { formatUsd } from "@manebra/shared";
import {
  cancelTextDeal, createTextDeal, dealPageUrl, getOffer, listTextDeals, listUpcomingTrips, notifyTextDeals, textDealLink, TextDealRefused, UNPAID,
  type TextDeal, type TextDealNews, type TextDealNow,
} from "@manebra/db";
import { demoLocalChain } from "@manebra/settlement/server/local-escrow";
import { allSessions, getOrCreateSession, markSessionDirty, persistSessionsNow, resetSession, sessionKey, type Session } from "./session.mts";
import type { Quote } from "./usdc-pay.mts";

/** `dealId` is unset until the order is saved. */
export type PageOrder = { dealId?: string; since: number; nextTryAt?: number };

type Io = {
  say: (s: Session, ...bubbles: string[]) => Promise<void>;
  /** The traveler cannot be used; offer the order to the next one. */
  nextTraveler: (s: Session) => Promise<void>;
  /** The shopper called it off. */
  startOver: (s: Session) => Promise<void>;
};

const RETRY_MS = 15_000;
const GIVE_UP_MS = 30 * 60_000;
const CANCEL = /^(cancel|stop|never ?mind|forget it|no|nope)\b/i;

/** `npm run demo` has its own local escrow. */
export const pagePayEnabled = () => !demoLocalChain() && dealPageUrl() !== null;

const link = (d: TextDeal) => textDealLink(dealPageUrl()!, d.id, "shopper");

function save(s: Session) {
  markSessionDirty();
  persistSessionsNow();
}

function forget(s: Session) {
  s.pageOrder = undefined;
  s.payAskedAt = undefined;
  save(s);
}

/** The calendar day the shopper named, wherever this server is. */
const day = (d: Date) => new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));

const saving = new WeakSet<Session>();

/** A traveler agreed to carry this order. Also called again if saving it failed. */
export async function startPageOrder(s: Session, travelerName: string, quote: Quote, io: Io): Promise<void> {
  if (s.pageOrder?.dealId || saving.has(s)) return;
  saving.add(s);
  try {
    s.pageOrder ??= { since: Date.now() };
    s.pageOrder.nextTryAt = Date.now() + RETRY_MS;
    s.step = "await_pay_confirm";
    s.pending = null;
    s.offer = undefined;
    save(s);
    const order = s.pageOrder;
    const trip = (await listUpcomingTrips()).find((t) => t.travelerId === s.chosenTravelerId);
    if (!trip) throw new TextDealRefused("That traveler’s trip is no longer available.");
    const deal = await createTextDeal({
      marketplaceOfferId: s.bidId!, shopperKey: sessionKey(s.phone), shopperChatId: s.chatId, travelerKey: sessionKey(trip.travelerId), travelerName,
      item: quote.itemName, itemUrl: quote.itemUrl ?? null, fromCity: trip.originCity || s.shoppingCity || "", toCity: s.deliveryCity!,
      departs: trip.departureDate, deliverBy: day(s.deadline!),
      itemCostCents: quote.itemCostCents, travelerFeeCents: quote.travelerFeeCents, totalCents: quote.totalCents,
    });
    if (s.pageOrder !== order) return void (await cancelTextDeal(deal.id, "shopper")); // they called it off meanwhile
    order.dealId = deal.id;
    save(s);
    await io.say(s, `${travelerName} agreed to bring it.`);
  } catch (e: any) {
    if (e instanceof TextDealRefused) {
      forget(s);
      await io.say(s, e.message);
      await io.nextTraveler(s);
      return;
    }
    console.warn(`[shopper-agent] page order: ${e?.message ?? e}`); // the background sync tries again
    return;
  } finally {
    saving.delete(s);
  }
  await syncPageOrders(io);
}

/** Background tick for an order that couldn't be saved yet. */
export async function retryPageOrder(s: Session, quote: () => Quote, io: Io): Promise<void> {
  const order = s.pageOrder;
  if (!order || order.dealId || Date.now() < (order.nextTryAt ?? 0)) return;
  const offer = s.bidId ? await getOffer(s.bidId) : null;
  if (!s.selected || Date.now() - order.since > GIVE_UP_MS) {
    forget(s);
    await io.say(s, "I couldn’t set up the payment for that order. Nobody was charged.");
    return io.nextTraveler(s);
  }
  await startPageOrder(s, offer?.travelerName ?? "The traveler", quote(), io);
}

// ── what the shopper hears ───────────────────────────────────────────────────

/** The chat the order was made in, brought back if a restart lost it. */
function sessionFor(d: TextDeal): Session {
  return (
    allSessions().find((s) => sessionKey(s.phone) === d.shopperKey && s.chatId === d.shopperChatId) ??
    getOrCreateSession(d.shopperKey, d.shopperChatId, { channel: /^(usr_|relay:)/.test(d.shopperKey) ? "relay" : "linq" })
  );
}

async function wording(d: TextDeal, news: Exclude<TextDealNews, "canceled">): Promise<string[]> {
  const who = d.travelerName;
  const total = formatUsd(d.totalCents);
  switch (news) {
    case "start":
      return [
        `The total is ${total}. You’ll pay from a wallet you already own. Connect it with this link. It’s only for you, so don’t share it:`,
        await link(d),
        `This is a test, so never send real money. I’ll text you when ${who} approves and you can pay. Text DEAL for a new link, or CANCEL to stop.`,
      ];
    case "networks":
      return [`You and ${who} can’t use the same network yet, so ${d.item} can’t be paid for. If you can use another one, add it here:`, await link(d)];
    case "pay":
      return [`${who} approved the deal for ${d.item}. You can pay ${total} here:`, await link(d), `The money stays locked until the item is delivered.`];
    case "funded":
      return [`Paid. Your ${total} is locked, and I’m telling ${who} to buy ${d.item}.\nOnce you have the item, text DEAL and confirm it on your link.`];
    case "claimed":
      return [`${who} says ${d.item} was delivered. Confirm it or report a problem within 7 days. If you do nothing, ${who} is paid:`, await link(d)];
    case "disputed":
      return [`A problem was reported with ${d.item}. Your ${total} stays locked until it’s decided.`];
    case "paid":
      return [`${who} has been paid for ${d.item}. That order is complete.`];
    case "refunded":
      return [`Refunded: ${total} for ${d.item} went back to your wallet.`];
    case "confirmed": case "approve":
      return [];
  }
}

export function syncPageOrders(io: Io): Promise<void> {
  return notifyTextDeals("shopper", async (d, news) => {
    const s = sessionFor(d);
    const current = s.pageOrder?.dealId === d.id;
    if (news === "canceled") {
      const travelerLeft = (await getOffer(d.marketplaceOfferId))?.status === "declined";
      if (current) forget(s);
      if (current && travelerLeft) {
        await io.say(s, `${d.travelerName} can’t bring ${d.item} any more. You weren’t charged. I’ll look for someone else.`);
        await io.nextTraveler(s);
        return true;
      }
      await io.say(s, `The order for ${d.item} was called off because nobody paid in time. You weren’t charged. Text me what you’d like whenever you’re ready.`);
      if (current) endShopping(s);
      return true;
    }
    await io.say(s, ...(await wording(d, news)));
    // Paid: the database tracks it from here, and the shopper can order something else.
    if (current && !["start", "networks", "pay"].includes(news)) endShopping(s);
    return true;
  });
}

function endShopping(s: Session) {
  resetSession(s);
  s.step = "done";
  save(s);
}

// ── what the shopper can text ────────────────────────────────────────────────

const STATUS: Record<string, (d: TextDealNow) => string> = {
  wallets: () => "not paid. You and the traveler each need to connect a wallet.",
  traveler: (d) => `not paid. Waiting for ${d.travelerName} to approve it.`,
  buyer: (d) => `ready for you to pay ${formatUsd(d.totalCents)}.`,
  sending: () => "your payment is on its way. Don’t pay again.",
  securing: () => "your payment arrived and is being made final.",
  funded: (d) => `paid and locked. ${d.travelerName} is bringing it. Once you have it, confirm it on your link.`,
  claimed: (d) => `${d.travelerName} says it was delivered. Confirm it, or report a problem.`,
  confirmed: (d) => `you confirmed it. ${d.travelerName} is paid 48 hours after that unless you report a problem.`,
  disputed: () => "a problem was reported. The money stays locked until it’s decided.",
  paying: (d) => `${d.travelerName}’s payment is being made final.`,
  refunding: () => "your refund is being made final.",
};

async function describe(s: Session, deals: TextDealNow[], io: Io): Promise<void> {
  for (const d of deals.slice(-5)) await io.say(s, `${d.item}: ${STATUS[d.state]?.(d) ?? "finished."}`, await link(d));
}

async function cancel(s: Session, d: TextDealNow, io: Io): Promise<void> {
  if (!(await cancelTextDeal(d.id, "shopper"))) {
    await io.say(s, `${d.item} is already being paid, so I can’t cancel it. If something’s wrong, you can see your choices here:`, await link(d));
    return;
  }
  if (s.pageOrder?.dealId !== d.id) return io.say(s, `Cancelled. You weren’t charged for ${d.item}.`);
  forget(s);
  await io.startOver(s);
}

/** True if the text was about an order paid on the deal page, and has been answered. */
export async function onPageOrderText(s: Session, text: string, io: Io): Promise<boolean> {
  const t = text.trim();
  const order = s.pageOrder;
  if (order && !order.dealId) {
    if (!CANCEL.test(t)) await io.say(s, "I’m still setting up your payment. I’ll text you in a moment.");
    else {
      forget(s);
      await io.startOver(s);
    }
    return true;
  }
  const word = t.match(/^(?:my |the |a )?(deals?|orders?|link|status|problem|issue|report|refund|code|cancel)\s*(\d)?[\s.!?]*$/i);
  if (!order && !word) return false;
  const canceling = order ? CANCEL.test(t) : /^cancel/i.test(word![1]!);
  // Before a traveler agrees, "cancel" belongs to whatever they are shopping for.
  if (canceling && !order && s.step !== "done" && s.step !== "idle") return false;
  const all = await listTextDeals({ shopperKey: sessionKey(s.phone) });
  const mine = order ? all.filter((d) => d.id === order.dealId) : all;
  if (!mine.length) {
    if (!order) return false;
    await syncPageOrders(io); // it ended since; that says how
    if (s.pageOrder === order) endShopping(s);
    return true;
  }
  if (!canceling) {
    await describe(s, mine, io);
    return true;
  }
  const open = mine.filter((d) => order || UNPAID.includes(d.state));
  const pick = open.length === 1 ? open[0] : open[Number(word?.[2] ?? 0) - 1];
  if (pick) await cancel(s, pick, io);
  else if (open.length) await io.say(s, `Which one? Text CANCEL and its number, like “CANCEL 1”.\n${open.map((d, i) => `${i + 1}. ${d.item}`).join("\n")}`);
  else await describe(s, mine, io);
  return true;
}
