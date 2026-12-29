/** Shopper chats kept in the database, so a restart in the middle of an order loses nothing. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const db = vi.hoisted(() => ({ rows: new Map<string, string>(), writes: [] as string[][], down: 0, gate: null as Promise<void> | null }));
vi.mock("@manebra/db", () => ({
  kvConfigured: () => Boolean(process.env.DATABASE_URL),
  kvLoad: async () => {
    if (db.down-- > 0) throw new Error("db is down");
    return [...db.rows].map(([key, v]) => ({ key, value: JSON.parse(v) }));
  },
  kvPutMany: async (_: string, entries: Array<{ key: string; value: unknown }>) => {
    const copy = entries.map((e) => [e.key, JSON.stringify(e.value)] as const);
    await db.gate;
    if (db.down-- > 0) throw new Error("db is down");
    db.writes.push(copy.map(([k]) => k));
    for (const [k, v] of copy) db.rows.set(k, v);
  },
}));

const dir = mkdtempSync(join(tmpdir(), "shopper-store-"));
const file = join(dir, "s.json");
/** The agent, as if just started. */
async function start() {
  vi.resetModules();
  const m = await import("./session.mts");
  await m.initSessionStoreAsync();
  return m;
}
const chat = (m: Awaited<ReturnType<typeof start>>, who = "a") => m.getOrCreateSession(`usr_${who}`, `chat_${who}`, { channel: "relay" });

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgres://test");
  vi.stubEnv("SHOPPER_SESSIONS_PATH", file);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  db.rows.clear();
  Object.assign(db, { writes: [], down: 0, gate: null });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("shopper chats in the database", () => {
  it("come back after a restart, dates and all, and nothing is written to disk", async () => {
    const m = await start();
    const deadline = new Date("2031-01-15T12:00:00Z");
    Object.assign(chat(m), { step: "await_quantity", deadline, maxFeeCents: 2000, feeAsk: { offerId: "o1", cents: 3500, before: 2000 } });
    await m.saveSessions();
    const again = chat(await start());
    expect(again).toMatchObject({ step: "await_quantity", deadline, maxFeeCents: 2000, feeAsk: { offerId: "o1", cents: 3500 } });
    expect(existsSync(file)).toBe(false);
  });

  it("never keeps a handover code", async () => {
    const m = await start();
    const s = chat(m);
    s.handoverCode = "481516";
    m.appendDialogTurn(s, "assistant", "Your handover code is 481516. Give that to the traveler.");
    await m.saveSessions();
    expect([...db.rows.values()].join()).toContain("Your handover code is ••••••");
    expect([...db.rows.values()].join()).not.toContain("481516");
    expect(s).toMatchObject({ handoverCode: "481516", turns: [{ text: expect.stringContaining("481516") }] }); // still there for this chat
  });

  it("writes only the chats that changed, also right after a restart", async () => {
    let m = await start();
    chat(m, "a"); chat(m, "b");
    await m.saveSessions();
    m = await start();
    db.writes = [];
    await m.saveSessions();
    expect(db.writes).toEqual([]);
    chat(m, "b").step = "await_product";
    await m.saveSessions();
    expect(db.writes).toEqual([[JSON.stringify(["chat_b", "usr_b"])]]);
  });

  it("a slow save can't overwrite a newer one, and the last change is always saved", async () => {
    const m = await start();
    const s = chat(m);
    let open!: () => void;
    db.gate = new Promise((r) => (open = r));
    s.step = "await_listing";
    m.persistSessionsNow();
    await new Promise((r) => setImmediate(r));
    db.gate = null; // only the first save is slow
    for (const step of ["await_deadline", "await_max_fee"] as const) { s.step = step; m.persistSessionsNow(); }
    const saved = m.saveSessions();
    await new Promise((r) => setImmediate(r));
    open();
    await saved;
    await new Promise((r) => setImmediate(r));
    expect(db.writes).toHaveLength(2);
    expect(JSON.parse([...db.rows.values()][0]!).step).toBe("await_max_fee");
  });

  it("tries again when the database is briefly away, for saving and for starting", async () => {
    const m = await start();
    chat(m).step = "await_deadline";
    vi.useFakeTimers();
    db.down = 1;
    await m.saveSessions();
    expect(db.rows.size).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(db.rows.size).toBe(1);
    db.down = 2;
    const starting = start();
    await vi.waitFor(() => expect(db.down).toBeLessThan(2));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(chat(await starting).step).toBe("await_deadline");
  });

  it("uses the file when there is no database", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const m = await start();
    chat(m).step = "await_deadline";
    await m.saveSessions();
    expect(db.rows.size).toBe(0);
    expect(chat(await start()).step).toBe("await_deadline");
  });
});
