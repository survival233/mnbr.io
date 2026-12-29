import { formatUsd, hidePrivateLinks, HANDOVER_MAX_ATTEMPTS, verifyStoredHandoverCode } from "@manebra/shared";
import * as linq from "./linq-client.mts";
import * as relay from "./relay-client.mts";
import {
  getOrCreateSession,
  resetSession,
  markSessionDirty,
  hasTripProgress,
  allSessions,
  appendDialogTurn,
  sessionKey,
  type Session,
} from "./session.mts";
import { handleTravelInbound, travelerCustoms, sendTravelerWallet, resumeAfterTravelerCard, maybeHandleCalendar, deliverCalendarOAuth } from "./travel-flow.mts";
import { blankTrip } from "./trip-state.mts";
import {
  getOpenOfferForTraveler,
  getActiveOfferForTraveler,
  acceptOfferIfOpen,
  updateOffer,
  getOffer,
  moveOffer,
  getTravelerCard,
  setConnectedCard,
  isChatOrder,
  isTextDealOffer,
  listChatOrders,
} from "@manebra/db";
import { agentcardConfigured, buyWithUserCard, getConnection } from "@repo/agentcard";
import { settleLocalEscrow } from "@manebra/settlement/server/local-escrow";
import { isTravelIntent, parseDepartDate } from "@manebra/flights";
import { hubCity, sameMetro } from "@manebra/geo";
import {
  classifyTurn,
  composeHostReply,
  HOSPITALITY_PERSONA,
  TRAVELER_SLOT_SCHEMA,
  ensureStay,
  rememberQuestion,
  rememberItem,
  rememberOffer,
  rememberWait,
  travelerAsk,
  parseFeeAsk,
  guestCityName,
  TRAVELER_SKU_GONE,
  TRAVELER_OVER_CAP,
  TRAVELER_HI,
  TRAVELER_WALLET_ADD,
  type DialogSession,
} from "@manebra/dialog";
import { onPageDealText, syncPageDeals } from "./page-deals.mts";
import { nextStep, onDeliveryText, rememberTravelerChat, syncDeliveries } from "./deliveries.mts";
import { offerBelongsToTraveler } from "./offer-fit.mts";
import { commerceBuyActive, commerceBuyReply } from "./commerce-buy.mts";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function relayIdempotencyKey(s: Session, text: string, attempt = 0): string {
  let tag = 0;
  for (let i = 0; i < text.length; i++) tag = (Math.imul(tag, 33) + text.charCodeAt(i)) >>> 0;
  const base = `reply-${s.relayEventId ?? "na"}-${s.relayReplySeq}-${tag.toString(16)}`;
  return attempt > 0 ? `${base}-r${attempt}` : base;
}

void TRAVELER_SLOT_SCHEMA;
void HOSPITALITY_PERSONA;

function stayOf(s: Session) {
  s.stay = ensureStay(s.stay);
  return s.stay;
}

function asDialog(s: Session): DialogSession {
  const trip = s.trip;
  return {
    step: s.step,
    searchQuery: trip?.destination || trip?.origin || stayOf(s).lastItem || undefined,
    pending: s.pending ?? null,
    offer: s.offer,
    stay: stayOf(s),
    turns: s.turns,
  };
}

async function sayHost(s: Session, act: Parameters<typeof composeHostReply>[0]["act"], next?: string, meta?: Parameters<typeof composeHostReply>[0]["meta"]) {
  await say(s, ...composeHostReply({ act, meta, stay: stayOf(s), next }));
}

