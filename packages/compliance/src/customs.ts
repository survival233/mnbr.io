/**
 * Applies the customs policies in ../policies to one order. The rules and numbers live
 * there; this file only reads them. No AI model decides any of this.
 *
 * MNBR never adds customs to a price. The traveler is responsible for it, and both people are
 * told so before they agree.
 *
 * Both agents work it out from the same order line and city, so the shopper and the traveler
 * are always told the same thing.
 */
import { categoryOf } from "@manebra/dialog";
import { placeMetro } from "@manebra/geo";
import { countries, customsUnions, everywhere } from "../policies/index";

/** Amounts by item category. `other` covers every category not listed. */
type ByCategory = Readonly<Record<string, number> & { other: number }>;

export type CustomsPolicy = {
  personalLimit: ByCategory;
};

export type Customs = {
  kind: "none" | "personal" | "declined";
  /** The most of this item that counts as a personal amount. */
  personalLimit: number;
};

const LINE = /^(\d{1,4}) × /;

/** How an order names its item, so the quantity travels with it: "2 × Hoodie". */
export const orderLine = (title: string, quantity: number) => (quantity > 1 ? `${quantity} × ${title}` : title);

const countryOf = (city?: string | null) => (city && placeMetro(city)?.country) || null;

export function customsFor(order: {
  /** From `orderLine`. */
  item: string;
  /** Cities on the traveler’s route. Unknown ones get the rules for everywhere. */
  from?: string | null;
  to?: string | null;
}): Customs {
  const [from, to] = [countryOf(order.from), countryOf(order.to)];
  const policy = { ...everywhere, ...(to ? countries[to] : undefined) };
  const quantity = Number(LINE.exec(order.item)?.[1] ?? 1);
  const pick = (t: ByCategory) => t[categoryOf(order.item.replace(LINE, "")) ?? "other"] ?? t.other;
  const personalLimit = pick(policy.personalLimit);
  const result = (kind: Customs["kind"]): Customs => ({ kind, personalLimit });

  if (from && to && (from === to || customsUnions.some((u) => u.includes(from) && u.includes(to)))) return result("none");
  return result(quantity <= personalLimit ? "personal" : "declined");
}

/** What to tell each person before they agree, or null when no customs applies. */
export function customsNote(c: Customs, who: "shopper" | "traveler"): string | null {
  if (c.kind === "none") return null;
  return who === "shopper"
    ? "The price doesn’t include customs. If there’s a charge at the border, your traveler is responsible for it."
    : "You’re responsible for customs, and the price doesn’t include it. If you cross a border, you may have to declare this because it’s for someone else, and everything in your bags can count toward your limit. Check the rules first, and only say yes if your earnings cover any charge.";
}
