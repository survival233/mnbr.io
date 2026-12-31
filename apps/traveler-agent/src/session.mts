import { hidePrivateLinks } from "@manebra/shared";
import type { FlightOption } from "@manebra/flights";
import type { DialogPendingSlot, StayMemory } from "@manebra/dialog";
import type { EarnOffer } from "./traveler-bridge.mts";
import { loadSessionsInto, loadSessionsFromStore, schedulePersist, persistNow } from "./session-store.mts";
import { blankTrip, ensureTrip, type TripState } from "./trip-state.mts";

export type Step =
  | "idle"
  | "await_travel_intent"
  | "await_shop_opt_in"
  | "await_traveler_card"
  | "await_flight_origin"
  | "await_flight_airport"
  | "await_trip_city"
  | "await_flight_pick"
  | "await_book_confirm"
  | "trip_confirmed"
  | "await_earn_opt_in"
  | "await_job_pick"
  | "await_calendar_choice"
  | "done";

export type Channel = "linq" | "relay";

export type Session = {
  datePickerMonth?: string;
  phone: string;
  chatId: string | null;
  channel: Channel;
  relayEventId?: string;
  relayReplySeq?: number;
  relayMessageId?: string;
  step: Step;
  /** Canonical persistent trip slots (origin / destination / departure_date). */
  trip?: TripState;
  /** Legacy mirrors — kept in sync with trip. */
  travelOrigin?: string;
  travelDestination?: string;
  travelDepartDate?: string;
  travelArriveBy?: Date;
  flightOptions?: FlightOption[];
  selectedFlight?: FlightOption;
  /** Pending multi-airport choice (e.g. New York → JFK/LGA/EWR) while we wait for the pick. */
  pendingAirport?: {
    field: "origin" | "destination";
    city: string;
    options: Array<{ iata: string; name: string; city: string }>;
  };
  /** A trip place we can't search yet: a country, or a city whose airport we don't know. */
  pendingPlace?: { field: "origin" | "destination"; place: string; options: string[] };
  flightBookingRef?: string;
  earnOffers?: EarnOffer[];
  /** Last slot the agent offered (e.g. suggested date or first flight). */
  offer?: { field: "origin" | "destination" | "departure_date" | "flight"; value: string };
  pending?: DialogPendingSlot | null;
  turns?: Array<{ role: "user" | "assistant"; text: string }>;
  stay?: StayMemory;
  /** AgentCard POST /buy already started for the funded request. */
  travelerBuyStarted?: boolean;
  /** Last store buy failed because the SKU was gone. */
  skuGoneAsk?: boolean;
  /** Traveler chose Set up later — Phase 0 intake continues without calendar. */
  calendarDismissed?: boolean;
  /** Confirmed-flight external ids still waiting for an explicit opt-in. */
  calendarQueue?: string[];
  /** A sync already ran this session. */
  calendarSynced?: boolean;
  /** Failed handover-code attempts per offer id — for brute-force lockout. */
  handoverAttempts?: Record<string, number>;
  /** The higher fee they asked for, until they hear the shopper’s answer. */
  feeAsk?: { offerId: string; item: string; cents: number; at: number };
  /** Bid the traveler was asked to describe a problem with (deliveries.mts). */
  problemAsk?: string;
  updatedAt: number;
};

const byPhone = new Map<string, Session>();
/** Secondary index: conversation and participant → session. */
const byChat = new Map<string, Session>();
let loaded = false;

function reindexLoaded(): void {
  const restored = [...byPhone.values()];
  byPhone.clear();
  for (const s of restored) {
    ensureTrip(s);
    const key = JSON.stringify([s.chatId, sessionKey(s.phone)]);
    const existing = byPhone.get(key);
    if (existing && existing.updatedAt > s.updatedAt) continue;
    byPhone.set(key, s);
    if (s.chatId) byChat.set(key, s);
  }
}

export function initSessionStore(): void {
  if (loaded) return;
  loaded = true;
  loadSessionsInto(byPhone);
  reindexLoaded();
}

