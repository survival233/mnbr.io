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
import * as relay from "./relay-client.mts";

const dir = mkdtempSync(join(tmpdir(), "traveler-flights-"));
beforeAll(() => {
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ version: 1, sessions: [] }));
  vi.stubEnv("TRAVELER_SESSIONS_PATH", join(dir, "sessions.json"));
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
