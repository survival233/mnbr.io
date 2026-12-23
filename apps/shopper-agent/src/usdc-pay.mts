/**
 * Paying for an order in USDC, in chat. On when SETTLEMENT_ENABLED=1.
 *
 * A traveler agrees → the shopper sees the total, their wallet address and balance → YES
 * moves the USDC into escrow → only then is the traveler told to buy.
 */
import { formatUsd, endOfLocalDay } from "@manebra/shared";
import { demoLocalChain } from "@manebra/settlement/server/local-escrow";
import { getOffer, isChatOrder, listUpcomingTrips, prisma, updateOffer } from "@manebra/db";
import type { ChatOrderInput } from "../../api/src/chat/orders.js";
import { allSessions, getOrCreateSession, markSessionDirty, persistSessionsNow, resetSession, type Session } from "./session.mts";
import { settlementEnabled, loadSettlementEnv } from "./settlement-env.mts";

/** Loaded on use: it validates chain settings on import, which hosts without them lack. */
const orders = () => import("../../api/src/chat/orders.js");

export type UsdcOrder = {
  /** The real bid. Unset until its escrow is open. */
  bidId?: string;
  escrowId?: string;
  totalCents: number;
  /** The shopper has been shown the total and address, so YES now means pay. */
  asked?: boolean;
  /** The shopper said YES and the payment is not confirmed yet. */
  paying?: boolean;
  /** Told the balance was short; tell them when it is enough. */
  short?: boolean;
  nextCheckAt?: number;
};

export type Quote = Pick<
  ChatOrderInput,
  "itemName" | "itemUrl" | "itemImageUrl" | "storeName" | "category" | "itemCostCents" | "travelerFeeCents" | "totalCents"
>;

type Io = {
  say: (s: Session, ...bubbles: string[]) => Promise<void>;
  /** The traveler cannot be used; offer the order to the next one. */
  nextTraveler: (s: Session) => Promise<void>;
  /** The shopper called it off. */
  startOver: (s: Session) => Promise<void>;
};

/** Longer than a card needs: the shopper may have to send USDC from somewhere else first. */
const PAY_WINDOW_MS = 30 * 60_000;
const CHECK_EVERY_MS = 15_000;
const YES = /^(y|yes|yep|yeah|yup|ok|okay|sure|confirm|pay|go ahead)( please| pay)?[\s.!]*$/i;
const CANCEL = /^(cancel|stop|never ?mind|forget it|no|nope)\b/i;

/** `npm run demo` has its own local escrow. */
export const usdcPayEnabled = () => settlementEnabled() && !demoLocalChain();

/** The most one order may cost, fees included. The payment step enforces the same setting. */
export const orderLimitCents = () => Number(process.env.SPEND_MAX_PER_TX_CENTS ?? 50_000);

/** Call at boot, before anything reads DATABASE_URL, so missing settings show up then. */
export async function initUsdcPay(): Promise<void> {
  loadSettlementEnv();
  await orders();
}

/**
 * Bring back orders waiting for payment that a restart lost (hosts may not keep the
 * session file). Paid orders need no session: see paid-orders.mts.
 */
export async function restoreUsdcOrders(): Promise<void> {
  const offers = (await prisma.marketplaceOffer.findMany({ where: { status: "accepted" } })).filter(isChatOrder);
  for (const o of offers) {
    if (!o.shopperKey || allSessions().some((s) => s.usdcOrder && s.bidId === o.id)) continue;
    const bid = await prisma.bid.findUnique({ where: { id: o.bidId } });
    if (!bid || (bid.status !== "accepted" && bid.status !== "funded")) continue;
    const s = getOrCreateSession(o.shopperKey, o.shopperChatId, { channel: /^(usr_|relay:)/.test(o.shopperKey) ? "relay" : "linq" });
    if (s.usdcOrder) continue;
    resetSession(s);
    Object.assign(s, { step: "await_pay_confirm", bidId: o.id, chosenTravelerId: o.travelerId, payAskedAt: Date.now() });
    s.usdcOrder = {
      bidId: bid.id, escrowId: o.escrowId, totalCents: bid.totalCents, asked: true, short: true,
      paying: bid.status === "funded" || bid.escrowState === "funded", // it landed; finish recording it
    };
    save(s);
  }
}

