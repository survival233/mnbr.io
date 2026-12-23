/** What a shopper hears about, and can do with, orders they have paid for in USDC. */
import { formatUsd } from "@manebra/shared";
import { listChatOrders, notifyChatOrders, openDispute, type ChatOrder } from "@manebra/db";
import { allSessions, getOrCreateSession, markSessionDirty, sessionKey, type Session } from "./session.mts";

type Say = (s: Session, ...bubbles: string[]) => Promise<void>;

const REASONS = [
  { reason: "item_damaged", label: "It’s damaged" },
  { reason: "item_not_as_described", label: "It’s not what I ordered" },
  { reason: "no_show", label: "It never came" },
  { reason: "other", label: "Something else" },
] as const;

async function sendCode(s: Session, o: ChatOrder, say: Say, intro: string) {
  const { newHandoverCode } = await import("../../api/src/chat/orders.js");
  const code = await newHandoverCode(o.bidId, o.shopperKey);
  await say(s, `${intro} Your handover code is ${code}.\nCheck the item first, then give them the code. It works for 24 hours; text CODE for a new one.`);
}

const STATUS: Record<ChatOrder["stage"], (o: ChatOrder) => string> = {
  funded: (o) => `${o.item}: paid. ${o.travelerName} hasn’t bought it yet.`,
  purchased: (o) => `${o.item}: ${o.travelerName} has it and is bringing it to ${o.city}.`,
  arrived: (o) => `${o.item}: ${o.travelerName} is in ${o.city}. Text CODE for your handover code.`,
  delivered: (o) => `${o.item}: delivered. ${o.travelerName} is paid 48 hours after delivery.`,
  reported: (o) => `${o.item}: a problem was reported. The money stays locked until we decide.`,
  refunded: (o) => `${o.item}: refunded.`,
  released: (o) => `${o.item}: complete.`,
};

/** The chat the order was made in, brought back if a restart lost it. */
function sessionFor(o: ChatOrder): Session {
  return (
    allSessions().find((s) => sessionKey(s.phone) === o.shopperKey && s.chatId === o.shopperChatId) ??
    getOrCreateSession(o.shopperKey, o.shopperChatId, { channel: /^(usr_|relay:)/.test(o.shopperKey) ? "relay" : "linq" })
  );
}

export function syncPaidOrders(say: Say): Promise<void> {
  return notifyChatOrders("shopper", async (o, kind) => {
    const s = sessionFor(o);
    if (kind === "arrived") await sendCode(s, o, say, `${o.travelerName} is in ${o.city} with ${o.item}.`);
    else if (kind === "purchased") await say(s, `${o.travelerName} bought ${o.item} and is bringing it to ${o.city}.`);
    else if (kind === "delivered") await say(s, `${o.item} is delivered. If something’s wrong with it, text PROBLEM within 48 hours. After that ${o.travelerName} is paid.`);
    else if (kind === "reported") await say(s, `A problem was reported with ${o.item}. Your ${formatUsd(o.totalCents)} stays locked until we decide. I’ll text you the decision.`);
    else if (kind === "decided") await say(s, `We looked into the problem with ${o.item} and the order stands, so ${o.travelerName} will be paid once it’s delivered and the 48 hours are up.`);
    else if (kind === "refunded") await say(s, `Refunded: ${formatUsd(o.totalCents)} for ${o.item} is back in your USDC wallet.`);
    else if (kind === "released") await say(s, `${o.travelerName} has been paid for ${o.item}. That order is complete.`);
    return true; // `funded` was said when they paid
  });
}

const numbered = (lines: string[]) => lines.map((l, i) => `${i + 1}. ${l}`).join("\n");

/** True if the text was about a paid order, and has been answered. */
export async function onPaidOrderText(s: Session, text: string, say: Say): Promise<boolean> {
  const t = text.trim();
  const asked = s.problemAsk;
  if (asked) {
    s.problemAsk = undefined;
    markSessionDirty();
    const choice = REASONS[Number(t.match(/^([1-4])[.)]?$/)?.[1]) - 1];
    if (choice) {
      const outcome = await openDispute(asked, "shopper", choice.reason, choice.label);
      if (outcome === "too_late") await say(s, `It’s been more than 48 hours since delivery, so this order can’t be changed any more.`);
      else if (outcome === "settled") await say(s, `That order is already settled, so it can’t be changed any more.`);
      else if (outcome === "already") await say(s, `A problem is already reported for that order. The money is locked until we decide.`);
      else await syncPaidOrders(say); // says it was reported
      return true;
    }
  }
  const m = t.match(/^(?:my |a |the |there(?:’|')s a )?(code|problem|issue|report|dispute|orders?|cancel|refund)\s*(\d)?[\s.!?]*$/i);
  if (!m) return false;
  const word = m[1]!.toLowerCase();
  // Before payment, "cancel" belongs to whatever they are shopping for.
  if (word === "cancel" && s.step !== "done" && s.step !== "idle") return false;
  const all = await listChatOrders({ shopperKey: sessionKey(s.phone) });
  if (!all.length) return false;
  if (word.startsWith("order")) {
    await say(s, all.map((o) => STATUS[o.stage](o)).join("\n"));
    return true;
  }
  const list = word === "code" ? all.filter((o) => o.stage === "arrived") : all.filter((o) => o.stage !== "released" && o.stage !== "refunded");
  if (!list.length) {
    await say(s, word === "code" ? `Your code comes once the traveler arrives.\n${all.map((o) => STATUS[o.stage](o)).join("\n")}` : `Nothing to report: your orders are settled.`);
    return true;
  }
  const o = list.length === 1 ? list[0] : list[Number(m[2] ?? 0) - 1];
  if (!o) {
    const verb = word === "code" ? "CODE" : "PROBLEM";
    await say(s, `Which one? Text ${verb} and its number, like “${verb} 1”.\n${numbered(list.map((x) => x.item))}`);
    return true;
  }
  if (word === "code") {
    await sendCode(s, o, say, `For ${o.item}:`);
    return true;
  }
  s.problemAsk = o.bidId;
  markSessionDirty();
  const why = word === "cancel" || word === "refund" ? `You’ve already paid for ${o.item}, so a person has to decide that. ` : "";
  await say(s, `${why}What’s wrong with ${o.item}? Reply with a number.\n${numbered(REASONS.map((r) => r.label))}`);
  return true;
}
