import { describe, expect, it } from "vitest";
import { countries, everywhere } from "../policies/index";
import { customsFor, customsNote, orderLine } from "./customs";

const phones = (quantity: number, to: string, from?: string) =>
  customsFor({ item: orderLine("Apple iPhone 17", quantity), to, from });

describe("customs policies", () => {
  it.each([["Lagos", "Paris"], ["Accra", "New York"], ["Paris", "New York"], ["New York", "Accra"], ["Smallville", undefined]])(
    "takes a personal amount going to %s", (to, from) => {
      for (const n of [1, 2]) expect(phones(n, to, from)).toEqual({ kind: "personal", personalLimit: 2 });
    });

  it("declines a larger amount everywhere, with nothing to charge", () => {
    for (const to of ["Accra", "Tema", "Lagos", "Paris", "Smallville"]) expect(phones(3, to, "New York")).toEqual({ kind: "declined", personalLimit: 2 });
  });

  it("has no customs inside one country or the EU", () => {
    expect(phones(10, "Los Angeles", "New York").kind).toBe("none");
    expect(phones(10, "Kumasi", "Accra")).toMatchObject({ kind: "none" });
    expect(phones(10, "Madrid", "Paris").kind).toBe("none");
    expect(phones(10, "London", "Paris").kind).toBe("declined");
  });

  it("uses the limit for the kind of item", () => {
    const books = (n: number) => customsFor({ item: orderLine("Hardcover book", n), to: "Lagos" }).kind;
    expect([books(5), books(6)]).toEqual(["personal", "declined"]);
    expect(customsFor({ item: "4 × Zorblax", to: "Lagos" })).toMatchObject({ kind: "declined", personalLimit: everywhere.personalLimit.other });
  });

  it("tells both people that the traveler handles customs, and never that none is due", () => {
    for (const c of [phones(1, "Accra", "New York"), phones(3, "Accra")]) {
      expect(customsNote(c, "shopper")).toMatch(/doesn’t include customs.*traveler is responsible/);
      expect(customsNote(c, "traveler")).toMatch(/You’re responsible for customs.*may have to declare.*everything in your bags.*only say yes if/);
    }
    expect(customsNote(phones(1, "Kumasi", "Accra"), "shopper")).toBeNull();
  });

  it("has usable numbers in every file", () => {
    for (const p of [everywhere, ...Object.values(countries)]) {
      for (const n of Object.values(p.personalLimit ?? {})) expect(Number.isInteger(n) && n >= 1).toBe(true);
    }
    for (const code of Object.keys(countries)) expect(code).toMatch(/^[A-Z]{2}$/);
  });
});