/** One thing at a time per order: the background sync and the shopper's texts overlap. */
const busy = new WeakMap<Session, Promise<void>>();
async function exclusive(s: Session, fn: () => Promise<void>, opts: { skipIfBusy: boolean }): Promise<void> {
  while (busy.has(s)) {
    if (opts.skipIfBusy) return;
    await busy.get(s);
  }
  const run = fn();
  const settled = run.then(() => {}, () => {}).finally(() => busy.delete(s));
  busy.set(s, settled);
  await run;
}

function save(s: Session) {
  markSessionDirty();
  persistSessionsNow(); // a restart must not forget that a payment is under way
}

/** A traveler agreed to carry this order. */
export async function startUsdcOrder(s: Session, travelerName: string, quote: Quote, io: Io): Promise<void> {
  if (s.usdcOrder) return;
  s.usdcOrder = { totalCents: quote.totalCents };
  s.step = "await_pay_confirm";
  s.payAskedAt = Date.now();
  s.pending = null;
  s.offer = undefined;
  save(s);
  await exclusive(
    s,
    async () => {
      await io.say(s, `${travelerName} agreed to bring it. One moment while I set up your payment.`);
      await openAndAsk(s, quote, io);
    },
    { skipIfBusy: false },
  );
}

async function openAndAsk(s: Session, quote: Quote, io: Io): Promise<void> {
  const order = s.usdcOrder;
  if (!order) return;
  const offerId = s.bidId!;
  if (!order.bidId) {
    const { openChatOrder, ChatOrderRefused } = await orders();
    try {
      const trip = (await listUpcomingTrips()).find((t) => t.travelerId === s.chosenTravelerId);
      if (!trip) throw new ChatOrderRefused("That traveler’s trip is no longer available.");
      const deliverBy = endOfLocalDay(s.deadline!);
      const { bidId, escrowId } = await openChatOrder({
        ...quote,
        offerId,
        shopperKey: s.phone,
        travelerKey: trip.travelerId,
        travelerName: trip.travelerName,
        shoppingCity: s.shoppingCity ?? trip.originCity ?? "",
        deliveryCity: s.deliveryCity!,
        departureDate: trip.departureDate,
        deliverBy,
      });
      if (s.usdcOrder !== order) {
        // The shopper started something new while the escrow was opening.
        const { cancelChatOrder } = await orders();
        await cancelChatOrder(bidId, s.phone);
        return;
      }
      Object.assign(order, { bidId, escrowId });
      save(s);
      await updateOffer(offerId, { bidId, escrowId });
    } catch (e: any) {
      if (e instanceof ChatOrderRefused) {
        await io.say(s, e.message);
        await release(s, io);
        return;
      }
      console.warn(`[shopper-agent] usdc order: ${e?.message ?? e}`);
      order.nextCheckAt = Date.now() + CHECK_EVERY_MS;
      save(s);
      return; // the sync tries again until the pay window closes
    }
  }
  await ask(s, io);
}

async function ask(s: Session, io: Io): Promise<void> {
  const order = s.usdcOrder;
  if (!order) return;
  const { chatWallet } = await orders();
  const { address, balanceCents } = await chatWallet(s.phone);
  const missing = order.totalCents - balanceCents;
  order.short = missing > 0;
  order.asked = true;
  order.nextCheckAt = Date.now() + CHECK_EVERY_MS;
  save(s);
  if (missing <= 0) {
    await io.say(
      s,
      `Total ${formatUsd(order.totalCents)}. You have ${formatUsd(balanceCents)} in test USDC.\nReply YES to lock it in escrow, or CANCEL.`,
    );
    return;
  }
  await io.say(
    s,
    `Total ${formatUsd(order.totalCents)}. You have ${formatUsd(balanceCents)} in test USDC, so you need ${formatUsd(missing)} more.\n` +
      `Send test USDC on Base Sepolia to the address below. It’s free from faucet.circle.com. Don’t send real money.`,
    address,
    `I’ll tell you when it arrives. Reply CANCEL to stop.`,
  );
}