async function reply(s: Session, text: string, opts?: { thinkMs?: number }) {
  if (text?.trim()) appendDialogTurn(s, "assistant", text);
  if (s.channel === "relay") {
    if (s.chatId) {
      if (s.relayMessageId) void relay.markRead(s.chatId, s.relayMessageId);
      void relay.startTyping(s.chatId);
    }
    const paced = opts?.thinkMs ?? Math.min(1800, Math.max(350, Math.round(text.length * 18)));
    await sleep(paced);
    if (!s.chatId) throw new Error("relay reply missing conversation id");
    s.relayReplySeq = (s.relayReplySeq ?? 0) + 1;
    const replyTo = s.relayReplySeq === 1 ? s.relayMessageId : null;
    let lastErr: any;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await relay.sendText({
          conversationId: s.chatId,
          text,
          idempotencyKey: relayIdempotencyKey(s, text, attempt),
          replyToMessageId: replyTo,
        });
        lastErr = null;
        break;
      } catch (e: any) {
        lastErr = e;
        if (!/idempotency_conflict|409/.test(String(e?.message ?? e))) throw e;
        console.warn(`[traveler-agent] relay idempotency conflict; retrying (attempt ${attempt + 1})`);
      }
    }
    if (lastErr) throw lastErr;
    void relay.stopTyping(s.chatId);
    markSessionDirty();
    console.log(`[traveler-agent] → relay ${s.phone}: ${hidePrivateLinks(text).slice(0, 80).replace(/\n/g, " ")}`);
    return;
  }

  if (s.chatId) {
    void linq.markChatRead(s.chatId);
    void linq.startTyping(s.chatId);
  }
  const paced = opts?.thinkMs ?? Math.min(1800, Math.max(350, Math.round(text.length * 18)));
  await sleep(paced);
  const out = await linq.sendText({ toPhone: s.phone, chatId: s.chatId, text });
  s.chatId = out.chatId;
  markSessionDirty();
  console.log(`[traveler-agent] → linq ${s.phone}: ${hidePrivateLinks(text).slice(0, 80).replace(/\n/g, " ")}`);
}

async function say(s: Session, ...bubbles: string[]) {
  for (let i = 0; i < bubbles.length; i++) {
    const b = bubbles[i]!;
    if (!b?.trim()) continue;
    await reply(s, b, {
      thinkMs: i === 0 ? 450 + Math.floor(Math.random() * 350) : 550 + Math.floor(Math.random() * 450),
    });
  }
}

function travelerDestination(s: Session): string | null {
  const raw = s.trip?.destination ?? s.travelDestination;
  if (!raw?.trim()) return null;
  return guestCityName(raw) ?? hubCity(raw) ?? raw.trim();
}

function offerFitsThisTraveler(
  s: Session,
  offer: { travelerId?: string | null; destinationCity?: string | null },
): boolean {
  if (!offerBelongsToTraveler(offer, sessionKey(s.phone))) return false;
  const dest = travelerDestination(s);
  if (dest && offer.destinationCity && !sameMetro(offer.destinationCity, dest)) return false;
  return true;
}

function requestInvite(s: Session, offer: {
  item: string;
  itemCostCents?: number;
  travelerFeeCents: number;
  totalCents: number;
  needBy: Date | null;
  destinationCity?: string | null;
  nextTravelerName?: string | null;
}): string[] {
  const dest = offer.destinationCity ?? travelerDestination(s) ?? "your city";
  const merchant = offer.nextTravelerName?.trim() || "the store";
  return travelerAsk({
    city: dest,
    title: offer.item,
    merchant,
    itemCents: offer.itemCostCents ?? 0,
    earningsCents: offer.travelerFeeCents || 0,
    customs: travelerCustoms(s, offer, dest),
    canAskMore: true,
  });
}

/** Recap quote is item+tax+earnings. Live register may only spend item+tax. */
function fundedItemAndTaxCap(offer: {
  totalCents?: number;
  travelerFeeCents?: number;
  itemCostCents?: number;
}): number {
  if (offer.totalCents != null && offer.travelerFeeCents != null) {
    return Math.max(0, offer.totalCents - offer.travelerFeeCents);
  }
  return offer.itemCostCents ?? 0;
}

