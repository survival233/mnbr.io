/**
 * Outbox + idempotency against a REAL Postgres. Opt-in:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/scratch npm test -w @manebra/db
 * These tests DROP the outbox/idempotency tables, so only loopback hosts are accepted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const url = process.env.TEST_DATABASE_URL?.trim();
if (url && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
  throw new Error("TEST_DATABASE_URL must point at a local throwaway database");
}

describe.skipIf(!url)("postgres integration", () => {
  type Db = typeof import("./index");
  let db: Db;
  const original = process.env.DATABASE_URL;

  /** Fresh module state, as in a newly started process; the client is reused. */
  const coldStart = async (): Promise<Db> => {
    vi.resetModules();
    return import("./index");
  };
  const dropTables = () =>
    db.prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "event_outbox", "idempotency_keys", "it_state"`);

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    db = await coldStart();
  });
  beforeEach(async () => {
    await dropTables();
    await db.prisma.$executeRawUnsafe(`CREATE TABLE "it_state" ("id" TEXT PRIMARY KEY)`);
    db = await coldStart();
  });
  afterAll(async () => {
    await dropTables();
    await db.prisma.$disconnect();
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
  });

  const stateCount = async () =>
    Number((await db.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "it_state"`))[0]!.n);

  it("provisions tables safely when first used concurrently", async () => {
    for (let round = 0; round < 10; round++) {
      await db.prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "event_outbox", "idempotency_keys"`);
      // Separate module instances stand in for separate processes booting together.
      const instances = await Promise.all([coldStart(), coldStart(), coldStart(), coldStart()]);
      await Promise.all(
        instances.flatMap((m, i) => [
          m.withOutbox(async ({ emit }) => emit("boot", { i })),
          m.pgOutboxStore().fetchUnpublished(1),
          m.pgIdemStore().claim("a", `k${i}`, "d"),
          m.pgIdemStore().claim("b", `k${i}`, "d"),
        ]),
      );
    }
  });

  it("saves chats holding text Postgres would refuse, keeping everything else", async () => {
    const cut = "deal \u{1F9F3}".slice(0, -1); // an emoji cut in half
    await db.kvPutMany("it_chat", [{ key: "a", value: { text: cut, zero: "a\0b" } }, { key: "b", value: { text: "Accra \u{1F9F3} é" } }]);
    const rows = Object.fromEntries((await db.kvLoad("it_chat")).map((r) => [r.key, r.value]));
    expect(rows).toEqual({ a: { text: "deal \ufffd", zero: "ab" }, b: { text: "Accra \u{1F9F3} é" } });
    for (const k of ["a", "b"]) await db.kvDelete("it_chat", k);
  });

  it("commits state and event together, and round-trips the payload", async () => {
    const payload = { text: "Accra \u{1F9F3} 'q' \"dq\"", n: 1.5, nil: null, nested: [{ a: true }] };
    await db.withOutbox(async ({ emit, tx }) => {
      await tx!.$executeRawUnsafe(`INSERT INTO "it_state" VALUES ('x')`);
      emit("t", payload);
    });
    expect(await stateCount()).toBe(1);
    const [event] = await db.pgOutboxStore().fetchUnpublished(10);
    expect(event).toMatchObject({ topic: "t", payload });
    expect(event!.createdAt).toBeInstanceOf(Date);
  });

  it("rolls back both state and event when work throws", async () => {
    await expect(
      db.withOutbox(async ({ emit, tx }) => {
        await tx!.$executeRawUnsafe(`INSERT INTO "it_state" VALUES ('x')`);
        emit("t", {});
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await stateCount()).toBe(0);
    expect(await db.pgOutboxStore().fetchUnpublished(10)).toHaveLength(0);
  });

  it("rolls back state when the event insert fails", async () => {
    await expect(
      db.withOutbox(async ({ emit, tx }) => {
        await tx!.$executeRawUnsafe(`INSERT INTO "it_state" VALUES ('x')`);
        emit("t".repeat(129), {}); // exceeds VARCHAR(128)
      }),
    ).rejects.toThrow();
    expect(await stateCount()).toBe(0);
  });

  it("delivers events from one transaction in emit order", async () => {
    const topics = Array.from({ length: 12 }, (_, i) => `e${i}`);
    await db.withOutbox(async ({ emit }) => topics.forEach((t) => emit(t, {})));
    expect((await db.pgOutboxStore().fetchUnpublished(50)).map((e) => e.topic)).toEqual(topics);
    // Equal timestamps would make the order above accidental.
    const [row] = await db.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT count(DISTINCT "created_at") AS n FROM "event_outbox"`,
    );
    expect(Number(row!.n)).toBe(topics.length);
  });

  it("drains successes and retries failures", async () => {
    await db.withOutbox(async ({ emit }) => {
      emit("ok", {});
      emit("bad", {});
    });
    const first = await db.drainOutbox(async (e) => {
      if (e.topic === "bad") throw new Error("nope");
    });
    expect(first).toEqual({ processed: 2, published: 1, failed: 1 });
    expect(await db.drainOutbox(async () => {})).toEqual({ processed: 1, published: 1, failed: 0 });
    expect(await db.drainOutbox(async () => {})).toEqual({ processed: 0, published: 0, failed: 0 });
  });

  it("runs compute once under concurrent requests, then replays the response", async () => {
    let runs = 0;
    const call = () =>
      db.idempotent({
        actor: "a",
        key: "k",
        payload: { x: 1 },
        compute: async () => {
          runs++;
          await new Promise((r) => setTimeout(r, 100));
          return { ok: true, id: "e1" };
        },
      });
    const settled = await Promise.allSettled(Array.from({ length: 12 }, call));
    expect(runs).toBe(1);
    for (const s of settled) {
      if (s.status === "rejected") expect(s.reason.name).toBe("IdempotencyInProgress");
    }
    expect(await call()).toEqual({ ok: true, id: "e1" });
    expect(runs).toBe(1);
    await expect(
      db.idempotent({ actor: "a", key: "k", payload: { x: 2 }, compute: async () => 1 }),
    ).rejects.toMatchObject({ name: "IdempotencyConflict" });
  });

  it("releases the claim when compute fails", async () => {
    const args = { actor: "a", key: "k", payload: {} };
    await expect(
      db.idempotent({ ...args, compute: async () => Promise.reject(new Error("rpc down")) }),
    ).rejects.toThrow("rpc down");
    expect(await db.idempotent({ ...args, compute: async () => "second" })).toBe("second");
  });

  it("never lets two callers hold one key while it is being released", async () => {
    const store = db.pgIdemStore();
    let holders = 0;
    let maxHolders = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let i = 0; i < 150; i++) {
          const claim = await store.claim("a", "contended", "d");
          if (!claim.claimed) continue;
          maxHolders = Math.max(maxHolders, ++holders);
          await new Promise((r) => setTimeout(r, 1));
          holders--;
          await store.release("a", "contended");
        }
      }),
    );
    expect(maxHolders).toBe(1);
  });
});
