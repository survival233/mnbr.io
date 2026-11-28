import { describe, expect, it } from "vitest";
import { fuzzyMatchIndex } from "./fuzzy.js";

const stores = [{ label: "Nike" }, { label: "Adidas" }, { label: "New Balance" }];

describe("fuzzyMatchIndex — ordinals and numbers", () => {
  it("resolves digits, ordinals, words, and 'option N'", () => {
    expect(fuzzyMatchIndex("1", stores)).toBe(0);
    expect(fuzzyMatchIndex("2", stores)).toBe(1);
    expect(fuzzyMatchIndex("second", stores)).toBe(1);
    expect(fuzzyMatchIndex("number 3", stores)).toBe(2);
    expect(fuzzyMatchIndex("#3", stores)).toBe(2);
    expect(fuzzyMatchIndex("option 2", stores)).toBe(1);
    expect(fuzzyMatchIndex("1.", stores)).toBe(0);
  });

  it("ignores an out-of-range number", () => {
    expect(fuzzyMatchIndex("7", stores)).toBeNull();
  });
});

describe("fuzzyMatchIndex — label matching", () => {
  it("matches an exact label", () => {
    expect(fuzzyMatchIndex("nike", stores)).toBe(0);
    expect(fuzzyMatchIndex("adidas", stores)).toBe(1);
  });

  it("matches a label that contains the needle", () => {
    expect(fuzzyMatchIndex("balance", stores)).toBe(2);
  });

  it("matches around filler words (the/store/go with)", () => {
    expect(fuzzyMatchIndex("go with adidas", stores)).toBe(1);
    expect(fuzzyMatchIndex("the nike one", stores)).toBe(0);
  });

  it("returns null when nothing is close", () => {
    expect(fuzzyMatchIndex("zzzzz", stores)).toBeNull();
    expect(fuzzyMatchIndex("x", stores)).toBeNull(); // too short after cleanup
  });
});

describe("fuzzyMatchIndex — haystack vs labelOnly", () => {
  const skus = [
    { label: "A", haystack: "apple airpods pro" },
    { label: "B", haystack: "sony wh headphones" },
  ];

  it("matches text found only in the haystack by default", () => {
    expect(fuzzyMatchIndex("headphones", skus)).toBe(1);
    expect(fuzzyMatchIndex("airpods", skus)).toBe(0);
  });

  it("ignores the haystack when labelOnly is set", () => {
    expect(fuzzyMatchIndex("headphones", skus, { labelOnly: true })).toBeNull();
  });
});
