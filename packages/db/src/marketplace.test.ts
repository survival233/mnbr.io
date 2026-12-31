import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  writeOffer,
  updateOffer,
  getOffer,
  listOpenOffers,
  listFundedOffers,
  latestOpenOffer,
  getOpenOfferForTraveler,
  latestActiveOffer,
  getActiveOfferForTraveler,
  acceptOfferIfOpen,
  moveOffer,
  expireStaleMarketplaceOffers,
  upsertLiveTrip,
  listLiveTrips,
  listUpcomingTrips,
  listTripsForTraveler,
  type StoredOffer,
  type OfferStatus,
} from "./marketplace.js";

/**
 * Exercises the marketplace's public API against its JSON-file backend (the
 * path used when DATABASE_URL is unset — `npm run demo`). This runs the real
 * mapping, filtering, sorting, the accept-only-if-open guard, and expiry —
 * without a database. The Postgres branch mirrors the same logic via Prisma.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mnbr-marketplace-"));
  vi.stubEnv("DATABASE_URL", ""); // force the file backend
  vi.stubEnv("DEMO_MARKETPLACE_PATH", join(dir, "marketplace.json"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
function anOffer(over: Partial<StoredOffer> = {}): Omit<StoredOffer, "createdAt"> & { createdAt?: Date } {
  const id = over.id ?? `offer_${++seq}`;
  return {
    id,
    travelerId: "trav_1",
    travelerName: "Ada",
    item: "Nike Pegasus 41",
    itemCostCents: 12_000,
    travelerFeeCents: 3_000,
    totalCents: 15_000,
    needBy: null,
    destinationCity: "Accra",
    bidId: id,
    escrowId: "",
    handoverCode: "",
    status: "offered" as OfferStatus,
    notifiedShopper: false,
    notifiedTraveler: false,
    notifiedTravelerFunded: false,
    ...over,
  };
}

describe("writeOffer + getOffer", () => {
  it("persists an offer and reads it back, hydrating dates", async () => {
    const needBy = new Date("2026-12-20T00:00:00Z");
    await writeOffer(anOffer({ id: "o1", needBy }));
    const got = await getOffer("o1");
    expect(got).not.toBeNull();
    expect(got!.item).toBe("Nike Pegasus 41");
    expect(got!.needBy).toBeInstanceOf(Date);
    expect(got!.needBy!.toISOString()).toBe(needBy.toISOString());
    expect(got!.createdAt).toBeInstanceOf(Date);
  });

  it("falls back bidId to the offer id when none is given", async () => {
    const saved = await writeOffer(anOffer({ id: "o2", bidId: "" }));
    expect(saved.bidId).toBe("o2");
  });

  it("upserts by id — a second write with the same id replaces, not duplicates", async () => {
    await writeOffer(anOffer({ id: "o3", item: "first" }));
    await writeOffer(anOffer({ id: "o3", item: "second" }));
    expect((await getOffer("o3"))!.item).toBe("second");
    const open = await listOpenOffers();
    expect(open.filter((o) => o.id === "o3")).toHaveLength(1);
  });

  it("returns null for an unknown id", async () => {
    expect(await getOffer("nope")).toBeNull();
  });
});

describe("updateOffer", () => {
  it("merges a patch and keeps the id", async () => {
    await writeOffer(anOffer({ id: "u1", status: "offered" }));
    const updated = await updateOffer("u1", { status: "funded", handoverCode: "h:abc", notifiedShopper: true });
    expect(updated).not.toBeNull();
    expect(updated!.id).toBe("u1");
    expect(updated!.status).toBe("funded");
    expect(updated!.handoverCode).toBe("h:abc");
    expect((await getOffer("u1"))!.status).toBe("funded");
  });

  it("returns null when the offer does not exist", async () => {
    expect(await updateOffer("ghost", { status: "funded" })).toBeNull();
  });
});

describe("listOpenOffers / listFundedOffers", () => {
  it("lists only 'offered' rows, newest first", async () => {
    await writeOffer(anOffer({ id: "old", createdAt: new Date(Date.now() - 10_000) }));
    await writeOffer(anOffer({ id: "new", createdAt: new Date() }));
    await writeOffer(anOffer({ id: "funded", status: "funded" }));
    const open = await listOpenOffers();
    expect(open.map((o) => o.id)).toEqual(["new", "old"]);
  });

  it("lists only 'funded' rows", async () => {
    await writeOffer(anOffer({ id: "a", status: "offered" }));
    await writeOffer(anOffer({ id: "b", status: "funded" }));
    const funded = await listFundedOffers();
    expect(funded.map((o) => o.id)).toEqual(["b"]);
  });

  it("hides the old demo's items, but never a real order for the same thing", async () => {
    const demo = new Date("2026-12-01T00:00:00Z");
    await writeOffer(anOffer({ id: "demo_pods", item: "AirPods Pro 2", createdAt: demo }));
    await writeOffer(anOffer({ id: "demo_parcel", item: "Sealed electronics parcel", createdAt: demo }));
    await writeOffer(anOffer({ id: "real", item: "Apple AirPods Pro 3", travelerId: "trav_A", createdAt: new Date("2026-12-31T21:12:00Z") }));
    expect((await listOpenOffers()).map((o) => o.id)).toEqual(["real"]);
    expect((await getOpenOfferForTraveler("trav_A"))?.id).toBe("real");
    expect((await getActiveOfferForTraveler("trav_A"))?.id).toBe("real");
  });

  it("latestOpenOffer and getOpenOfferForTraveler read from the open list", async () => {
    await writeOffer(anOffer({ id: "x", travelerId: "trav_A", createdAt: new Date(Date.now() - 5_000) }));
    await writeOffer(anOffer({ id: "y", travelerId: "trav_B", createdAt: new Date() }));
    expect((await latestOpenOffer())!.id).toBe("y");
    expect((await getOpenOfferForTraveler("trav_A"))!.id).toBe("x");
    expect(await getOpenOfferForTraveler("trav_none")).toBeNull();
  });
});

describe("latestActiveOffer / getActiveOfferForTraveler — in-flight only", () => {
  it("includes offered/accepted/funded but not terminal states", async () => {
    await writeOffer(anOffer({ id: "term", status: "declined", createdAt: new Date(Date.now() - 1_000) }));
    await writeOffer(anOffer({ id: "live", status: "accepted", createdAt: new Date() }));
    expect((await latestActiveOffer())!.id).toBe("live");
  });

  it("scopes to a traveler", async () => {
    await writeOffer(anOffer({ id: "a", travelerId: "trav_A", status: "funded" }));
    await writeOffer(anOffer({ id: "b", travelerId: "trav_B", status: "released" }));
    expect((await getActiveOfferForTraveler("trav_A"))!.id).toBe("a");
    expect(await getActiveOfferForTraveler("trav_B")).toBeNull(); // released is terminal
  });
});

describe("acceptOfferIfOpen — the late-yes guard", () => {
  it("accepts an offered row once and resets the shopper notification", async () => {
    await writeOffer(anOffer({ id: "acc", status: "offered", notifiedShopper: true }));
    const accepted = await acceptOfferIfOpen("acc");
    expect(accepted!.status).toBe("accepted");
    expect(accepted!.notifiedShopper).toBe(false);
  });

  it("rejects a second accept (already accepted) — a late yes is dropped", async () => {
    await writeOffer(anOffer({ id: "acc2", status: "offered" }));
    expect(await acceptOfferIfOpen("acc2")).not.toBeNull();
    expect(await acceptOfferIfOpen("acc2")).toBeNull();
  });

  it("rejects accepting a non-offered or missing offer", async () => {
    await writeOffer(anOffer({ id: "funded", status: "funded" }));
    expect(await acceptOfferIfOpen("funded")).toBeNull();
    expect(await acceptOfferIfOpen("missing")).toBeNull();
  });
});

describe("expireStaleMarketplaceOffers", () => {
  it("declines offered/accepted rows older than the cutoff and returns the count", async () => {
    const old = new Date(Date.now() - 100 * 3600_000); // 100h ago
    await writeOffer(anOffer({ id: "stale_offered", status: "offered", createdAt: old }));
    await writeOffer(anOffer({ id: "stale_accepted", status: "accepted", createdAt: old }));
    await writeOffer(anOffer({ id: "fresh", status: "offered", createdAt: new Date() }));
    await writeOffer(anOffer({ id: "old_funded", status: "funded", createdAt: old }));

    const n = await expireStaleMarketplaceOffers(72 * 3600_000);

    expect(n).toBe(2);
    expect((await getOffer("stale_offered"))!.status).toBe("declined");
    expect((await getOffer("stale_accepted"))!.status).toBe("declined");
    expect((await getOffer("fresh"))!.status).toBe("offered");
    expect((await getOffer("old_funded"))!.status).toBe("funded"); // only offered/accepted expire
  });
});

describe("trips", () => {
  it("upsertLiveTrip dedupes a traveler's manual trip (updates in place, keeps id)", async () => {
    const t1 = await upsertLiveTrip({
      travelerId: "trav_1",
      travelerName: "Ada",
      originCity: "New York",
      destinationCity: "Accra",
      departureDate: new Date("2027-01-10"),
      optedIn: true,
    });
    const t2 = await upsertLiveTrip({
      travelerId: "trav_1",
      travelerName: "Ada",
      originCity: "Boston",
      destinationCity: "Kumasi",
      departureDate: new Date("2027-02-01"),
      optedIn: true,
    });
    expect(t2.id).toBe(t1.id); // same manual trip, updated
    const mine = await listTripsForTraveler("trav_1");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.destinationCity).toBe("Kumasi");
  });

  it("listLiveTrips matches destination case-insensitively and only opted-in upcoming trips", async () => {
    await upsertLiveTrip({
      travelerId: "trav_in",
      travelerName: "In",
      originCity: "NYC",
      destinationCity: "Accra",
      departureDate: new Date("2027-03-01"),
      optedIn: true,
    });
    await upsertLiveTrip({
      travelerId: "trav_out",
      travelerName: "Out",
      originCity: "LA",
      destinationCity: "Accra",
      departureDate: new Date("2027-03-01"),
      optedIn: false, // not opted in
    });
    const live = await listLiveTrips("accra");
    expect(live.map((t) => t.travelerId)).toEqual(["trav_in"]);
  });

  it("listUpcomingTrips returns future opted-in trips only", async () => {
    await upsertLiveTrip({
      travelerId: "future",
      travelerName: "F",
      originCity: "NYC",
      destinationCity: "Accra",
      departureDate: new Date(Date.now() + 30 * 86_400_000),
      optedIn: true,
    });
    await upsertLiveTrip({
      travelerId: "past",
      travelerName: "P",
      originCity: "NYC",
      destinationCity: "Accra",
      departureDate: new Date(Date.now() - 86_400_000),
      optedIn: true,
    });
    const upcoming = await listUpcomingTrips();
    expect(upcoming.map((t) => t.travelerId)).toEqual(["future"]);
  });
});

describe("a traveler asking for a higher fee", () => {
  const asking = { status: "countered", travelerFeeCents: 3_500 } as const;

  it("moves an offer only from where the caller thinks it is, and only once", async () => {
    await writeOffer(anOffer({ id: "m1" }));
    expect(await moveOffer("m1", "countered", { status: "accepted" })).toBeNull();
    expect(await moveOffer("m1", "offered", asking)).toMatchObject({ ...asking, item: "Nike Pegasus 41" });
    expect(await acceptOfferIfOpen("m1")).toBeNull(); // the shopper has to agree first
    expect(await moveOffer("m1", "countered", { status: "accepted" })).toMatchObject({ status: "accepted", travelerFeeCents: 3_500 });
    expect(await moveOffer("m1", "countered", { status: "declined" })).toBeNull();
    expect(await moveOffer("ghost", "offered", asking)).toBeNull();
  });

  it("counts as in progress but not open, and is closed when forgotten", async () => {
    await writeOffer(anOffer({ id: "m2", ...asking, createdAt: new Date(Date.now() - 80 * 3600_000) }));
    expect((await getActiveOfferForTraveler("trav_1"))?.id).toBe("m2");
    expect(await listOpenOffers()).toEqual([]);
    expect(await expireStaleMarketplaceOffers()).toBe(1);
  });
});