async function pay(s: Session, io: Io): Promise<void> {
  const order = s.usdcOrder!;
  const { payChatOrder, ChatOrderRefused } = await orders();
  order.paying = true;
  order.nextCheckAt = Date.now() + CHECK_EVERY_MS;
  save(s);
  try {
    if ((await payChatOrder(order.bidId!, s.phone)) === "paid") await finish(s, io);
  } catch (e: any) {
    order.paying = false;
    save(s);
    console.warn(`[shopper-agent] usdc pay: ${e?.message ?? e}`);
    const why = e instanceof ChatOrderRefused ? e.message : "The payment didn’t go through.";
    await io.say(s, `${why} Reply YES to try again — you won’t be charged twice — or CANCEL.`);
  }
}

/** The money is in escrow. Marking the offer funded is what tells the traveler to buy. */
async function finish(s: Session, io: Io): Promise<void> {
  const order = s.usdcOrder!;
  await updateOffer(s.bidId!, {
    status: "funded",
    escrowId: order.escrowId,
    totalCents: order.totalCents,
    notifiedShopper: true,
    notifiedTravelerFunded: false,
  });
  // From here the database tracks it, and the shopper can order something else.
  resetSession(s);
  s.step = "done";
  save(s);
  await io.say(
    s,
    `Paid — ${formatUsd(order.totalCents)} is locked in escrow. I’ve told the traveler to buy it.\nText ORDER to check on it, or PROBLEM if something goes wrong.`,
  );
}

/** Drop an unpaid order. False if it turned out to be paid, which finishes it instead. */
async function drop(s: Session, io: Io): Promise<boolean> {
  const order = s.usdcOrder!;
  if (order.bidId) {
    const { cancelChatOrder } = await orders();
    if ((await cancelChatOrder(order.bidId, s.phone)) === "paid") {
      await finish(s, io);
      return false;
    }
  }
  s.usdcOrder = undefined;
  s.payAskedAt = undefined;
  save(s);
  return true;
}

async function release(s: Session, io: Io): Promise<void> {
  if (await drop(s, io)) await io.nextTraveler(s);
}

/** The shopper texted while an order is waiting for payment, or paid. */
export function onUsdcText(s: Session, text: string, quote: () => Quote, io: Io): Promise<void> {
  return exclusive(
    s,
    async () => {
      const order = s.usdcOrder;
      if (!order) return;
      const total = formatUsd(order.totalCents);
      if (order.paying) {
        await io.say(s, `Your ${total} payment is still confirming. I’ll text you when it’s done.`);
      } else if (CANCEL.test(text)) {
        if (await drop(s, io)) await io.startOver(s);
      } else if (!order.asked) {
        await openAndAsk(s, quote(), io);
        if (s.usdcOrder && !order.asked) await io.say(s, `Still setting up your payment. I’ll text you in a moment.`);
      } else if (YES.test(text.trim())) {
        const { chatWallet } = await orders();
        const { balanceCents } = await chatWallet(s.phone);
        if (balanceCents < order.totalCents) await ask(s, io);
        else await pay(s, io);
      } else {
        await ask(s, io);
      }
    },
    { skipIfBusy: false },
  );
}

/** Background tick: finish slow payments, notice deposits, and free a traveler nobody pays. */
export function syncUsdcOrder(s: Session, quote: () => Quote, io: Io): Promise<void> {
  return exclusive(
    s,
    async () => {
      const order = s.usdcOrder;
      if (!order || Date.now() < (order.nextCheckAt ?? 0)) return;
      order.nextCheckAt = Date.now() + CHECK_EVERY_MS;
      if (order.paying) return pay(s, io);
      const offer = s.bidId ? await getOffer(s.bidId) : null;
      const travelerLeft = offer != null && offer.status !== "accepted";
      if (travelerLeft || Date.now() - (s.payAskedAt ?? 0) > PAY_WINDOW_MS) {
        if (!(await drop(s, io))) return;
        await io.say(s, `That traveler couldn’t hold it any longer — looking for another. Any USDC you sent stays in your wallet.`);
        return io.nextTraveler(s);
      }
      if (!order.asked) return openAndAsk(s, quote(), io);
      if (!order.short) return;
      const { chatWallet } = await orders();
      const { balanceCents } = await chatWallet(s.phone);
      if (balanceCents < order.totalCents) return;
      order.short = false;
      save(s);
      await io.say(s, `Your USDC arrived. Reply YES to lock ${formatUsd(order.totalCents)} in escrow, or CANCEL.`);
    },
    { skipIfBusy: true },
  );
}