function parseLiveCartCents(reply: string): number | null {
  let best: number | null = null;
  for (const m of reply.matchAll(/\$(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+\.\d{2})/g)) {
    const n = Math.round(Number(m[1]!.replace(/,/g, "")) * 100);
    if (Number.isFinite(n) && n > 0 && (best == null || n > best)) best = n;
  }
  return best;
}

/** Traveler store checkout AFTER shopper funded. Never the shopper catalog, never at recap. */
async function startTravelerBuy(
  s: Session,
  carry: {
    item: string;
    nextTravelerName?: string | null;
    totalCents?: number;
    travelerFeeCents?: number;
    itemCostCents?: number;
  },
  similar = false,
): Promise<void> {
  if (s.travelerBuyStarted && !similar) return;
  s.travelerBuyStarted = true;
  s.skuGoneAsk = undefined;
  markSessionDirty();
  const merchant = carry.nextTravelerName?.trim() || "the store";
  const ask = similar
    ? `Buy a similar listing to ${carry.item} at ${merchant}`
    : `Buy ${carry.item} at ${merchant}`;
  const cap = fundedItemAndTaxCap(carry);
  try {
    let replyText: string;
    // Commerce SDK buy (Vector C): traveler buys on their own card, cards +
    // approval link reach the chat via sendLink. Falls back to the legacy
    // pay-sheet buy when the surface is off or can't run this chat.
    const viaCommerce =
      commerceBuyActive() && s.chatId
        ? await commerceBuyReply({ identity: sessionKey(s.phone), chatId: s.chatId, ask, say: (t) => say(s, t) })
        : null;
    if (viaCommerce != null) {
      console.log(`[traveler-agent] buy route=commerce ${s.phone}`);
      replyText = viaCommerce.trim();
    } else {
      console.log(
        `[traveler-agent] buy route=legacy ${s.phone}` +
          (commerceBuyActive() ? " (commerce active but no chatId)" : ""),
      );
      const turn = await buyWithUserCard(sessionKey(s.phone), ask);
      replyText = turn.reply?.trim() ?? "";
    }
    if (/out of stock|unavailable|sold out|no longer available|couldn'?t find|not found/i.test(replyText)) {
      s.travelerBuyStarted = false;
      s.skuGoneAsk = true;
      markSessionDirty();
      await say(s, TRAVELER_SKU_GONE);
      return;
    }
    const live = parseLiveCartCents(replyText);
    if (cap > 0 && live != null && live > cap) {
      s.travelerBuyStarted = false;
      markSessionDirty();
      await say(s, TRAVELER_OVER_CAP);
      return;
    }
    if (replyText) await say(s, replyText);
  } catch (e: any) {
    s.travelerBuyStarted = false;
    s.skuGoneAsk = true;
    markSessionDirty();
    console.warn(`[traveler-agent] AgentCard buy: ${e?.message ?? e}`);
    await say(s, TRAVELER_SKU_GONE);
  }
}

/**
 * Post a Commerce SDK inter-turn message ("card saved", "order placed", "on its
 * way") into the chat of the traveler whose identity Agentcard names. Best
 * effort: drops the message when no live session matches (it still reaches the
 * traveler's next buy turn via the SDK's own history).
 */
export async function postCommerceMessageToTraveler(identity: string, text: string): Promise<void> {
  if (!text?.trim()) return;
  for (const s of allSessions()) {
    if (s.chatId && sessionKey(s.phone) === identity) {
      await say(s, text);
      return;
    }
  }
}

