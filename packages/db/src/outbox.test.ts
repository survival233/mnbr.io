import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryOutboxStore, outboxConfigured, pgOutboxStore } from "./outbox";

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
