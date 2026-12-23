import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryOutboxStore,
  drainOutbox,
  outboxConfigured,
  pgOutboxStore,
  type StoredEvent,
} from "./outbox";

afterEach(() => vi.unstubAllEnvs());

describe("outbox (in-memory)", () => {
  it("commits emitted events with the work and drains them once", async () => {
    const store = new InMemoryOutboxStore();
    const state: string[] = [];

    await store.transact(async ({ emit }) => {
      state.push("reserved");
      emit("reservation.created", { offerId: "o1" });
    });

    expect(state).toEqual(["reserved"]);
    const pending = await store.fetchUnpublished(10);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ topic: "reservation.created", payload: { offerId: "o1" } });

    await store.markPublished(pending.map((e) => e.id));
    expect(await store.fetchUnpublished(10)).toHaveLength(0);
  });

  it("emits exactly one event per emit call", async () => {
    const store = new InMemoryOutboxStore();
    await store.transact(async ({ emit }) => {
      emit("a", { n: 1 });
      emit("b", { n: 2 });
    });
    const pending = await store.fetchUnpublished(10);
    expect(pending.map((e) => e.topic)).toEqual(["a", "b"]);
  });

  it("discards events when the work throws (atomic rollback)", async () => {
    const store = new InMemoryOutboxStore();
    await expect(
      store.transact(async ({ emit }) => {
        emit("reservation.created", { offerId: "o1" });
        throw new Error("state write failed");
      }),
    ).rejects.toThrow("state write failed");

    expect(await store.fetchUnpublished(10)).toHaveLength(0); // nothing leaked
  });

  it("returns the work's result", async () => {
    const store = new InMemoryOutboxStore();
    const result = await store.transact(async ({ emit }) => {
      emit("x", {});
      return { reservationId: "r1" };
    });
    expect(result).toEqual({ reservationId: "r1" });
  });

  it("gives the in-memory path no transaction client", async () => {
    const store = new InMemoryOutboxStore();
    await store.transact(async ({ tx }) => {
      expect(tx).toBeUndefined();
    });
  });
});

describe("drainOutbox", () => {
  async function seed(store: InMemoryOutboxStore, topics: string[]) {
    await store.transact(async ({ emit }) => {
      for (const t of topics) emit(t, { t });
    });
  }

  it("dispatches every event and marks them published", async () => {
    const store = new InMemoryOutboxStore();
    await seed(store, ["a", "b", "c"]);
    const seen: string[] = [];

    const result = await drainOutbox(async (e) => void seen.push(e.topic), { store });

    expect(seen).toEqual(["a", "b", "c"]);
    expect(result).toEqual({ processed: 3, published: 3, failed: 0 });
    expect(await store.fetchUnpublished(10)).toHaveLength(0);
  });

  it("leaves a failed event unpublished for the next pass; others publish", async () => {
    const store = new InMemoryOutboxStore();
    await seed(store, ["ok1", "boom", "ok2"]);

    const first = await drainOutbox(
      async (e: StoredEvent) => {
        if (e.topic === "boom") throw new Error("handler failed");
      },
      { store },
    );
    expect(first).toEqual({ processed: 3, published: 2, failed: 1 });

    const remaining = await store.fetchUnpublished(10);
    expect(remaining.map((e) => e.topic)).toEqual(["boom"]); // retried next time

    // Second pass with a now-working handler drains the straggler.
    const second = await drainOutbox(async () => void 0, { store });
    expect(second).toEqual({ processed: 1, published: 1, failed: 0 });
    expect(await store.fetchUnpublished(10)).toHaveLength(0);
  });

  it("is a no-op on an empty queue", async () => {
    const store = new InMemoryOutboxStore();
    const handler = vi.fn(async () => {});
    const result = await drainOutbox(handler, { store });
    expect(result).toEqual({ processed: 0, published: 0, failed: 0 });
    expect(handler).not.toHaveBeenCalled();
  });

  it("honors batchSize", async () => {
    const store = new InMemoryOutboxStore();
    await seed(store, ["a", "b", "c", "d"]);
    const result = await drainOutbox(async () => void 0, { store, batchSize: 2 });
    expect(result.processed).toBe(2);
    expect(await store.fetchUnpublished(10)).toHaveLength(2); // c, d still pending
  });
});

describe("outbox — DATABASE_URL guard", () => {
  it("outboxConfigured reflects DATABASE_URL", () => {
    vi.stubEnv("DATABASE_URL", "");
    expect(outboxConfigured()).toBe(false);
    vi.stubEnv("DATABASE_URL", "postgres://example");
    expect(outboxConfigured()).toBe(true);
  });

  it("pgOutboxStore throws when DATABASE_URL is unset", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(pgOutboxStore().transact(async () => void 0)).rejects.toThrow(/DATABASE_URL/);
    await expect(pgOutboxStore().fetchUnpublished(10)).rejects.toThrow(/DATABASE_URL/);
  });
});