/** Ping matching travelers when a shopper request appears or funds land. */
export async function syncTravelerMarketplace(): Promise<void> {
  for (const s of allSessions()) {
    if (!s.chatId) continue;
    await tellFeeAnswer(s, say);
    const open = await getOpenOfferForTraveler(sessionKey(s.phone));
    if (open && !open.notifiedTraveler && offerFitsThisTraveler(s, open)) {
      await updateOffer(open.id, { notifiedTraveler: true });
      rememberItem(stayOf(s), open.item);
      rememberOffer(stayOf(s), open.id);
      rememberQuestion(stayOf(s), "Want it?");
      await say(s, ...requestInvite(s, open));
      continue;
    }

    const carry = await getActiveOfferForTraveler(sessionKey(s.phone));
    if (carry?.status !== "funded") continue;
    if (isTextDealOffer(carry)) continue; // syncPageDeals
    if (isChatOrder(carry)) continue; // syncDeliveries; test money must never reach startTravelerBuy

    const onFile = await getTravelerCard(sessionKey(s.phone));
    if (!carry.notifiedTravelerFunded) {
      await updateOffer(carry.id, { notifiedTravelerFunded: true });
      await say(
        s,
        `Shopper funded — ${carry.item} is ready.`,
        onFile
          ? `Shop with your card. When you meet, enter their 6-digit handover code.`
          : `When you meet, enter their 6-digit handover code.`,
      );
      if (agentcardConfigured() && !onFile) {
        await sendTravelerWallet(s, { say });
      }
    }
    if (agentcardConfigured() && onFile) {
      await startTravelerBuy(s, carry);
    }
  }
  await syncOnce();
}

/** Ticks overlap, and each notice must be sent once. */
let syncing: Promise<void> | null = null;
let nextSyncAt = 0;
function syncOnce(): Promise<void> {
  if (syncing) return syncing;
  if (Date.now() < nextSyncAt) return Promise.resolve();
  nextSyncAt = Date.now() + 5_000;
  syncing = Promise.all([syncDeliveries(say), syncPageDeals(say)]).then(() => {}).finally(() => (syncing = null));
  return syncing;
}

/** Card webhook may only carry AgentCard user_id. Stamp waiting Relay sessions so the traveler's own card is on file. */
export async function attachWebhookCardToWaitingTravelers(webhookIdentity?: string): Promise<void> {
  if (!webhookIdentity) return;
  const key = sessionKey(webhookIdentity);
  for (const s of allSessions()) {
    if (s.step !== "await_traveler_card") continue;
    const id = sessionKey(s.phone);
    if (id !== key && getConnection(id)?.userId !== webhookIdentity) continue;
    if (!(await getTravelerCard(id))) {
      await setConnectedCard({
        identity: id,
        agentcardUserId: webhookIdentity ?? null,
        isDefault: true,
      });
    }
    await resumeAfterTravelerCard(s, { reply, say });
  }
}

const WAIT_FOR_PAYMENT = "The shopper hasn’t paid yet, so don’t buy it yet. I’ll text you when they have.";

/** How long the shopper has to answer a fee the traveler asked for. */
const FEE_ANSWER_MS = 2 * 60 * 60_000;

/** Once the shopper has answered the fee this traveler asked for, or run out of time, say so. */
async function tellFeeAnswer(s: Session, tell: typeof say): Promise<void> {
  const ask = s.feeAsk;
  if (!ask) return;
  let offer = await getOffer(ask.offerId);
  if (offer?.status === "countered") {
    if (Date.now() - ask.at < FEE_ANSWER_MS) return;
    offer = (await moveOffer(ask.offerId, "countered", { status: "expired", notifiedShopper: false })) ?? (await getOffer(ask.offerId));
  }
  if (s.feeAsk !== ask) return; // another check already told them
  s.feeAsk = undefined;
  markSessionDirty();
  const fee = formatUsd(ask.cents);
  if (offer?.status === "accepted") await tell(s, `The shopper agreed to ${fee} for ${ask.item}. ${WAIT_FOR_PAYMENT}`);
  else if (offer?.status === "funded" || offer?.status === "released") await tell(s, `The shopper agreed to ${fee} for ${ask.item}.`);
  else await tell(s, `${fee} for ${ask.item} wasn’t agreed, so you’re not bringing it. I’ll text you if someone else needs something.`);
}

