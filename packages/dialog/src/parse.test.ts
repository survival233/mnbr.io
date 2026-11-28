import { describe, expect, it } from "vitest";
import { parseDate, parseUsdCents, categoryOf } from "./parse.js";

describe("parseDate", () => {
  it("handles today / tomorrow relative to now", () => {
    const now = new Date();
    const today = parseDate("today")!;
    expect(today).toBeInstanceOf(Date);
    expect(today.getDate()).toBe(now.getDate());

    const tomorrow = parseDate("tomorrow")!;
    const expected = new Date(now.getTime() + 86_400_000);
    expect(tomorrow.getDate()).toBe(expected.getDate());
  });

  it("parses an explicit ISO date exactly (no year bump)", () => {
    const d = parseDate("2026-08-15")!;
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(7); // August
    expect(d.getDate()).toBe(15);
  });

  it("parses '15th August' and 'aug 15' to the same day/month", () => {
    for (const s of ["15th August", "aug 15", "August 15th"]) {
      const d = parseDate(s)!;
      expect(d, s).not.toBeNull();
      expect(d.getMonth(), s).toBe(7);
      expect(d.getDate(), s).toBe(15);
    }
  });

  it("parses numeric day/month (15/08)", () => {
    const d = parseDate("15/08")!;
    expect(d.getMonth()).toBe(7);
    expect(d.getDate()).toBe(15);
  });

  it("parses a bare day ('the 20th')", () => {
    const d = parseDate("the 20th")!;
    expect(d.getDate()).toBe(20);
  });

  it("returns a future date — a past month rolls to next year", () => {
    const d = parseDate("jan 2")!; // January is in the past for most of the year
    expect(d.getTime()).toBeGreaterThan(Date.now() - 86_400_000);
  });

  it("returns null for junk", () => {
    expect(parseDate("banana")).toBeNull();
    expect(parseDate("")).toBeNull();
  });
});

describe("parseUsdCents", () => {
  it("parses dollar strings to cents", () => {
    expect(parseUsdCents("$20")).toBe(2_000);
    expect(parseUsdCents("20")).toBe(2_000);
    expect(parseUsdCents("$20.99")).toBe(2_099);
    expect(parseUsdCents("1,234.50")).toBe(123_450);
    expect(parseUsdCents("  $1,000 ")).toBe(100_000);
  });

  it("rejects zero, negative, or non-numeric amounts", () => {
    expect(parseUsdCents("$0")).toBeNull();
    expect(parseUsdCents("0.00")).toBeNull();
    expect(parseUsdCents("-5")).toBeNull();
    expect(parseUsdCents("free")).toBeNull();
  });
});

describe("categoryOf", () => {
  it("maps item names to the approved category slugs", () => {
    expect(categoryOf("iPhone 15 Pro")).toBe("electronics");
    expect(categoryOf("AirPods Pro 2")).toBe("electronics");
    expect(categoryOf("Nike Pegasus sneakers")).toBe("clothing_shoes");
    expect(categoryOf("Chanel perfume")).toBe("cosmetics_sealed");
    expect(categoryOf("Dune novel")).toBe("books_media");
    expect(categoryOf("dark chocolate bar")).toBe("food_sealed_nonperishable");
  });

  it("returns null when nothing matches", () => {
    expect(categoryOf("mystery widget")).toBeNull();
  });
});
