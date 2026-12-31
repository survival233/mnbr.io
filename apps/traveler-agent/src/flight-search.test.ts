import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));
vi.mock("./relay-client.mts", () => ({
  sendText: vi.fn(async () => ({})),
  startTyping: vi.fn(),
  stopTyping: vi.fn(),
  markRead: vi.fn(),
}));

import { handleInbound } from "./traveler-flow.mts";
import { getOrCreateSession, persistSessionsNow } from "./session.mts";
import { listTripsForTraveler } from "@manebra/db";
import * as relay from "./relay-client.mts";

const dir = mkdtempSync(join(tmpdir(), "traveler-flights-"));
beforeAll(() => {
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ version: 1, sessions: [] }));
  vi.stubEnv("TRAVELER_SESSIONS_PATH", join(dir, "sessions.json"));
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("DEMO_MARKETPLACE_PATH", join(dir, "marketplace.json"));
  vi.stubEnv("SERPAPI_API_KEY", ""); // no key → deterministic demo flight provider
});
afterEach(() => vi.mocked(relay.sendText).mockClear());
afterAll(() => {
  persistSessionsNow();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function sentText(): string {
  return vi.mocked(relay.sendText).mock.calls.map((c: any) => c[0]?.text ?? "").join("\n");
}

describe("traveler flight search + deeplink booking", () => {
  it("shows flight options for a complete trip, then hands off a booking deeplink", async () => {
    const s = getOrCreateSession("+flt", "chat_flt", { channel: "relay" });
    s.trip = {
      origin: "New York",
      destination: "Accra",
      departure_date: "2031-01-15",
      confirmed: ["origin", "destination", "departure_date"],
      updated_at: 1,
    };
    s.step = "await_travel_intent";

    // New York serves three airports — the agent disambiguates before searching.
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "book a flight", channel: "relay" });
    expect(sentText()).toMatch(/airports/i);
    expect(s.step).toBe("await_flight_airport");

    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "JFK", channel: "relay" });
    expect(s.trip?.originIata).toBe("JFK");
    expect(sentText()).toMatch(/Accra/);
    expect(sentText()).toMatch(/→/);
    expect(s.step).toBe("await_flight_pick");

    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "1", channel: "relay" });
    expect(sentText()).toMatch(/google\.com\/travel\/flights/);
    expect(s.selectedFlight).toBeTruthy();
  }, 25_000);

  it("asks for the origin city when the trip has no origin, then disambiguates + shows flights", async () => {
    const s = getOrCreateSession("+flt_origin", "chat_flt_origin", { channel: "relay" });
    s.trip = {
      destination: "Accra",
      departure_date: "2031-01-15",
      confirmed: ["destination", "departure_date"],
      updated_at: 1,
    };
    s.step = "await_travel_intent";

    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "book a flight", channel: "relay" });
    expect(sentText()).toMatch(/flying out from/i);
    expect(s.step).toBe("await_flight_origin");

    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "New York", channel: "relay" });
    expect(s.trip?.origin).toBeTruthy();
    expect(sentText()).toMatch(/airports/i);
    expect(s.step).toBe("await_flight_airport");

    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "Newark", channel: "relay" });
    expect(s.trip?.originIata).toBe("EWR");
    expect(sentText()).toMatch(/→/);
    expect(s.step).toBe("await_flight_pick");
  }, 25_000);

  it("resolves a bare number at the airport step", async () => {
    const s = getOrCreateSession("+flt_num", "chat_flt_num", { channel: "relay" });
    s.trip = {
      origin: "New York",
      destination: "Accra",
      departure_date: "2031-01-15",
      confirmed: ["origin", "destination", "departure_date"],
      updated_at: 1,
    };
    s.step = "await_travel_intent";

    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "book a flight", channel: "relay" });
    expect(s.step).toBe("await_flight_airport");
    // Options are listed 1. JFK  2. LGA  3. EWR
    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "2", channel: "relay" });
    expect(s.trip?.originIata).toBe("LGA");
    expect(s.step).toBe("await_flight_pick");
  }, 25_000);

  it("does not disambiguate a single-airport origin (Lagos → LOS)", async () => {
    const s = getOrCreateSession("+flt_single", "chat_flt_single", { channel: "relay" });
    s.trip = {
      origin: "Lagos",
      destination: "Accra",
      departure_date: "2031-01-15",
      confirmed: ["origin", "destination", "departure_date"],
      updated_at: 1,
    };
    s.step = "await_travel_intent";

    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "book a flight", channel: "relay" });
    expect(sentText()).not.toMatch(/airports/i);
    expect(s.trip?.originIata).toBe("LOS");
    expect(s.step).toBe("await_flight_pick");
  }, 25_000);

  it("moves past after a typed date (origin known)", async () => {
    const s = getOrCreateSession("+flt_date", "chat_flt_date", { channel: "relay" });
    s.step = "await_travel_intent";
    s.trip = { origin: "New York", destination: "Accra", confirmed: ["origin", "destination"], updated_at: 1 };
    s.pending = { slot: "departure_date", kind: "date", proposed: null, prompt: "When are you flying?" };
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "2031-01-15", channel: "relay" });
    expect(s.trip?.departure_date).toBe("2031-01-15");
    expect(s.step).toBe("await_flight_airport");
    expect(sentText()).toMatch(/airports/i);

    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "LaGuardia", channel: "relay" });
    expect(s.trip?.originIata).toBe("LGA");
    expect(s.step).toBe("await_flight_pick");
    expect(sentText()).toMatch(/→/);
  }, 25_000);

  it("moves past after a typed date (asks origin)", async () => {
    const s = getOrCreateSession("+flt_date2", "chat_flt_date2", { channel: "relay" });
    s.step = "await_travel_intent";
    s.trip = { destination: "Accra", confirmed: ["destination"], updated_at: 1 };
    s.pending = { slot: "departure_date", kind: "date", proposed: null, prompt: "When are you flying?" };
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "Jan 15 2031", channel: "relay" });
    expect(s.trip?.departure_date).toBe("2031-01-15");
    expect(s.step).toBe("await_flight_origin");
    expect(sentText()).toMatch(/flying out from/i);
  }, 25_000);

  it("skips to the opt-in without a link when the traveler says skip", async () => {
    const s = getOrCreateSession("+flt_skip", "chat_flt_skip", { channel: "relay" });
    s.trip = {
      origin: "New York",
      destination: "Accra",
      departure_date: "2031-01-15",
      confirmed: ["origin", "destination", "departure_date"],
      updated_at: 1,
    };
    s.step = "await_travel_intent";

    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "book a flight", channel: "relay" });
    expect(s.step).toBe("await_flight_airport");
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "JFK", channel: "relay" });
    expect(s.step).toBe("await_flight_pick");

    vi.mocked(relay.sendText).mockClear();
    await handleInbound({ phone: s.phone, chatId: s.chatId, text: "skip", channel: "relay" });
    expect(sentText()).not.toMatch(/google\.com\/travel\/flights/);
    expect(s.step).toBe("await_shop_opt_in");
  }, 25_000);
});

