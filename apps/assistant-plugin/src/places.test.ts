import { describe, expect, it } from "vitest";
import { earliestToday, fromDay, Refused, toCountry, toDay, toPlace } from "./places";

describe("places", () => {
  it("treats towns served by one airport city as the same place", () => {
    expect(toPlace("Tema", "GH").metro).toBe(toPlace("Accra", "gh").metro);
    expect(toPlace("Newark", "US").metro).toBe(toPlace("JFK", "US").metro);
    expect(toPlace("Tema", "GH").city).toBe("Tema");
    expect(toPlace("Newark", "US").city).toBe("Newark");
    expect(toPlace("EWR", "US")).toEqual({ city: "New York", country: "US", metro: "new_york" });
    expect(toPlace("ACC", "GH").city).toBe("Accra");
  });
  it("never mixes up cities that share a name", () => {
    expect(toPlace("London", "CA").metro).not.toBe(toPlace("London", "UK").metro);
    expect(toPlace("London", "UK")).toEqual(toPlace("London", "GB"));
  });
  it("works for cities it has never heard of", () => {
    expect(toPlace("Ouagadougou", "BF").metro).toBe("ouagadougou_bf");
    expect(toPlace("Bogotá", "CO").metro).toBe(toPlace("bogota", "CO").metro);
  });
  it("refuses what it can't read", () => {
    for (const [c, k] of [["Accra, Ghana", "GH"], ["東京", "JP"], ["Accra", "ZZ"], ["Paris", "EU"], ["Accra", "Ghana"], ["", "GH"], ["<b>", "US"]]) {
      expect(() => toPlace(c!, k!), `${c} ${k}`).toThrow(Refused);
    }
    expect(toCountry("us")).toBe("US");
  });
  it("accepts only real dates", () => {
    expect(fromDay(toDay("2028-02-29", "x"))).toBe("2028-02-29");
    for (const d of ["2027-02-29", "2027-13-01", "01/02/2027", "2027-1-2", ""]) expect(() => toDay(d, "x")).toThrow(Refused);
  });
  it("accepts today wherever the person is", () => {
    // 01:00 UTC on the 26th is still the 25th in the Americas.
    expect(fromDay(earliestToday(Date.parse("2026-12-26T01:00:00Z")))).toBe("2026-12-25");
    expect(fromDay(earliestToday(Date.parse("2026-12-26T13:00:00Z")))).toBe("2026-12-26");
  });
});