/** True if the text asked for a different fee, and has been answered. */
async function onFeeAsk(
  s: Session,
  text: string,
  offer: { id: string; item: string; travelerFeeCents: number; totalCents: number },
  tell: typeof say,
): Promise<boolean> {
  const asked = parseFeeAsk(text, offer.travelerFeeCents);
  if (asked.kind === "none") return false;
  const now = formatUsd(offer.travelerFeeCents);
  if (asked.kind === "unclear") {
    await tell(s, `What fee would you need, in US dollars? For example, $35. Or reply yes to take ${now}, or no.`);
    return true;
  }
  if (asked.cents < offer.travelerFeeCents) {
    await tell(s, `The shopper is already offering ${now}. Reply yes to take it, no to pass, or name a higher fee.`);
    return true;
  }
  const saved = await moveOffer(offer.id, "offered", {
    status: "countered",
    travelerFeeCents: asked.cents,
    totalCents: offer.totalCents - offer.travelerFeeCents + asked.cents, // the shopper’s side adds MNBR’s fee
    notifiedShopper: false,
  });
  if (!saved) {
    await tell(s, `That request is no longer open.`);
    return true;
  }
  s.feeAsk = { offerId: offer.id, item: offer.item, cents: asked.cents, at: Date.now() };
  rememberItem(stayOf(s), offer.item);
  rememberOffer(stayOf(s), offer.id);
  rememberWait(stayOf(s));
  markSessionDirty();
  await rememberTravelerChat(s).catch((e: any) => console.warn(`[traveler-agent] remember chat: ${e?.message ?? e}`));
  await tell(s, `OK, I’ll ask the shopper if ${formatUsd(asked.cents)} works. Don’t buy it yet. I’ll text you their answer.`);
  return true;
}

