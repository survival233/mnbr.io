/**
 * Applies the customs policies in ../policies to one order. The rules and numbers live
 * there; this file only reads them. No AI model decides any of this.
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
  commercialRates: ByCategory | null;
};

export type Customs = {
  kind: "none" | "personal" | "commercial" | "declined";
  /** Added to the price for customs. Only ever an estimate. */
  chargeCents: number;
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
  /** Price of the whole amount. */
  itemCents: number;
  /** Cities on the traveler’s route. Unknown ones get the rules for everywhere. */
  from?: string | null;
  to?: string | null;
}): Customs {
  const [from, to] = [countryOf(order.from), countryOf(order.to)];
  const policy = { ...everywhere, ...(to ? countries[to] : undefined) };
  const quantity = Number(LINE.exec(order.item)?.[1] ?? 1);
  const pick = (t: ByCategory) => t[categoryOf(order.item.replace(LINE, "")) ?? "other"] ?? t.other;
  const personalLimit = pick(policy.personalLimit);
  const result = (kind: Customs["kind"], chargeCents = 0): Customs => ({ kind, chargeCents, personalLimit });

  if (from && to && (from === to || customsUnions.some((u) => u.includes(from) && u.includes(to)))) return result("none");
  if (quantity <= personalLimit) return result("personal");
  if (!policy.commercialRates) return result("declined");
  return result("commercial", Math.ceil((Math.max(0, order.itemCents) * pick(policy.commercialRates)) / 100));
}

/** What to tell each person, or null when there's nothing to say. */
export function customsNote(c: Customs, who: "shopper" | "traveler"): string | null {
  if (c.kind === "personal") {
    return who === "shopper"
      ? "Customs isn’t included. If this crosses a border, officers there may still charge for it."
      : "The price doesn’t include customs. If you cross a border, you may have to declare this because it’s for someone else, and this order won’t cover a charge.";
  }
  if (c.kind === "commercial") {
    return who === "shopper"
      ? "That’s more than a personal amount, so the price includes a customs estimate. The real charge may differ."
      : "This is more than a personal amount, so you’d have to declare it at customs. The order includes an estimate for that, but the real charge may differ.";
  }
  return null;
}
