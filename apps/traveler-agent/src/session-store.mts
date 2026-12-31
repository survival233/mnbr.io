import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { kvConfigured, kvLoad, kvPutMany } from "@manebra/db";
import type { Session } from "./session.mts";
import { blankTrip, ensureTrip, type TripState } from "./trip-state.mts";

const DEFAULT_PATH = join(process.cwd(), ".traveler-sessions.json");
/** Postgres namespace for persisted conversation sessions. */
const KV_NAMESPACE = "traveler_session";

function path(): string {
  return process.env.TRAVELER_SESSIONS_PATH?.trim() || DEFAULT_PATH;
}

/** Stable per-participant key — matches the file loader's re-indexing. */
function identityKey(s: Session): string {
  const identity = /^(usr_|relay:|cnv_|chat_)/.test(s.phone)
    ? s.phone
    : s.phone.replace(/\D/g, "") || s.phone;
  return JSON.stringify([s.chatId, identity]);
}

function reviveTrip(raw: any): TripState {
  const trip = blankTrip();
  if (!raw || typeof raw !== "object") return trip;
  if (raw.origin) {
    trip.origin = String(raw.origin);
    trip.confirmed.push("origin");
  }
  if (raw.destination) {
    trip.destination = String(raw.destination);
    trip.confirmed.push("destination");
  }
  if (raw.departure_date || raw.departDate) {
    trip.departure_date = String(raw.departure_date ?? raw.departDate);
    trip.confirmed.push("departure_date");
  }
  if (raw.originIata) trip.originIata = String(raw.originIata);
  if (raw.destinationIata) trip.destinationIata = String(raw.destinationIata);
  if (Array.isArray(raw.confirmed)) {
    trip.confirmed = [...new Set([...trip.confirmed, ...raw.confirmed])] as TripState["confirmed"];
  }
  if (raw.arrive_by) trip.arrive_by = String(raw.arrive_by);
  if (raw.note) trip.note = String(raw.note);
  if (typeof raw.optedIn === "boolean") trip.optedIn = raw.optedIn;
  if (typeof raw.optedInAt === "number") trip.optedInAt = raw.optedInAt;
  if (raw.externalEventId) trip.externalEventId = String(raw.externalEventId);
  if (raw.source === "calendar" || raw.source === "manual") trip.source = raw.source;
  if (raw.timezone) trip.timezone = String(raw.timezone);
  if (raw.departAt) trip.departAt = String(raw.departAt);
  trip.updated_at = typeof raw.updated_at === "number" ? raw.updated_at : Date.now();
  return trip;
}

function revive(raw: any): Session | null {
  if (!raw || typeof raw !== "object") return null;
  const phone = String(raw.phone ?? "").trim();
  if (!phone) return null;

  const flightOptions = Array.isArray(raw.flightOptions)
    ? raw.flightOptions.map((o: any) => ({
        ...o,
        departAt: o.departAt ? new Date(o.departAt) : o.departAt,
        arriveAt: o.arriveAt ? new Date(o.arriveAt) : o.arriveAt,
      }))
    : undefined;
  const selectedFlight = raw.selectedFlight
    ? {
        ...raw.selectedFlight,
        departAt: raw.selectedFlight.departAt
          ? new Date(raw.selectedFlight.departAt)
          : raw.selectedFlight.departAt,
        arriveAt: raw.selectedFlight.arriveAt
          ? new Date(raw.selectedFlight.arriveAt)
          : raw.selectedFlight.arriveAt,
      }
    : undefined;

  const s: Session = {
    phone,
    chatId: raw.chatId ?? null,
    channel: raw.channel === "relay" ? "relay" : "linq",
    relayEventId: raw.relayEventId,
    relayReplySeq: typeof raw.relayReplySeq === "number" ? raw.relayReplySeq : 0,
    relayMessageId: raw.relayMessageId,
    step: raw.step ?? "idle",
    pending: raw.pending ?? null,
    pendingAirport: raw.pendingAirport,
    pendingPlace: raw.pendingPlace,
    offer: raw.offer,
    stay: raw.stay,
    turns: Array.isArray(raw.turns) ? raw.turns : undefined,
    datePickerMonth: typeof raw.datePickerMonth === "string" ? raw.datePickerMonth : undefined,
    trip: reviveTrip(raw.trip ?? {
      origin: raw.travelOrigin,
      destination: raw.travelDestination,
      departure_date: raw.travelDepartDate,
    }),
    travelOrigin: raw.travelOrigin,
    travelDestination: raw.travelDestination,
    travelDepartDate: raw.travelDepartDate,
    travelArriveBy: raw.travelArriveBy ? new Date(raw.travelArriveBy) : undefined,
    flightOptions,
    selectedFlight,
    flightBookingRef: raw.flightBookingRef,
    earnOffers: raw.earnOffers,
    skuGoneAsk: raw.skuGoneAsk,
    feeAsk: raw.feeAsk,
    calendarDismissed: Boolean(raw.calendarDismissed),
    calendarQueue: Array.isArray(raw.calendarQueue) ? raw.calendarQueue.map(String) : [],
    calendarSynced: Boolean(raw.calendarSynced),
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
  };
  ensureTrip(s);
  return s;
}

