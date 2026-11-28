/**
 * Landed-cost + customs-risk estimator (v0).
 *
 * WHY THIS EXISTS — the trust gap it closes:
 * MNBR funds an escrow so the traveler is never out of pocket. Until now the
 * funded amount was item + sales tax + traveler reward (see
 * `@manebra/dialog` recapTotalCents). It did NOT include destination import
 * charges. A traveler stopped at customs and billed duty was stranded — the
 * exact failure that breaks the trust layer. This module estimates that duty up
 * front and folds it into the escrow amount, so the money is already there.
 *
 * DESIGN (matches the build-brief discipline):
 *  - A pure, typed FUNCTION, not an LLM prompt. The LLM never decides duty.
 *  - Unit-tested against known category × corridor × value combinations
 *    (landed-cost.test.ts is the eval set; it must pass in CI).
 *  - The rate table is a transparent v0 ESTIMATE, intentionally conservative
 *    (over-fund rather than strand), keyed by the one beachhead corridor
 *    (US ↔ Ghana). It is a seam: swap `CORRIDOR_DUTY` for a live tariff source
 *    (or a per-HS-code lookup) without touching callers. `source` marks the
 *    provenance so the UI can label it "estimate".
 *
 * NOT tax/customs advice. The numbers are a funding buffer, not a filing.
 */
import { ALWAYS_REVIEW_CATEGORIES, type TripDirection } from "@manebra/shared";

export type CustomsRiskLevel = "low" | "medium" | "high";

export interface CustomsRisk {
  riskLevel: CustomsRiskLevel;
  /** Likely needs a formal customs entry (a broker / declaration), not informal carry. */
  requiresFormalEntry: boolean;
  /** Estimated destination import charges (duty + VAT + levies), in cents. */
  estimatedDutyCents: number;
  /** The combined rate applied to the dutiable value, in basis points. */
  dutyRateBps: number;
  /** Value at/under which no duty is charged (destination de-minimis), in cents. */
  deMinimisCents: number;
  /** Machine-readable reasons, aligned with the matching/compliance codes. */
  reasons: string[];
  /** Provenance of the estimate — lets the UI label it and lets us swap the source. */
  source: "v0-estimate-table";
}

export interface LandedCostInput {
  /** Item price × quantity, in cents. */
  itemCents: number;
  /** Origin sales tax, in cents (already computed by the quote). */
  taxCents: number;
  /** What the shopper agreed to pay the traveler, in cents. */
  travelerRewardCents: number;
  category: string;
  direction: TripDirection;
  quantity: number;
  /** Optional platform fee, in cents. v0 charges none, so this defaults to 0. */
  platformFeeCents?: number;
}

export interface LandedCost {
  itemCents: number;
  taxCents: number;
  travelerRewardCents: number;
  platformFeeCents: number;
  estimatedDutyCents: number;
  /** item + tax + reward + platform fee + estimated duty. The escrow amount. */
  totalCents: number;
  risk: CustomsRisk;
}

/**
 * Per-corridor duty model. Rates are a COMBINED buffer (import duty + VAT +
 * levies) applied to the item value above the destination de-minimis — a
 * deliberate over-estimate so the traveler isn't stranded. Replace with a live
 * tariff lookup when one is wired; callers don't change.
 */
interface CorridorDutyModel {
  /** At/under this item value, no duty is charged (destination de-minimis). */
  deMinimisCents: number;
  /** At/above this item value, the shipment likely needs a formal entry. */
  formalEntryCents: number;
  /** Combined import-charge rate (bps) by category. */
  rateByCategoryBps: Record<string, number>;
  /** Used when the category isn't in the table. */
  defaultRateBps: number;
}

/**
 * v0 estimate table — US ↔ Ghana beachhead corridor only.
 *
 * us_to_gh (into Ghana): Ghana levies import duty + 15% VAT + levies from a low
 * value, so de-minimis is effectively 0 and the combined buffers run high.
 * gh_to_us (into the US): the US personal de-minimis is USD 800; under it, duty
 * is 0. Above it, category rates apply (US textile duties are notably high).
 */
export const CORRIDOR_DUTY: Readonly<Record<TripDirection, CorridorDutyModel>> = {
  us_to_gh: {
    deMinimisCents: 0,
    formalEntryCents: 250_000, // ~USD 2,500
    rateByCategoryBps: {
      electronics: 3000,
      clothing_shoes: 2500,
      cosmetics_sealed: 3500,
      books_media: 500,
      food_sealed_nonperishable: 2500,
    },
    defaultRateBps: 3000,
  },
  gh_to_us: {
    deMinimisCents: 80_000, // USD 800 personal de-minimis
    formalEntryCents: 250_000, // ~USD 2,500 formal-entry threshold
    rateByCategoryBps: {
      textiles_kente: 1600,
      crafts_nonrestricted: 0,
      foodstuffs_cbp_permitted: 0,
    },
    defaultRateBps: 1000,
  },
};

function rateBpsFor(model: CorridorDutyModel, category: string): number {
  return model.rateByCategoryBps[category] ?? model.defaultRateBps;
}

/**
 * Estimate destination import charges and the customs-risk level for one item
 * on one corridor. Pure and synchronous — no I/O, no LLM.
 */
export function assessCustomsRisk(args: {
  category: string;
  direction: TripDirection;
  itemValueCents: number;
}): CustomsRisk {
  const model = CORRIDOR_DUTY[args.direction];
  const itemValueCents = Math.max(0, Math.round(args.itemValueCents));
  const dutyRateBps = rateBpsFor(model, args.category);
  const dutiableCents = Math.max(0, itemValueCents - model.deMinimisCents);
  const estimatedDutyCents = Math.round((dutiableCents * dutyRateBps) / 10_000);

  const requiresFormalEntry = itemValueCents >= model.formalEntryCents;
  const alwaysReview = ALWAYS_REVIEW_CATEGORIES.includes(args.category);

  const reasons: string[] = [];
  if (requiresFormalEntry) reasons.push("exceeds_formal_entry_threshold");
  if (alwaysReview) reasons.push("always_review_category");
  if (estimatedDutyCents > 0) reasons.push("dutiable");
  if (itemValueCents <= model.deMinimisCents) reasons.push("under_de_minimis");

  const riskLevel: CustomsRiskLevel =
    requiresFormalEntry || alwaysReview ? "high" : estimatedDutyCents > 0 ? "medium" : "low";

  return {
    riskLevel,
    requiresFormalEntry,
    estimatedDutyCents,
    dutyRateBps,
    deMinimisCents: model.deMinimisCents,
    reasons,
    source: "v0-estimate-table",
  };
}

/**
 * The escrow-funding amount, with estimated duty folded in. The escrow must be
 * funded from `totalCents` so the traveler is covered at the border.
 */
export function estimateLandedCost(input: LandedCostInput): LandedCost {
  const itemCents = Math.max(0, Math.round(input.itemCents));
  const taxCents = Math.max(0, Math.round(input.taxCents));
  const travelerRewardCents = Math.max(0, Math.round(input.travelerRewardCents));
  const platformFeeCents = Math.max(0, Math.round(input.platformFeeCents ?? 0));

  const risk = assessCustomsRisk({
    category: input.category,
    direction: input.direction,
    itemValueCents: itemCents,
  });

  const totalCents =
    itemCents + taxCents + travelerRewardCents + platformFeeCents + risk.estimatedDutyCents;

  return {
    itemCents,
    taxCents,
    travelerRewardCents,
    platformFeeCents,
    estimatedDutyCents: risk.estimatedDutyCents,
    totalCents,
    risk,
  };
}
