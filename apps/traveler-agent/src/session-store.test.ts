import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@prisma/client", () => ({ PrismaClient: class {}, Prisma: {} }));

import { loadSessionsFromStore, persistNow } from "./session-store.mts";
import type { Session } from "./session.mts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "traveler-store-"));
  vi.stubEnv("DATABASE_URL", ""); // force the file fallback
  vi.stubEnv("TRAVELER_SESSIONS_PATH", join(dir, "sessions.json"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function sampleSession(): Session {
  return {
    phone: "+15551234",
    chatId: "chat_abc",
    channel: "relay",
    step: "await_flight_pick",
    trip: {
      origin: "New York",
      destination: "Accra",
      departure_date: "2031-01-15",
      originIata: "EWR",
      confirmed: ["origin", "destination", "departure_date"],
      updated_at: 1,
    },
    pendingAirport: { field: "origin", city: "New York", options: [{ iata: "EWR", name: "Newark Liberty", city: "New York" }] },
    updatedAt: 2,
  } as Session;
}

describe("session-store file fallback (no DATABASE_URL)", () => {
  it("persists and restores a session, keeping the disambiguated airport + pending state", async () => {
    const map = new Map<string, Session>();
    map.set("k", sampleSession());
    persistNow(map);

    const restored = new Map<string, Session>();
    const source = await loadSessionsFromStore(restored);
    expect(source).toBe("file");
    expect(restored.size).toBe(1);

    const s = [...restored.values()][0]!;
    expect(s.phone).toBe("+15551234");
    expect(s.step).toBe("await_flight_pick");
    expect(s.trip?.origin).toBe("New York");
    expect(s.trip?.originIata).toBe("EWR"); // airport choice survives a restart
    expect(s.pendingAirport?.field).toBe("origin");
    expect(s.pendingAirport?.options[0]?.iata).toBe("EWR");
  });
});