/**
 * Boot-time load that prefers Postgres (survives the free tier's spin-down,
 * which wipes the local disk). Call this before serving traffic; the sync
 * initSessionStore() stays as the file-only lazy fallback for tests/dev.
 */
export async function initSessionStoreAsync(): Promise<void> {
  if (loaded) return;
  loaded = true;
  await loadSessionsFromStore(byPhone);
  reindexLoaded();
}

function touchPersist() {
  schedulePersist(byPhone);
}

export function sessionKey(id: string): string {
  const t = id.trim();
  if (t.startsWith("usr_") || t.startsWith("relay:") || t.startsWith("cnv_") || t.startsWith("chat_"))
    return t;
  return t.replace(/\D/g, "") || t;
}

export function getOrCreateSession(
  phone: string,
  chatId: string | null,
  opts?: { channel?: Channel; relayEventId?: string; relayMessageId?: string },
): Session {
  if (!loaded) initSessionStore();
  const identity = sessionKey(phone);
  const key = JSON.stringify([chatId, identity]);

  // Keep trip continuity for this participant within this conversation.
  let s = (chatId ? byChat.get(key) : undefined) ?? byPhone.get(key);

  if (!s) {
    s = {
      phone,
      chatId,
      channel: opts?.channel ?? "linq",
      step: "idle",
      trip: blankTrip(),
      stay: { openedAt: Date.now() },
      pending: null,
      updatedAt: Date.now(),
    };
    byPhone.set(key, s);
  } else {
    // Keep both indexes pointing at the same object.
    byPhone.set(key, s);
    if (s.phone !== phone) s.phone = phone;
  }

  if (chatId) {
    s.chatId = chatId;
    byChat.set(key, s);
  }
  if (opts?.channel) s.channel = opts.channel;
  if (opts?.relayEventId) {
    s.relayEventId = opts.relayEventId;
    s.relayReplySeq = 0;
  }
  if (opts?.relayMessageId) s.relayMessageId = opts.relayMessageId;
  if (!(s as Session).channel) s.channel = "linq";
  ensureTrip(s);
  s.updatedAt = Date.now();
  touchPersist();
  return s;
}

export function resetSession(s: Session) {
  s.datePickerMonth = undefined;
  s.step = "idle";
  s.trip = blankTrip();
  s.travelOrigin = undefined;
  s.travelDestination = undefined;
  s.travelDepartDate = undefined;
  s.travelArriveBy = undefined;
  s.flightOptions = undefined;
  s.selectedFlight = undefined;
  s.flightBookingRef = undefined;
  s.earnOffers = undefined;
  s.offer = undefined;
  s.pending = null;
  s.stay = { openedAt: Date.now() };
  s.travelerBuyStarted = undefined;
  s.skuGoneAsk = undefined;
  s.calendarDismissed = false;
  s.calendarQueue = [];
  s.calendarSynced = false;
  s.updatedAt = Date.now();
  touchPersist();
}

export function appendDialogTurn(s: Session, role: "user" | "assistant", text: string): void {
  const line = hidePrivateLinks(text).trim().slice(0, 400);
  if (!line) return;
  s.turns = [...(s.turns ?? []), { role, text: line }].slice(-8);
  s.updatedAt = Date.now();
  touchPersist();
}

export function markSessionDirty() {
  touchPersist();
}

export function persistSessionsNow() {
  persistNow(byPhone);
}

export function allSessions(): Session[] {
  return [...byPhone.values()];
}

export function sessionStats(): { count: number; lastActivityAt: number | null } {
  let last: number | null = null;
  for (const s of byPhone.values()) {
    if (last == null || s.updatedAt > last) last = s.updatedAt;
  }
  return { count: byPhone.size, lastActivityAt: last };
}

export function hasTripProgress(s: Session): boolean {
  const t = ensureTrip(s);
  return Boolean(t.origin || t.destination || t.departure_date);
}
