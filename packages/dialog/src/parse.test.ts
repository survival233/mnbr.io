import { describe, expect, it } from "vitest";
import { parseDate, parseUsdCents, parseFeeAsk, categoryOf } from "./parse.js";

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

describe("parseFeeAsk, when $20 is offered", () => {
  it.each([
    ["I’d need $35", 3500], ["35", 3500], ["$35.", 3500], ["Can you do $35?", 3500], ["35 dollars", 3500], ["40 bucks and it’s a deal", 4000],
    ["I’ll do it for 40", 4000], ["make it 42.50", 4250], ["ok but I need $35", 3500], ["yes, for $35", 3500], ["no, 35", 3500], ["yes 35", 3500],
    ["$35 instead of $20", 3500], ["$20 is too low, $35", 3500], ["USD35? 35 usd", 3500], ["$1,200", 120_000], ["$5", 500], ["at least 30 please", 3000],
  ])("%s", (text, cents) => expect(parseFeeAsk(text, 2000)).toEqual({ kind: "fee", cents }));

  it.each([
    "I need more", "yes but I need more", "the fee is too low", "$35 or $40", "$35-40", "$35k", "€35", "yes for 35 euros", "35 pounds", "20 is not enough",
    "yes, but $20 isn’t OK", "$99999999", "$0",
  ])("asks again: %s", (text) => expect(parseFeeAsk(text, 2000)).toEqual({ kind: "unclear" }));

  it.each([
    "yes", "Yes please", "ok", "no", "no more", "I don’t want any more requests", "yes, I land on the 5th", "I need 2 days", "yes $20 works", "$20", "20",
    "I arrive Jan 5 at 14:30", "is it 2 books?", "tell me more about it", "",
  ])("not a fee: %s", (text) => expect(parseFeeAsk(text, 2000)).toEqual({ kind: "none" }));
});
