/**
 * Orders paid in USDC, from the traveler's side: BOUGHT → ARRIVED → the shopper's code.
 * They are paid with test money, so nothing here may buy anything with a real card.
 */
import { formatUsd } from "@manebra/shared";
import {
  confirmHandover, kvConfigured, kvLoad, kvPut, listChatOrders, markArrived, markPurchased, notifyChatOrders, openDispute,
  type ChatOrder,
} from "@manebra/db";
import { allSessions, getOrCreateSession, markSessionDirty, sessionKey, type Channel, type Session } from "./session.mts";

type Say = (s: Session, ...bubbles: string[]) => Promise<void>;

const REASONS = [
  { reason: "other", label: "I can’t buy it" },
  { reason: "other", label: "I can’t deliver it" },
  { reason: "no_show", label: "The shopper didn’t show up" },
  { reason: "other", label: "Something else" },
] as const;

/** What to do next, by stage. */
const NEXT: Record<ChatOrder["stage"], (o: ChatOrder) => string> = {
  funded: (o) => `${o.item} is paid for. This is a test order, so don’t spend real money: text BOUGHT to act as if you bought it, or PROBLEM.`,
  purchased: (o) => `Text ARRIVED when you’re in ${o.city} with ${o.item}, or PROBLEM.`,
  arrived: (o) => `When you hand over ${o.item}, ask for the shopper’s 6-digit code and text it here.`,
  delivered: (o) => `${o.item} is delivered. You’ll get ${formatUsd(o.payoutCents)} in test USDC about 48 hours after delivery.`,
  reported: (o) => `A problem was reported with ${o.item}, so your payment is on hold until we decide.`,
  refunded: (o) => `${o.item} was refunded to the shopper.`,
  released: (o) => `You’ve been paid ${formatUsd(o.payoutCents)} in test USDC for ${o.item}.`,
};
export const nextStep = (o: ChatOrder) => NEXT[o.stage](o);

const CHATS = "traveler-chats";

/** Remember where to text this traveler, so a restart cannot leave them without news. */
export async function rememberTravelerChat(s: Session): Promise<void> {
  if (kvConfigured() && s.chatId) await kvPut(CHATS, sessionKey(s.phone), { phone: s.phone, chatId: s.chatId, channel: s.channel });
}

/** Looks up where to text a traveler, reading the saved chats at most once. */
export function travelerChats(): (key: string) => Promise<Session | undefined> {
  let chats: Awaited<ReturnType<typeof kvLoad>> | undefined;
  return async (key) => {
    chats ??= await kvLoad(CHATS);
    const chat = chats.find((c) => c.key === key)?.value as { phone: string; chatId: string; channel: Channel } | undefined;
    return chat
      ? getOrCreateSession(chat.phone, chat.chatId, { channel: chat.channel })
      : allSessions().find((x) => x.chatId && sessionKey(x.phone) === key);
  };
}

export async function syncDeliveries(say: Say): Promise<void> {
  if (!kvConfigured()) return;
  const find = travelerChats();
  await notifyChatOrders("traveler", async (o, kind) => {
    const s = await find(sessionKey(o.travelerId));
    if (!s) return false;
    if (kind === "decided") await say(s, `We looked into the problem with ${o.item} and decided in your favour.`);
    // The other stages follow the traveler's own text and were answered then.
    else if (kind === "funded" || kind === "reported" || kind === "refunded" || kind === "released") await say(s, NEXT[kind](o));
    return true;
  });
}

const numbered = (lines: string[]) => lines.map((l, i) => `${i + 1}. ${l}`).join("\n");

/** True if the text was about a delivery, and has been answered. */
export async function onDeliveryText(s: Session, text: string, say: Say): Promise<boolean> {
  if (!kvConfigured()) return false;
  const t = text.trim();
  const mine = () => listChatOrders({ travelerId: sessionKey(s.phone) });
  const asked = s.problemAsk;
  if (asked) {
    s.problemAsk = undefined;
    markSessionDirty();
    const choice = REASONS[Number(t.match(/^([1-4])[.)]?$/)?.[1]) - 1];
    if (choice) {
      const outcome = await openDispute(asked, "traveler", choice.reason, choice.label);
      if (outcome === "opened") await syncDeliveries(say); // says it was reported
      else await say(s, outcome === "already" ? `A problem is already reported for that order.` : `That order can’t be changed any more.`);
      return true;
    }
  }

  const code = t.match(/^\D{0,20}(\d{6})\D{0,3}$/)?.[1];
  if (code) {
    const waiting = (await mine()).filter((o) => o.stage === "arrived");
    if (!waiting.length) return false;
    const secret = process.env.HANDOVER_CODE_SECRET?.trim();
    if (!secret) {
      console.error("[traveler-agent] HANDOVER_CODE_SECRET is not set; it must match the shopper agent's");
      await say(s, `I can’t check codes right now. Keep the item for the moment; I’ll need a few minutes.`);
      return true;
    }
    const out = await confirmHandover(waiting.map((o) => o.bidId), code, secret);
    if (out.result === "delivered") {
      const o = waiting.find((w) => w.bidId === out.bidId)!;
      await say(s, `That’s the right code. ${o.item} is delivered. You’ll get ${formatUsd(o.payoutCents)} in test USDC in about 48 hours, unless a problem is reported.`);
    } else if (out.result === "wrong" && out.left > 0) {
      await say(s, `That code didn’t match. ${out.left} ${out.left === 1 ? "try" : "tries"} left.`);
    } else {
      await say(s, `${out.result === "no_code" ? "That code has expired." : "Too many wrong codes."} Ask the shopper to text CODE for a new one.`);
    }
    return true;
  }

  const m = t.match(/^(?:i(?:’|')?(?:ve|m| have| am)?\s+)?(?:just\s+)?(bought|purchased|landed|arrived|problem|issue|dispute)(?:\s+it)?\s*(\d)?[\s.!]*$/i);
  if (!m) return false;
  const word = m[1]!.toLowerCase();
  const all = await mine();
  if (!all.length) return false;

  if (word === "landed" || word === "arrived") {
    const carrying = all.filter((o) => o.stage === "purchased");
    if (!carrying.length) {
      await say(s, ...all.map(nextStep));
      return true;
    }
    for (const o of carrying) await markArrived(o.bidId);
    await say(s, `Got it. I’ve sent the shopper their code.`, ...carrying.map((o) => NEXT.arrived(o)));
    return true;
  }
  const buying = word === "bought" || word === "purchased";
  const list = all.filter((o) => (buying ? o.stage === "funded" : !["released", "refunded"].includes(o.stage)));
  const o = list.length === 1 ? list[0] : list[Number(m[2] ?? 0) - 1];
  if (!list.length) {
    await say(s, ...all.map(nextStep));
  } else if (!o) {
    const verb = buying ? "BOUGHT" : "PROBLEM";
    await say(s, `Which one? Text ${verb} and its number, like “${verb} 1”.\n${numbered(list.map((x) => x.item))}`);
  } else if (buying) {
    await markPurchased(o.bidId);
    await say(s, `Great. ${NEXT.purchased(o)}`);
  } else {
    s.problemAsk = o.bidId;
    markSessionDirty();
    await say(s, `What’s the problem with ${o.item}? Reply with a number.\n${numbered(REASONS.map((r) => r.label))}`);
  }
  return true;
}
