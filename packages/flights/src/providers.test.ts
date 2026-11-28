import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DemoFlightProvider,
  SerpFlightProvider,
  DuffelFlightProvider,
  makeFlightProvider,
  hasLiveFlightSearch,
} from "./providers.js";
import { googleFlightsDeepLink } from "./parse.js";

afterEach(() => vi.unstubAllEnvs());

describe("DemoFlightProvider.search — deterministic, offline", () => {
  const demo = new DemoFlightProvider();

  it("returns three corridor options with stable offer ids", async () => {
    const opts = await demo.search({ origin: "jfk", destination: "acc", departDate: "2026-12-01" });
    expect(opts).toHaveLength(3);
    expect(opts.map((o) => o.offerId)).toEqual([
      "demo_JFK_ACC_2026-12-01_0",
      "demo_JFK_ACC_2026-12-01_1",
      "demo_JFK_ACC_2026-12-01_2",
    ]);
  });

  it("uppercases airport codes and sets a booking deep link the traveler completes", async () => {
    const [first] = await demo.search({ origin: "jfk", destination: "acc", departDate: "2026-12-01" });
    expect(first.origin).toBe("JFK");
    expect(first.destination).toBe("ACC");
    expect(first.priceCents).toBe(780 * 100);
    expect(first.bookingUrl).toBe(googleFlightsDeepLink("JFK", "ACC", "2026-12-01"));
  });

  it("accepts a Date departDate as well as a string", async () => {
    const opts = await demo.search({ origin: "JFK", destination: "ACC", departDate: new Date("2026-12-01T00:00:00Z") });
    expect(opts).toHaveLength(3);
    expect(opts[0]!.departAt).toBeInstanceOf(Date);
  });
});

describe("DemoFlightProvider.book — the self-booking handoff states", () => {
  const demo = new DemoFlightProvider();
  async function anOffer() {
    return (await demo.search({ origin: "JFK", destination: "ACC", departDate: "2026-12-01" }))[0]!;
  }

  it("asks for a payment method when none is linked and demo is not allowed", async () => {
    const offer = await anOffer();
    const booking = await demo.book({ offerId: offer.offerId, passengerName: "Ada" }, offer);
    expect(booking.status).toBe("pending_payment");
    expect(booking.bookingRef).toBe("");
    expect(booking.message).toMatch(/payment method/i);
  });

  it("holds a demo booking when allowDemo is set", async () => {
    const offer = await anOffer();
    const booking = await demo.book({ offerId: offer.offerId, passengerName: "Ada", allowDemo: true }, offer);
    expect(booking.status).toBe("demo_confirmed");
    expect(booking.bookingRef).toMatch(/^MNB-[0-9A-F]{6}$/);
    expect(booking.passengerName).toBe("Ada");
  });

  it("confirms when a payment method id is present", async () => {
    const offer = await anOffer();
    const booking = await demo.book({ offerId: offer.offerId, passengerName: "Ada", paymentMethodId: "pm_123" }, offer);
    expect(booking.status).toBe("confirmed");
    expect(booking.bookingRef).toMatch(/^MNB-[0-9A-F]{6}$/);
  });
});

describe("SerpFlightProvider — falls back to demo with no key (offline)", () => {
  it("returns demo options and never hits the network when SERPAPI_API_KEY is unset", async () => {
    vi.stubEnv("SERPAPI_API_KEY", "");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const provider = new SerpFlightProvider();
    const opts = await provider.search({ origin: "JFK", destination: "ACC", departDate: "2026-12-01" });
    expect(opts).toHaveLength(3);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("books via the demo hold path (SerpAPI cannot ticket)", async () => {
    vi.stubEnv("SERPAPI_API_KEY", "");
    const provider = new SerpFlightProvider();
    const [offer] = await provider.search({ origin: "JFK", destination: "ACC", departDate: "2026-12-01" });
    const booking = await provider.book({ offerId: offer!.offerId, passengerName: "Ada" }, offer!);
    expect(booking.status).toBe("demo_confirmed"); // book forces allowDemo
  });
});

describe("makeFlightProvider + hasLiveFlightSearch — env selection", () => {
  it("selects SerpAPI when a key is present, else the demo provider", () => {
    vi.stubEnv("SERPAPI_API_KEY", "serp_key");
    expect(makeFlightProvider().name).toBe("serpapi");
    vi.stubEnv("SERPAPI_API_KEY", "");
    expect(makeFlightProvider().name).toBe("demo");
  });

  it("reports live search from either SerpAPI or Duffel credentials", () => {
    vi.stubEnv("SERPAPI_API_KEY", "");
    vi.stubEnv("DUFFEL_ACCESS_TOKEN", "");
    expect(hasLiveFlightSearch()).toBe(false);
    vi.stubEnv("SERPAPI_API_KEY", "serp_key");
    expect(hasLiveFlightSearch()).toBe(true);
    vi.stubEnv("SERPAPI_API_KEY", "");
    vi.stubEnv("DUFFEL_ACCESS_TOKEN", "duffel_token");
    expect(hasLiveFlightSearch()).toBe(true);
  });
});

describe("DuffelFlightProvider — future real-ticketing seam", () => {
  it("is not implemented yet and throws from both methods", async () => {
    const duffel = new DuffelFlightProvider();
    await expect(duffel.search({ origin: "JFK", destination: "ACC", departDate: "2026-12-01" })).rejects.toThrow(
      /not implemented/i,
    );
    await expect(
      duffel.book({ offerId: "x", passengerName: "Ada" }, {} as never),
    ).rejects.toThrow(/not implemented/i);
  });
});
