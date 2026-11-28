import { describe, expect, it } from "vitest";
import { computeFees, formatUsd, COMMISSION_RATE_BPS, MVP_CURRENCY } from "./money.js";

describe("computeFees", () => {
  it("adds a 15% commission on the subtotal (item + traveler fee)", () => {
    const f = computeFees(10_000, 2_000); // $100 item + $20 fee
    expect(f.subtotalCents).toBe(12_000);
    // round(12000 * 1500 / 10000) = round(1800.0) = 1800
    expect(f.commissionCents).toBe(1_800);
    expect(f.totalCents).toBe(13_800);
    expect(f.currency).toBe(MVP_CURRENCY);
    expect(COMMISSION_RATE_BPS).toBe(1_500);
  });

  it("rounds the commission half-up to the nearest cent", () => {
    // subtotal 10001 → 10001 * 1500 / 10000 = 1500.15 → rounds to 1500
    expect(computeFees(10_001, 0).commissionCents).toBe(1_500);
    // subtotal 10 → 10 * 1500 / 10000 = 1.5 → half-up → 2
    expect(computeFees(10, 0).commissionCents).toBe(2);
  });

  it("allows a zero traveler fee but rejects a zero item cost", () => {
    expect(computeFees(5_000, 0).subtotalCents).toBe(5_000);
    expect(() => computeFees(0, 1_000)).toThrow(/greater than zero/);
  });

  it("rejects negative or non-integer cents", () => {
    expect(() => computeFees(-1, 0)).toThrow(RangeError);
    expect(() => computeFees(100.5, 0)).toThrow(RangeError);
    expect(() => computeFees(100, -5)).toThrow(RangeError);
    expect(() => computeFees(100, 1.1)).toThrow(RangeError);
  });
});

describe("formatUsd", () => {
  it("formats cents as dollars with two decimals and thousands separators", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(5)).toBe("$0.05");
    expect(formatUsd(100)).toBe("$1.00");
    expect(formatUsd(12_345)).toBe("$123.45");
    expect(formatUsd(100_000)).toBe("$1,000.00");
    expect(formatUsd(1_234_567)).toBe("$12,345.67");
  });

  it("rejects negative or non-integer cents", () => {
    expect(() => formatUsd(-1)).toThrow(RangeError);
    expect(() => formatUsd(10.5)).toThrow(RangeError);
  });
});
