import { describe, expect, it } from "vitest";
import {
  resolveMetro,
  resolveHub,
  hubCity,
  guestTown,
  sameMetro,
  destinationMetro,
  placeMetro,
  hubIata,
  metroAirports,
  countryCities,
  resolveAirportInMetro,
} from "./resolve";

describe("resolveMetro", () => {
  it("maps IATA, city, and airport name to one metro", () => {
    expect(resolveMetro("ACC")?.id).toBe("accra");
    expect(resolveMetro("Accra")?.id).toBe("accra");
    expect(resolveMetro("Kotoka")?.id).toBe("accra");
    expect(resolveMetro("JFK")?.id).toBe(resolveMetro("New York")?.id);
  });

  it("does not treat a different hub city as the same metro", () => {
    expect(sameMetro("Accra", "Kumasi")).toBe(false);
    expect(sameMetro("Lagos", "Accra")).toBe(false);
    expect(sameMetro("San José", "Buenos Aires")).toBe(false);
  });

  it("groups catchment towns with their hub airport", () => {
    expect(sameMetro("Tema", "Accra")).toBe(true);
    expect(sameMetro("Tema", "ACC")).toBe(true);
    expect(sameMetro("Brooklyn", "New York")).toBe(true);
    expect(sameMetro("Escazú", "SJO")).toBe(true);
    expect(sameMetro("Quilmes", "Buenos Aires")).toBe(true);
    expect(hubCity("Tema")).toBe("Accra");
    expect(guestTown("Tema")).toBe("Tema");
    expect(guestTown("ACC")).toBe("Accra");
    expect(resolveHub("Tema")?.id).toBe("accra");
    expect(resolveHub("Nairobi")?.id).toBe("nairobi");
    expect(resolveHub("Springfield")).toBeNull();
  });

  it("matches the same unknown city to itself", () => {
    expect(sameMetro("Nairobi", "nairobi")).toBe(true);
    expect(resolveMetro("Nairobi")?.city).toBe("Nairobi");
  });

  it("resolves San José and Buenos Aires", () => {
    expect(resolveMetro("SJO")?.id).toBe("san_jose");
    expect(sameMetro("San José", "SJO")).toBe(true);
    expect(resolveMetro("EZE")?.id).toBe("buenos_aires");
    expect(sameMetro("Buenos Aires", "AEP")).toBe(true);
  });
});

describe("destinationMetro — any geo city, guest names never IATA", () => {
  it("commits Lagos, London, Kumasi, New York, Accra from natural utterances", () => {
    expect(destinationMetro("I'm going to Lagos")?.city).toBe("Lagos");
    expect(destinationMetro("London")?.city).toBe("London");
    expect(destinationMetro("Kumasi")?.city).toBe("Kumasi");
    expect(destinationMetro("New York")?.city).toBe("New York");
    expect(destinationMetro("I'm going to Accra")?.city).toBe("Accra");
    expect(destinationMetro("JFK")?.city).toBe("New York");
  });

  it("does not treat Accra as the only real city", () => {
    expect(placeMetro("Lagos")?.id).toBe("lagos");
    expect(placeMetro("Nairobi")?.id).toBe("nairobi");
    expect(hubIata("Lagos")).toBe("LOS");
    expect(hubIata("Accra")).toBe("ACC");
    expect(guestTown("ACC")).toBe("Accra");
    expect(guestTown("LOS")).toBe("Lagos");
    expect(destinationMetro("I'm going to Lagos")?.city).not.toBe("Accra");
  });
});

describe("metroAirports", () => {
  it("returns every airport in a multi-airport metro", () => {
    const nyc = metroAirports("New York").map((a) => a.iata).sort();
    expect(nyc).toEqual(["EWR", "JFK", "LGA"]);
    expect(metroAirports("nyc").map((a) => a.iata).sort()).toEqual(["EWR", "JFK", "LGA"]);
    expect(metroAirports("London").map((a) => a.iata).sort()).toEqual(["LCY", "LGW", "LHR", "STN"]);
  });

  it("returns a single airport for a single-airport metro", () => {
    expect(metroAirports("Accra").map((a) => a.iata)).toEqual(["ACC"]);
    expect(metroAirports("Lagos").map((a) => a.iata)).toEqual(["LOS"]);
  });

  it("returns [] for an unknown place", () => {
    expect(metroAirports("Narnia")).toEqual([]);
    expect(metroAirports("")).toEqual([]);
    expect(metroAirports(null)).toEqual([]);
  });
});

describe("resolveAirportInMetro", () => {
  const nyc = metroAirports("New York");

  it("resolves an IATA token", () => {
    expect(resolveAirportInMetro("EWR", nyc)?.iata).toBe("EWR");
    expect(resolveAirportInMetro("let's do jfk", nyc)?.iata).toBe("JFK");
  });

  it("resolves an airport name / alias keyword", () => {
    expect(resolveAirportInMetro("newark", nyc)?.iata).toBe("EWR");
    expect(resolveAirportInMetro("la guardia works", nyc)?.iata).toBe("LGA");
    expect(resolveAirportInMetro("laguardia", nyc)?.iata).toBe("LGA");
    expect(resolveAirportInMetro("kennedy", nyc)?.iata).toBe("JFK");
    expect(resolveAirportInMetro("gatwick", metroAirports("London"))?.iata).toBe("LGW");
  });

  it("returns null when nothing matches or inputs are empty", () => {
    expect(resolveAirportInMetro("somewhere else", nyc)).toBeNull();
    expect(resolveAirportInMetro("", nyc)).toBeNull();
    expect(resolveAirportInMetro("jfk", [])).toBeNull();
  });
});

describe("short names and countries", () => {
  it("reads a short name only when it is the whole place", () => {
    expect(placeMetro("NY")?.id).toBe("new_york");
    expect(hubIata("DC")).toBe("IAD");
    expect(hubCity("LA")).toBe("Los Angeles");
    expect(hubCity("La Paz")).toBeNull();
  });

  it("knows a country's gateway, and lists its cities when it has several", () => {
    expect(countryCities("Ghana")).toEqual({ country: "Ghana", cities: ["Accra", "Kumasi", "Tamale"], gateway: "Accra" });
    expect(countryCities("Nigeria")).toEqual({ country: "Nigeria", cities: ["Lagos", "Abuja"] });
    expect(countryCities("Canada")?.gateway).toBeUndefined();
    expect(countryCities("the UK")?.cities).toEqual(["London", "Manchester"]);
    expect(countryCities("USA")?.country).toBe("United States");
    expect(countryCities("Accra")).toBeNull();
    expect(hubCity("Ghana")).toBeNull();
  });
});
