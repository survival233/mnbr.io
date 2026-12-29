import { endOfLocalDay } from "@manebra/shared";

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Accepts "15th August", "aug 15", "15/08", "2026-08-15", "today", "tomorrow", "the 20th". */
export function parseDate(text: string): Date | null {
  const t = text.toLowerCase().trim().replace(/^[,\s]+/, "");
  const now = new Date();
  if (/^today\b/.test(t)) return endOfLocalDay(now);
  if (/^tomorrow\b/.test(t)) return endOfLocalDay(new Date(now.getTime() + 86400_000));
  const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return endOfLocalDay(new Date(+iso[1], +iso[2] - 1, +iso[3]));
  const slash = t.match(/^(\d{1,2})[\/.](\d{1,2})$/);
  const m =
    t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/) ||
    t.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?/);
  let day: number, mon: number;
  if (slash) {
    day = +slash[1];
    mon = +slash[2] - 1;
  } else if (m) {
    day = parseInt(m[1].match(/\d/) ? m[1] : m[2], 10);
    mon = MONTHS[(m[1].match(/\d/) ? m[2] : m[1]).slice(0, 3)]!;
  } else {
    const dayOnly = t.match(/^(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?$/);
    if (!dayOnly) return null;
    day = +dayOnly[1]!;
    mon = now.getMonth();
  }
  let d = endOfLocalDay(new Date(now.getFullYear(), mon, day));
  if (d < now) d = endOfLocalDay(new Date(now.getFullYear() + 1, mon, day));
  return d;
}

export function parseUsdCents(text: string): number | null {
  const n = Math.round(parseFloat(text.replace(/[$,\s]/g, "")) * 100);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export type FeeAsk = { kind: "none" } | { kind: "unclear" } | { kind: "fee"; cents: number };

const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`;
/** The number stops here: not “35k”, “35%”, “35-40” or “1.234”. */
const STOP = String.raw`(?![\w%]|[.,]\d|\s?[-–]\s?\$?\d)`;
const MARKED = new RegExp(String.raw`\$\s?${NUM}${STOP}|(?<![\w$.,–-])${NUM}\s?(?:usdc?|dollars?|bucks?)\b`, "g");
const BARE = new RegExp(String.raw`^(?:about |around |maybe )?${NUM}(?: (?:please|then|instead|works|is fine|ok))?$`);
const ASKED = new RegExp(
  String.raw`\b(?:need|want|for|make it|at least|minimum|take|charge|accept|fee(?: is| of)?|pay me)(?: about| around)? ${NUM}(?: (?:please|then|instead))?$`,
);
const OTHER_MONEY = /[€£¥₵₦]|\d\s?(?:euros?|eur|pounds?|gbp|cedis?|ghs|naira|ngn|rand|zar|cad|aud)\b/;
const WANTS_MORE = /\b(?:more|higher|too (?:low|little|small)|not enough|raise|increase)\b/;
const MAX_FEE_CENTS = 1_000_000;

/**
 * The fee a traveler asks for in reply to an offer: “I’d need $35”, “35”, “ok but for $35”.
 * “unclear” means they want something other than the offer, but not a dollar amount we can be
 * sure of. That must never be read as a yes to the offered fee.
 */
export function parseFeeAsk(text: string, offeredCents: number): FeeAsk {
  const t = text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim().replace(/[\s.!?]+$/, "");
  const more = WANTS_MORE.test(t.replace(/\b(?:no|any) ?more\b|\bmore (?:info|details?|about)\b/g, ""));
  if (OTHER_MONEY.test(t)) return { kind: "unclear" };
  const amounts = new Set<number>();
  for (const m of t.matchAll(MARKED)) amounts.add(parseUsdCents(m[1] ?? m[2]!) ?? 0);
  if (!amounts.size) {
    if (/\$\s?\d/.test(t)) return { kind: "unclear" };
    const rest = t.replace(/^(?:(?:yes|yeah|yep|y|ok|okay|sure|no|nope|n)\b[\s,.!-]*)+(?:but )?/, "");
    const m = rest.match(BARE) ?? rest.match(ASKED);
    if (m) amounts.add(parseUsdCents(m[1]!) ?? 0);
  }
  const named = amounts.size > 0;
  amounts.delete(offeredCents); // “$35 instead of $20”
  if (amounts.size > 1) return { kind: "unclear" };
  const [cents] = amounts;
  if (cents != null) return cents > 0 && cents <= MAX_FEE_CENTS ? { kind: "fee", cents } : { kind: "unclear" };
  return more || (named && /\bnot\b|n't\b/.test(t)) ? { kind: "unclear" } : { kind: "none" };
}

export function categoryOf(itemName: string): string | null {
  const t = itemName.toLowerCase();
  if (/iphone|ipad|laptop|macbook|phone|electronic|console|playstation|xbox|camera|drone|watch|airpod|headphone/.test(t))
    return "electronics";
  if (/shoe|sneaker|cloth|dress|shirt|jean|jacket|bag/.test(t)) return "clothing_shoes";
  if (/perfume|cream|lotion|makeup|cosmetic|skincare/.test(t)) return "cosmetics_sealed";
  if (/book|novel|vinyl|dvd/.test(t)) return "books_media";
  if (/chocolate|snack|coffee|tea|spice|cereal/.test(t)) return "food_sealed_nonperishable";
  return null;
}
