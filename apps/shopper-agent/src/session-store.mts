import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { kvConfigured, kvLoad, kvPutMany } from "@manebra/db";
import type { Session, Step } from "./session.mts";

const DEFAULT_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", ".sessions.json");

const SHOP_STEPS = new Set<string>([
  "idle",
  "await_product",
  "await_product_confirm",
  "await_shopping_city",
  "await_listing",
  "await_quantity",
  "await_delivery_city",
  "await_deadline",
  "await_max_fee",
  "await_extend",
  "await_traveler",
  "await_brief_confirm",
  "await_traveler_decision",
  "await_pay_confirm",
  "await_handover_done",
  "done",
]);

function storePath(): string {
  return process.env.SHOPPER_SESSIONS_PATH?.trim() || process.env.LINQ_SESSIONS_PATH?.trim() || DEFAULT_PATH;
}

type Persisted = {
  version: 1;
  sessions: Record<string, SerializedSession>;
};

type SerializedSession = Omit<Session, "deadline" | "updatedAt"> & {
  deadline?: string;
  updatedAt: number;
  /** Legacy dual-mode fields (ignored). */
  mode?: string;
  travelOrigin?: unknown;
  travelDestination?: unknown;
  travelDepartDate?: unknown;
  travelArriveBy?: unknown;
  flightOptions?: unknown;
  selectedFlight?: unknown;
  flightBookingRef?: unknown;
  earnOffers?: unknown;
};

function serialize(s: Session): SerializedSession {
  return {
    ...s,
    deadline: s.deadline ? s.deadline.toISOString() : undefined,
    updatedAt: s.updatedAt,
  };
}

function deserialize(raw: SerializedSession): Session {
  const step = SHOP_STEPS.has(String(raw.step)) ? (raw.step as Step) : "idle";
  const {
    mode: _mode,
    travelOrigin: _o,
    travelDestination: _d,
    travelDepartDate: _dd,
    travelArriveBy: _ta,
    flightOptions: _fo,
    selectedFlight: _sf,
    flightBookingRef: _fb,
    earnOffers: _eo,
    ...rest
  } = raw;
  return {
    ...rest,
    deadline: raw.deadline ? new Date(raw.deadline) : undefined,
    step,
  };
}

/** Postgres namespace for saved chats. */
const KV_NAMESPACE = "shopper_session";
const RETRY_MS = 5_000;

/**
 * What the database keeps. The offers there hold only a hash of the handover code, so the code
 * itself must not end up beside it, in its field or in the last few texts.
 */
function toRow(s: Session): SerializedSession {
  const row = serialize(s);
  delete row.handoverCode;
  row.turns = row.turns?.map((t) => ({ ...t, text: t.text.replace(/\b\d{6}\b/g, "••••••") }));
  return row;
}

/** Each chat as the database last had it, so that only changed chats are written. */
const inDb = new Map<string, string>();

/**
 * Load chats at startup: from Postgres when DATABASE_URL is set, because the host wipes local
 * files on every restart; otherwise from the file.
 */
export async function loadSessionsFromStore(map: Map<string, Session>): Promise<"db" | "file"> {
  if (kvConfigured()) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        for (const { key, value } of await kvLoad(KV_NAMESPACE)) {
          if (!value?.phone) continue;
          const s = deserialize(value);
          map.set(key, s);
          inDb.set(key, JSON.stringify(toRow(s)));
        }
        console.log(`[shopper-agent] restored ${map.size} session(s) from Postgres`);
        return "db";
      } catch (e: any) {
        console.warn(`[shopper-agent] DB session load failed (try ${attempt}): ${e?.message ?? e}`);
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1_000));
      }
    }
  }
  loadSessionsInto(map);
  return "file";
}

let writing: Promise<void> = Promise.resolve();
let queued = false;

/** One write at a time, so an older copy of a chat can never land on top of a newer one. */
function saveToDb(map: Map<string, Session>): void {
  if (queued) return; // the waiting write will include this change
  queued = true;
  writing = writing.then(async () => {
    queued = false;
    const changed = [...map].map(([key, s]) => ({ key, value: toRow(s) })).map((e) => ({ ...e, json: JSON.stringify(e.value) })).filter((e) => inDb.get(e.key) !== e.json);
    if (!changed.length) return;
    try {
      await kvPutMany(KV_NAMESPACE, changed.map(({ key, value }) => ({ key, value })));
      for (const e of changed) inDb.set(e.key, e.json);
    } catch (e: any) {
      console.warn(`[shopper-agent] DB session save failed: ${e?.message ?? e}`);
      setTimeout(() => saveToDb(map), RETRY_MS).unref?.();
    }
  });
}

/** Resolves once every save asked for so far has been written or has failed. */
export const savesDone = (): Promise<void> => writing;

let dirty = false;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

export function loadSessionsInto(map: Map<string, Session>): number {
  const path = storePath();
  if (!existsSync(path)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Persisted;
    let n = 0;
    for (const [key, raw] of Object.entries(parsed.sessions ?? {})) {
      map.set(key, deserialize(raw));
      n++;
    }
    console.log(`[shopper-agent] restored ${n} session(s) from ${path}`);
    return n;
  } catch (e: any) {
    console.warn(`[shopper-agent] session load failed: ${e?.message ?? e}`);
    return 0;
  }
}

function flush(map: Map<string, Session>) {
  if (kvConfigured()) {
    dirty = false;
    saveToDb(map);
    return;
  }
  const path = storePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    const body: Persisted = { version: 1, sessions: {} };
    for (const [k, s] of map) body.sessions[k] = serialize(s);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(body, null, 2));
    renameSync(tmp, path);
    dirty = false;
  } catch (e: any) {
    console.warn(`[shopper-agent] session save failed: ${e?.message ?? e}`);
  }
}

/** Debounced persist so rapid texts don’t thrash disk. */
export function schedulePersist(map: Map<string, Session>) {
  dirty = true;
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    if (dirty) flush(map);
  }, 400);
}

export function persistNow(map: Map<string, Session>) {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  flush(map);
}
