import { describe, expect, it } from "vitest";
import {
  assessCustomsRisk,
  estimateLandedCost,
  CORRIDOR_DUTY,
} from "./landed-cost.js";

/**
 * Eval set (build-brief §5): known category × corridor × value combinations.
 * These lock the v0 rate model. Changing CORRIDOR_DUTY must change these
 * expectations in the same commit — that is the point. If a number here moves,
 * the escrow-funding amount moved too.
 */
describe("assessCustomsRisk — US → Ghana (into Ghana, de-minimis 0)", () => {
  it("electronics $100 → 30% duty, medium risk", () => {
    const r = assessCustomsRisk({ category: "electronics", direction: "us_to_gh", itemValueCents: 10_000 });
    expect(r.estimatedDutyCents).toBe(3_000); // 30% of $100
    expect(r.dutyRateBps).toBe(3000);
    expect(r.riskLevel).toBe("medium");
    expect(r.requiresFormalEntry).toBe(false);
    expect(r.reasons).toContain("dutiable");
  });

  it("books_media $50 → low 5% buffer, still medium (dutiable)", () => {
    const r = assessCustomsRisk({ category: "books_media", direction: "us_to_gh", itemValueCents: 5_000 });
    expect(r.estimatedDutyCents).toBe(250); // 5% of $50
    expect(r.riskLevel).toBe("medium");
  });

  it("unknown category falls back to the corridor default rate", () => {
    const r = assessCustomsRisk({ category: "mystery_box", direction: "us_to_gh", itemValueCents: 10_000 });
    expect(r.dutyRateBps).toBe(CORRIDOR_DUTY.us_to_gh.defaultRateBps);
    expect(r.estimatedDutyCents).toBe(3_000);
  });

  it("high-value item crosses the formal-entry threshold → high risk", () => {
    const r = assessCustomsRisk({ category: "electronics", direction: "us_to_gh", itemValueCents: 300_000 });
    expect(r.requiresFormalEntry).toBe(true);
    expect(r.riskLevel).toBe("high");
    expect(r.reasons).toContain("exceeds_formal_entry_threshold");
  });
});

describe("assessCustomsRisk — Ghana → US (into US, de-minimis $800)", () => {
  it("crafts under $800 → no duty, low risk", () => {
    const r = assessCustomsRisk({ category: "crafts_nonrestricted", direction: "gh_to_us", itemValueCents: 20_000 });
    expect(r.estimatedDutyCents).toBe(0);
    expect(r.riskLevel).toBe("low");
    expect(r.reasons).toContain("under_de_minimis");
  });

  it("textiles over $800 → duty on the amount above de-minimis", () => {
    // $1,000 item; $800 de-minimis → $200 dutiable × 16% = $32
    const r = assessCustomsRisk({ category: "textiles_kente", direction: "gh_to_us", itemValueCents: 100_000 });
    expect(r.estimatedDutyCents).toBe(3_200);
    expect(r.riskLevel).toBe("medium");
    expect(r.reasons).toContain("dutiable");
    expect(r.reasons).not.toContain("under_de_minimis");
  });

  it("always-review foodstuffs → high risk even when duty is 0", () => {
    const r = assessCustomsRisk({ category: "foodstuffs_cbp_permitted", direction: "gh_to_us", itemValueCents: 10_000 });
    expect(r.estimatedDutyCents).toBe(0);
    expect(r.riskLevel).toBe("high");
    expect(r.reasons).toContain("always_review_category");
  });
});

describe("invariants", () => {
  it("duty is non-decreasing in item value", () => {
    const lo = assessCustomsRisk({ category: "electronics", direction: "us_to_gh", itemValueCents: 5_000 });
    const hi = assessCustomsRisk({ category: "electronics", direction: "us_to_gh", itemValueCents: 50_000 });
    expect(hi.estimatedDutyCents).toBeGreaterThanOrEqual(lo.estimatedDutyCents);
  });

  it("negative / NaN-ish inputs clamp to 0, never negative duty", () => {
    const r = assessCustomsRisk({ category: "electronics", direction: "us_to_gh", itemValueCents: -500 });
    expect(r.estimatedDutyCents).toBe(0);
  });
});

describe("estimateLandedCost — escrow amount derivation", () => {
  it("folds estimated duty into the total the escrow funds", () => {
    const lc = estimateLandedCost({
      itemCents: 10_000, // $100 electronics
      taxCents: 800, // 8% sales tax
      travelerRewardCents: 5_000, // $50 reward
      category: "electronics",
      direction: "us_to_gh",
      quantity: 1,
    });
    expect(lc.estimatedDutyCents).toBe(3_000); // 30% of $100
    // item + tax + reward + fee(0) + duty = 10000 + 800 + 5000 + 0 + 3000
    expect(lc.totalCents).toBe(18_800);
    expect(lc.platformFeeCents).toBe(0);
  });

  it("no duty under de-minimis → total is item + tax + reward", () => {
    const lc = estimateLandedCost({
      itemCents: 20_000,
      taxCents: 0,
      travelerRewardCents: 4_000,
      category: "crafts_nonrestricted",
      direction: "gh_to_us",
      quantity: 1,
    });
    expect(lc.estimatedDutyCents).toBe(0);
    expect(lc.totalCents).toBe(24_000);
    expect(lc.risk.riskLevel).toBe("low");
  });

  it("honors an explicit platform fee when one is passed", () => {
    const lc = estimateLandedCost({
      itemCents: 10_000,
      taxCents: 0,
      travelerRewardCents: 0,
      category: "books_media",
      direction: "us_to_gh",
      quantity: 1,
      platformFeeCents: 500,
    });
    // duty = 5% of 100 = 500; total = 10000 + 0 + 0 + 500 + 500
    expect(lc.estimatedDutyCents).toBe(500);
    expect(lc.totalCents).toBe(11_000);
  });
});