async function tryHandleMarketplaceOffer(
  s: Session,
  text: string,
  io: { reply: typeof reply; say: typeof say },
): Promise<boolean> {
  const open = await getOpenOfferForTraveler(sessionKey(s.phone));
  const active = await getActiveOfferForTraveler(sessionKey(s.phone));
  const listed = open && offerFitsThisTraveler(s, open) ? open : null;
  const inFlight =
    active &&
    active.status !== "offered" &&
    (offerFitsThisTraveler(s, active) || stayOf(s).lastOfferId === active.id)
      ? active
      : null;
  const carry = listed ?? inFlight;
  if (!carry) return false;

  if (s.skuGoneAsk) {
    if (/\bsimilar\b/i.test(text)) {
      await startTravelerBuy(s, carry, true);
      return true;
    }
    if (/^(n|no|nope|nah|cancel)\b/i.test(text)) {
      s.skuGoneAsk = undefined;
      markSessionDirty();
      await updateOffer(carry.id, { status: "cancelled", notifiedShopper: false });
      await io.say(s, `Cancelled. I won’t swap it.`);
      return true;
    }
    if (/\btext\b/i.test(text) || /shopper/i.test(text)) {
      s.skuGoneAsk = undefined;
      markSessionDirty();
      await updateOffer(carry.id, { notifiedShopper: false });
      await io.say(s, `I’ll tell the shopper.`);
      return true;
    }
    await io.say(s, TRAVELER_SKU_GONE);
    return true;
  }

  const yes = /^(y|yes|ok|okay|sure|yeah|yep|accept)\b/i.test(text);
  const no = /^(n|no|nope|nah|decline|can'?t)\b/i.test(text);
  const flights = /^(skip|flights?)\b/i.test(text);
  const confirm = /^(confirm|done|delivered|complete)\b/i.test(text);
  const code = text.match(/\b(\d{6})\b/)?.[1];

  if (carry.status === "countered") {
    if (no || /^(cancel|stop|never ?mind|forget it)\b/i.test(text)) {
      if (await moveOffer(carry.id, "countered", { status: "declined", notifiedShopper: false })) {
        s.feeAsk = undefined;
        markSessionDirty();
        await io.say(s, `OK, you’re not bringing ${carry.item}. I’ll tell the shopper.`);
      } else await tellFeeAnswer(s, io.say); // they answered at the same moment
      return true;
    }
    await io.say(s, `I’m still waiting for the shopper’s answer about ${formatUsd(carry.travelerFeeCents)}. I’ll text you. Reply no if you can’t bring it any more.`);
    return true;
  }

  if (carry.status === "offered") {
    if (await onFeeAsk(s, text, carry, io.say)) return true;
    if (yes) {
      const accepted = await acceptOfferIfOpen(carry.id);
      if (!accepted) {
        await io.say(s, `That request is no longer open.`);
        return true;
      }
      rememberItem(stayOf(s), accepted.item);
      rememberOffer(stayOf(s), accepted.id);
      rememberWait(stayOf(s));
      await rememberTravelerChat(s).catch((e: any) => console.warn(`[traveler-agent] remember chat: ${e?.message ?? e}`));
      // The shopper agent sees "accepted", takes the payment and marks it funded;
      // syncTravelerMarketplace then starts the buy.
      await io.say(s, `Accepted. ${WAIT_FOR_PAYMENT}`);
      return true;
    }
    if (no) {
      await updateOffer(carry.id, { status: "declined", notifiedShopper: false });
      await io.say(s, `Declined. I’ll look for another Shop & Deliver.`);
      return true;
    }
    if (flights || isTravelIntent(text)) return false;
    await io.say(s, ...requestInvite(s, carry));
    return true;
  }

  if (isTextDealOffer(carry)) {
    if (carry.status !== "accepted") return false; // they were told what's next; let them plan trips
    return onPageDealText(s, "deal", io.say);
  }

  if (carry.status === "accepted") {
    await io.reply(s, WAIT_FOR_PAYMENT);
    return true;
  }

  if (carry.status === "funded") {
    if (isChatOrder(carry)) {
      const waiting = (await listChatOrders({ travelerId: sessionKey(s.phone) })).filter((o) => ["funded", "purchased", "arrived"].includes(o.stage));
      if (!waiting.length) return false; // nothing for them to do; let them plan trips
      await io.say(s, ...waiting.map(nextStep));
      return true;
    }
    if (!carry.handoverCode) {
      await io.reply(s, `The shopper has paid for ${carry.item}. There’s no handover code for it yet.`);
      return true;
    }
    const attempts = s.handoverAttempts?.[carry.id] ?? 0;
    if (attempts >= HANDOVER_MAX_ATTEMPTS) {
      await io.reply(
        s,
        `Too many incorrect codes. Ask the shopper to re-share the handover code, then try again.`,
      );
      return true;
    }
    // A bare "confirm/done" must NOT release escrow — the traveler has to enter
    // the actual 6-digit code the shopper gives them at pickup. Otherwise a
    // traveler could release funds without the shopper's hand-off.
    if (!code) {
      await io.reply(
        s,
        confirm
          ? `Almost — enter the 6-digit code the shopper gives you at pickup, not just "done".`
          : `Enter the 6-digit handover code the shopper gives you at pickup.`,
      );
      return true;
    }
    if (!verifyStoredHandoverCode(code, carry.id, carry.handoverCode)) {
      const used = attempts + 1;
      s.handoverAttempts = { ...(s.handoverAttempts ?? {}), [carry.id]: used };
      markSessionDirty();
      const left = HANDOVER_MAX_ATTEMPTS - used;
      await io.reply(
        s,
        left > 0
          ? `That code didn’t match. ${left} ${left === 1 ? "try" : "tries"} left.`
          : `Too many incorrect codes. Ask the shopper to re-share the handover code.`,
      );
      return true;
    }
    try {
      await settleLocalEscrow({ escrowId: carry.escrowId as `0x${string}`, action: "release" });
      await updateOffer(carry.id, { status: "released" });
      if (s.handoverAttempts) delete s.handoverAttempts[carry.id];
      markSessionDirty();
      await io.reply(s, `Handover confirmed — escrow released. You’re paid (test USDC).`);
    } catch (e: any) {
      console.error(`[traveler-agent] local release: ${e?.message ?? e}`);
      await io.reply(s, `Couldn’t release escrow — ${e?.message ?? e}`);
    }
    return true;
  }

  return false;
}

export async function handleInbound(args: {
  phone: string;
  chatId: string | null;
  text: string;
  channel?: "linq" | "relay";
  relayEventId?: string;
  relayMessageId?: string;
}): Promise<void> {
  let text = (args.text ?? "").trim();
  const s = getOrCreateSession(args.phone, args.chatId, {
    channel: args.channel ?? "linq",
    relayEventId: args.relayEventId,
    relayMessageId: args.relayMessageId,
  });
  if (s.pending?.kind === "date") {
    // Typed-date entry (same style as the shopper) — no calendar picker. Parse a
    // date like "Dec 25" / "2026-12-25"; normalize to ISO so the trip-state merge
    // commits it. If it doesn't parse, fall through and the step re-asks.
    const iso = parseDepartDate(text);
    if (iso) text = iso;
  }

  if (text) appendDialogTurn(s, "user", text);

  const greetingOnly = /^(hi|hello|hey|start|menu)\b[,!.\s]*$/i.test(text);
  const restart = /^(restart|start over|reset)\b/i.test(text);
  if (restart) {
    resetSession(s);
    s.trip = blankTrip();
    s.step = "await_travel_intent";
    markSessionDirty();
  }

  // Greeting is the menu — never the dest slot. classifyTurn treats hi as REASK.
  if (greetingOnly || restart) {
    s.step = "await_travel_intent";
    s.pending = null;
    markSessionDirty();
    await say(s, TRAVELER_HI);
    return;
  }

  if (await onPageDealText(s, text, say)) return;
  if (await onDeliveryText(s, text, say)) return;

  if (await maybeHandleCalendar(s, text, { reply, say })) return;

  if (!isTravelIntent(text)) {
    if (await tryHandleMarketplaceOffer(s, text, { reply, say })) return;
  }

  const turn = classifyTurn(asDialog(s), { text });
  stayOf(s).lastAct = turn.act;
  const midTrip = hasTripProgress(s) || Boolean(stayOf(s).lastItem || stayOf(s).lastOfferId);

  if (turn.act === "META" && turn.meta === "cancel") {
    resetSession(s);
    s.trip = blankTrip();
    s.step = "await_travel_intent";
    markSessionDirty();
    await say(s, TRAVELER_HI);
    return;
  }
  if (turn.act === "META") {
    await sayHost(s, "META", stayOf(s).lastQuestion || "Your trip.", turn.meta);
    return;
  }

  // Coming back or a short reply is the same stay — do not wipe intake.
  if (turn.act !== "NEW" && midTrip) {
    await handleTravelInbound(s, text, { reply, say });
    return;
  }

  if ((s.step === "done" || (s.step === "idle" && !midTrip)) && turn.act === "NEW") {
    if (s.step === "done") {
      resetSession(s);
      s.trip = blankTrip();
      s.step = "await_travel_intent";
      markSessionDirty();
    } else if (s.step === "idle" && !midTrip) {
      s.trip = s.trip ?? blankTrip();
      s.step = "await_travel_intent";
      markSessionDirty();
    }
  }

  await handleTravelInbound(s, text, { reply, say });
}

export async function deliverCalendarOAuthToChat(
  result: Parameters<typeof deliverCalendarOAuth>[0],
): Promise<void> {
  await deliverCalendarOAuth(result, { reply, say });
}