describe("places the flight search can't use as they were typed", () => {
  const text = (s: any, t: string) => {
    vi.mocked(relay.sendText).mockClear();
    return handleInbound({ phone: s.phone, chatId: s.chatId, text: t, channel: "relay" });
  };
  /** A session that already has a trip, so nothing asks about calendars. */
  function traveler(id: string, trip: object) {
    const s = getOrCreateSession(`+${id}`, `chat_${id}`, { channel: "relay" });
    s.trip = { confirmed: ["destination", "departure_date"], updated_at: 1, ...trip };
    s.step = "await_travel_intent";
    return s;
  }
  /** Live search with a stand-in for the flight service. */
  function live(body: object, status = 200) {
    vi.stubEnv("SERPAPI_API_KEY", "test_key");
    const real = globalThis.fetch;
    const urls: URL[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any, init?: any) => {
      if (!String(u).startsWith("https://serpapi.com/")) return real(u, init);
      urls.push(new URL(String(u)));
      return new Response(JSON.stringify(body), { status });
    });
    return { urls, done: () => { spy.mockRestore(); vi.stubEnv("SERPAPI_API_KEY", ""); } };
  }
  const flight = {
    price: 700,
    total_duration: 640,
    flights: [{ airline: "Delta", flight_number: "DL 156", departure_airport: { id: "JFK", time: "2031-01-07 17:00" }, arrival_airport: { id: "ACC", time: "2031-01-08 08:00" } }],
  };

  it("Ghana, then NY: uses Accra, asks only which New York airport, then searches JFK to ACC", async () => {
    const net = live({ best_flights: [flight] });
    try {
      // Their last trip was to New York, with its airport already picked.
      const s = traveler("ghana_ny", { destination: "New York", destinationIata: "JFK", departure_date: "2031-01-09" });
      await text(s, "I’m going to Ghana on January 7 2031");
      expect(s.trip?.destination).toBe("Ghana");
      expect(s.trip?.destinationIata).toBeUndefined();
      expect(sentText()).toMatch(/flying out from/i);
      await text(s, "NY");
      expect(s.trip?.destination).toBe("Accra");
      expect(sentText()).toMatch(/I’ll use Accra/);
      expect(sentText()).not.toMatch(/Which city/);
      expect(sentText()).toMatch(/New York has a few airports/);
      expect(sentText()).toMatch(/Kennedy \(JFK\)[\s\S]*LaGuardia \(LGA\)[\s\S]*Newark Liberty \(EWR\)/);
      expect(net.urls).toHaveLength(0);
      await text(s, "JFK");
      expect(net.urls).toHaveLength(1);
      expect(net.urls[0]!.searchParams.get("departure_id")).toBe("JFK");
      expect(net.urls[0]!.searchParams.get("arrival_id")).toBe("ACC");
      expect(net.urls[0]!.searchParams.get("outbound_date")).toBe("2031-01-07");
      expect(sentText()).toMatch(/Delta/);
      expect(s.step).toBe("await_flight_pick");
    } finally {
      net.done();
    }
  }, 25_000);

  it("asks which city when a country has several main airports", async () => {
    const s = traveler("nigeria", { origin: "Accra", destination: "Nigeria", departure_date: "2031-01-07" });
    await text(s, "book a flight");
    expect(sentText()).toMatch(/Which city in Nigeria/);
    await text(s, "2");
    expect(s.trip).toMatchObject({ destination: "Abuja", destinationIata: "ABV" });
    expect(s.step).toBe("await_flight_pick");
  }, 25_000);

  it("asks for the airport code of a city it doesn't know, then searches it", async () => {
    const net = live({ best_flights: [flight] });
    try {
      const s = traveler("berlin", { origin: "Berlin", destination: "Accra", departure_date: "2031-01-07" });
      await text(s, "book a flight");
      expect(sentText()).toMatch(/airport for Berlin/);
      await text(s, "what?");
      expect(sentText()).toMatch(/airport for Berlin/);
      await text(s, "ber");
      expect(net.urls[0]!.searchParams.get("departure_id")).toBe("BER");
      expect(s.trip?.origin).toBe("Berlin");
    } finally {
      net.done();
    }
  }, 25_000);

  it("lets them skip the question or give a whole new trip instead", async () => {
    const a = traveler("skip_city", { origin: "Accra", destination: "Nigeria", departure_date: "2031-01-07" });
    await text(a, "book a flight");
    await text(a, "skip");
    expect(a.step).toBe("await_shop_opt_in");

    const b = traveler("new_plan", { origin: "Accra", destination: "Nigeria", departure_date: "2031-01-07" });
    await text(b, "book a flight");
    await text(b, "I'm going to Lagos on 2031-01-09");
    expect(b.trip).toMatchObject({ destination: "Lagos", departure_date: "2031-01-09" });
    expect(b.step).toBe("await_flight_pick");
  }, 25_000);

  it("doesn't blame the date when the search itself fails", async () => {
    const net = live({ error: "Your account has run out of searches." }, 429);
    try {
      const s = traveler("down", { origin: "Lagos", destination: "Accra", departure_date: "2031-01-07" });
      await text(s, "book a flight");
      expect(sentText()).toMatch(/problem on my side, not your date/);
      expect(sentText()).not.toMatch(/found no flights/);
    } finally {
      net.done();
    }
  }, 25_000);

  it("says so when there are no flights, never shows samples, and takes another date", async () => {
    const net = live({ error: "Google Flights hasn't returned any results for this query." });
    try {
      const s = traveler("none", { origin: "Lagos", destination: "Accra", departure_date: "2031-01-07" });
      await text(s, "book a flight");
      expect(sentText()).toMatch(/found no flights/);
      expect(sentText()).not.toMatch(/Delta|United|Emirates/);
      expect(s.step).toBe("await_shop_opt_in");
      await text(s, "2031-01-09");
      expect(net.urls).toHaveLength(2);
      expect(net.urls[1]!.searchParams.get("outbound_date")).toBe("2031-01-09");
    } finally {
      net.done();
    }
  }, 25_000);

  it("updates the trip shoppers see when it changes after they agreed to carry", async () => {
    const s = traveler("7005550199", { origin: "Lagos", destination: "Accra", departure_date: "2031-01-07", optedIn: true });
    await text(s, "I'm going to Kumasi on 2031-01-09");
    await text(s, "skip");
    const [saved] = await listTripsForTraveler("7005550199");
    expect(saved).toMatchObject({ destinationCity: "Kumasi", optedIn: true });
    expect(new Date(saved!.departureDate).toISOString().slice(0, 10)).toBe("2031-01-09");
  }, 25_000);
});
