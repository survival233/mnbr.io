/**
 * Orders paid on MNBR's deal page, from the traveler's side. They are paid into a wallet the
 * traveler already owns, with test money, so nothing here may buy anything with a real card.
 */
import { formatUsd } from "@manebra/shared";
import {
  cancelTextDeal, dealPageUrl, listTextDeals, notifyTextDeals, textDealLink, UNPAID,
  type TextDeal, type TextDealNews, type TextDealNow,
} from "@manebra/db";
import { travelerChats } from "./deliveries.mts";
import { sessionKey, type Session } from "./session.mts";

type Say = (s: Session, ...bubbles: string[]) => Promise<void>;

const link = (d: TextDeal) => textDealLink(dealPageUrl()!, d.id, "traveler");
const payout = (d: TextDeal) => formatUsd(d.itemCostCents + d.travelerFeeCents);
const date = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

async function wording(d: TextDeal, news: TextDealNews): Promise<string[]> {
  switch (news) {
    case "start":
      return [
        `You’ll get ${payout(d)} in test USDC for ${d.item}, paid into a wallet you already own. Connect it with this link. It’s only for you, so don’t share it:`,
        await link(d),
        `Don’t buy the item until I tell you the money is locked. Text DEAL for a new link, or CANCEL if you can’t bring it.`,
      ];
    case "networks":
      return [`You and the shopper can’t use the same network yet, so ${d.item} can’t be paid for. If you can use another one, add it here:`, await link(d)];
    case "approve":
      return [`The shopper is ready. Approve the deal for ${d.item} here, so they can pay:`, await link(d)];
    case "funded":
      return [
        `The shopper’s money for ${d.item} is locked. This is a test, so don’t spend real money: act as if you bought it.\n` +
          `Bring it to ${d.toCity} by ${date(d.deliverBy)}. When you hand it over, ask the shopper to confirm it on their link. Text DEAL if you need yours.`,
      ];
    case "confirmed":
      return [`The shopper confirmed they have ${d.item}. You’ll get ${payout(d)} in test USDC in about 48 hours, unless they report a problem.`];
    case "disputed":
      return [`The shopper reported a problem with ${d.item}, so your payment is on hold until it’s decided.`];
    case "paid":
      return [`You’ve been paid ${payout(d)} in test USDC for ${d.item}.`];
    case "refunded":
      return [`${d.item} was refunded to the shopper, so you won’t be paid for it.`];
    case "canceled":
      return [`The order for ${d.item} was called off before anyone paid. Don’t buy it.`];
    case "pay": case "claimed":
      return [];
  }
}

export async function syncPageDeals(say: Say): Promise<void> {
  if (!dealPageUrl()) return;
  const find = travelerChats();
  await notifyTextDeals("traveler", async (d, news) => {
    const s = await find(d.travelerKey);
    if (!s) return false;
    await say(s, ...(await wording(d, news)));
    return true;
  });
}

const STATUS: Record<string, (d: TextDealNow) => string> = {
  wallets: () => "not paid yet. You and the shopper each need to connect a wallet. Don’t buy it.",
  traveler: () => "waiting for you to approve the deal. Don’t buy it yet.",
  buyer: () => "waiting for the shopper to pay. Don’t buy it yet.",
  sending: () => "the shopper’s payment is on its way. Don’t buy it yet.",
  securing: () => "the shopper’s payment is being made final. Don’t buy it yet.",
  funded: (d) => `the money is locked. Bring it to ${d.toCity} by ${date(d.deliverBy)}. From that day you can also say it was delivered on your link. Cancelling there refunds the shopper.`,
  claimed: () => "you said it was delivered. The shopper has 7 days to answer. If they don’t, you’re paid.",
  confirmed: () => "the shopper confirmed it. You’re paid 48 hours after that unless they report a problem.",
  disputed: () => "the shopper reported a problem. Your payment is on hold until it’s decided.",
  paying: () => "your payment is being made final.",
  refunding: () => "the shopper’s refund is being made final.",
};

async function describe(s: Session, deals: TextDealNow[], say: Say) {
  for (const d of deals.slice(-5)) await say(s, `${d.item}: ${STATUS[d.state]?.(d) ?? "finished."}`, await link(d));
}

/** True if the text was about a deal paid on the deal page, and has been answered. */
export async function onPageDealText(s: Session, text: string, say: Say): Promise<boolean> {
  if (!dealPageUrl()) return false;
  const m = text.trim().match(/^(?:my |the |i(?:’|'|)?(?:ve)? )?(deals?|orders?|link|status|problem|issue|bought|purchased|landed|arrived|delivered|cancel)(?: it)?\s*(\d)?[\s.!?]*$/i);
  if (!m) return false;
  const all = await listTextDeals({ travelerKey: sessionKey(s.phone) });
  if (!all.length) return false;
  if (!/^cancel/i.test(m[1]!)) {
    await describe(s, all, say);
    return true;
  }
  const open = all.filter((d) => UNPAID.includes(d.state));
  const pick = open.length === 1 ? open[0] : open[Number(m[2] ?? 0) - 1];
  if (!open.length) return false; // "cancel" is about something else, such as a trip
  if (!pick) await say(s, `Which one? Text CANCEL and its number, like “CANCEL 1”.\n${open.map((d, i) => `${i + 1}. ${d.item}`).join("\n")}`);
  else if (await cancelTextDeal(pick.id, "traveler")) await say(s, `OK, you’re not bringing ${pick.item}. I’ll tell the shopper.`);
  else await describe(s, [pick], say);
  return true;
}
