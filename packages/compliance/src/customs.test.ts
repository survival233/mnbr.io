import { describe, expect, it } from "vitest";
import { countries, everywhere } from "../policies/index";
import { customsFor, customsNote, orderLine } from "./customs";

const phones = (quantity: number, to: string, from?: string) =>
  customsFor({ item: orderLine("Apple iPhone 17", quantity), itemCents: 10_000 * quantity, to, from });

describe("customs policies", () => {
  it.each([["Lagos", "Paris"], ["Accra", "New York"], ["Paris", "New York"], ["New York", "Accra"], ["Smallville", undefined]])(
    "adds nothing for a personal amount going to %s", (to, from) => {
      for (const n of [1, 2]) expect(phones(n, to, from)).toEqual({ kind: "personal", chargeCents: 0, personalLimit: 2 });
    });

  it("adds Ghana's estimate only for a larger amount going into Ghana", () => {
    expect(phones(3, "Accra", "New York")).toMatchObject({ kind: "commercial", chargeCents: 9_000 });
    expect(phones(3, "Tema")).toMatchObject({ kind: "commercial", chargeCents: 9_000 });
    expect(phones(3, "New York", "Accra")).toMatchObject({ kind: "declined", chargeCents: 0 });
  });

  it("never uses one country's rates for another", () => {
    for (const to of ["Lagos", "Paris", "Smallville"]) expect(phones(3, to, "New York")).toMatchObject({ kind: "declined", chargeCents: 0 });
  });

  it("has no customs inside one country or the EU", () => {
    expect(phones(10, "Los Angeles", "New York").kind).toBe("none");
    expect(phones(10, "Kumasi", "Accra")).toMatchObject({ kind: "none", chargeCents: 0 });
    expect(phones(10, "Madrid", "Paris").kind).toBe("none");
    expect(phones(10, "London", "Paris").kind).toBe("declined");
  });

  it("uses the limit for the kind of item", () => {
    const books = (n: number) => customsFor({ item: orderLine("Hardcover book", n), itemCents: 1, to: "Lagos" }).kind;
    expect([books(5), books(6)]).toEqual(["personal", "declined"]);
    expect(customsFor({ item: "4 × Zorblax", itemCents: 1, to: "Lagos" })).toMatchObject({ kind: "declined", personalLimit: everywhere.personalLimit.other });
  });

  it("never tells anyone that no customs is due", () => {
    const personal = phones(1, "Accra", "New York");
    expect(customsNote(personal, "shopper")).toMatch(/isn’t included.*may still charge/);
    expect(customsNote(personal, "traveler")).toMatch(/may have to declare.*won’t cover a charge/);
    expect(customsNote(phones(3, "Accra"), "traveler")).toMatch(/have to declare/);
    expect(customsNote(phones(1, "Kumasi", "Accra"), "shopper")).toBeNull();
  });

  it("has usable numbers in every file", () => {
    for (const p of [everywhere, ...Object.values(countries)]) {
      for (const n of Object.values(p.personalLimit ?? {})) expect(Number.isInteger(n) && n >= 1).toBe(true);
      for (const n of Object.values(p.commercialRates ?? {})) expect(n >= 0 && n <= 100).toBe(true);
    }
    for (const code of Object.keys(countries)) expect(code).toMatch(/^[A-Z]{2}$/);
  });
});