export function loadSessionsInto(map: Map<string, Session>): void {
  const p = path();
  if (!existsSync(p)) return;
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    const entries = Array.isArray(data) ? data : data?.sessions;
    if (!Array.isArray(entries)) return;
    let n = 0;
    for (const raw of entries) {
      const s = revive(raw);
      if (!s) continue;
      const identity = /^(usr_|relay:|cnv_|chat_)/.test(s.phone) ? s.phone : s.phone.replace(/\D/g, "") || s.phone;
      const key = JSON.stringify([s.chatId, identity]);
      map.set(key, s);
      n++;
    }
    console.log(`[traveler-agent] restored ${n} session(s) from ${p}`);
  } catch (e) {
    console.warn("[traveler-agent] failed to load sessions:", (e as Error).message);
  }
}

/** Plain, JSON-safe form of a session (Dates → ISO strings). */
function serialize(s: Session): any {
  ensureTrip(s);
  return {
    ...s,
    travelArriveBy: s.travelArriveBy?.toISOString(),
    trip: s.trip,
    flightOptions: s.flightOptions?.map((o) => ({
      ...o,
      departAt: o.departAt instanceof Date ? o.departAt.toISOString() : o.departAt,
      arriveAt: o.arriveAt instanceof Date ? o.arriveAt.toISOString() : o.arriveAt,
    })),
    selectedFlight: s.selectedFlight
      ? {
          ...s.selectedFlight,
          departAt:
            s.selectedFlight.departAt instanceof Date
              ? s.selectedFlight.departAt.toISOString()
              : s.selectedFlight.departAt,
          arriveAt:
            s.selectedFlight.arriveAt instanceof Date
              ? s.selectedFlight.arriveAt.toISOString()
              : s.selectedFlight.arriveAt,
        }
      : undefined,
  };
}

/**
 * Load sessions at boot. Postgres when DATABASE_URL is set (survives the free
 * tier's spin-down / redeploy, which wipes the local disk); otherwise the local
 * JSON file. Falls back to the file if the DB read fails.
 */
export async function loadSessionsFromStore(map: Map<string, Session>): Promise<"db" | "file"> {
  if (kvConfigured()) {
    try {
      const rows = await kvLoad(KV_NAMESPACE);
      let n = 0;
      for (const row of rows) {
        const s = revive(row.value);
        if (!s) continue;
        map.set(row.key, s);
        n++;
      }
      console.log(`[traveler-agent] restored ${n} session(s) from Postgres`);
      return "db";
    } catch (e) {
      console.warn("[traveler-agent] DB session load failed, using file:", (e as Error).message);
    }
  }
  loadSessionsInto(map);
  return "file";
}

let timer: ReturnType<typeof setTimeout> | null = null;

export function schedulePersist(map: Map<string, Session>): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    persistNow(map);
  }, 150);
}

export function persistNow(map: Map<string, Session>): void {
  if (timer) { clearTimeout(timer); timer = null; }
  if (kvConfigured()) {
    const entries = [...map.values()].map((s) => ({ key: identityKey(s), value: serialize(s) }));
    // Fire-and-forget: a persist failure must never break the turn.
    void kvPutMany(KV_NAMESPACE, entries).catch((e) =>
      console.warn("[traveler-agent] DB session persist failed:", (e as Error).message),
    );
    return;
  }
  const p = path();
  try {
    mkdirSync(dirname(p), { recursive: true });
    const sessions = [...map.values()].map((s) => serialize(s));
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, sessions }, null, 2));
    renameSync(tmp, p);
  } catch (e) {
    console.warn("[traveler-agent] failed to persist sessions:", (e as Error).message);
  }
}
