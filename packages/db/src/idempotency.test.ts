import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryIdemStore,
  IdempotencyConflict,
  IdempotencyInProgress,
  idempotencyConfigured,
  pgIdemStore,
  requestDigest,
  runIdempotent,
} from "./idempotency";

afterEach(() => vi.unstubAllEnvs());

describe("requestDigest", () => {
  it("is stable regardless of key order", () => {
    expect(requestDigest({ a: 1, b: 2 })).toBe(requestDigest({ b: 2, a: 1 }));
  });
  it("differs when the payload differs", () => {
    expect(requestDigest({ a: 1 })).not.toBe(requestDigest({ a: 2 }));
  });
});

describe("runIdempotent (in-memory)", () => {
  it("runs compute once and caches the result on retry", async () => {
    const store = new InMemoryIdemStore();
    const compute = vi.fn(async () => ({ ok: 42 }));
    const digest = requestDigest({ amount: 35 });

    const first = await runIdempotent(store, { actor: "u1", key: "k1", digest, compute });
    const second = await runIdempotent(store, { actor: "u1", key: "k1", digest, compute });

    expect(first).toEqual({ ok: 42 });
    expect(second).toEqual({ ok: 42 });
    expect(compute).toHaveBeenCalledTimes(1); // retry served from the store
  });

  it("throws IdempotencyConflict when the same key carries a different payload", async () => {
    const store = new InMemoryIdemStore();
    await runIdempotent(store, {
      actor: "u1",
      key: "k1",
      digest: requestDigest({ amount: 35 }),
      compute: async () => "first",
    });
    await expect(
      runIdempotent(store, {
        actor: "u1",
        key: "k1",
        digest: requestDigest({ amount: 99 }),
        compute: async () => "second",
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflict);
  });

  it("throws IdempotencyInProgress while the first call is still running", async () => {
    const store = new InMemoryIdemStore();
    const digest = requestDigest({ amount: 35 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const inflight = runIdempotent(store, {
      actor: "u1",
      key: "k1",
      digest,
      compute: async () => {
        await gate;
        return "done";
      },
    });

    await expect(
      runIdempotent(store, { actor: "u1", key: "k1", digest, compute: async () => "racer" }),
    ).rejects.toBeInstanceOf(IdempotencyInProgress);

    release();
    expect(await inflight).toBe("done");
  });

  it("releases the claim when compute throws, so a retry can proceed", async () => {
    const store = new InMemoryIdemStore();
    const digest = requestDigest({ amount: 35 });

    await expect(
      runIdempotent(store, {
        actor: "u1",
        key: "k1",
        digest,
        compute: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");

    const retry = await runIdempotent(store, {
      actor: "u1",
      key: "k1",
      digest,
      compute: async () => "recovered",
    });
    expect(retry).toBe("recovered");
  });

  it("keys are scoped per actor", async () => {
    const store = new InMemoryIdemStore();
    const digest = requestDigest({ amount: 35 });
    const a = await runIdempotent(store, { actor: "u1", key: "k", digest, compute: async () => "A" });
    const b = await runIdempotent(store, { actor: "u2", key: "k", digest, compute: async () => "B" });
    expect(a).toBe("A");
    expect(b).toBe("B"); // same key, different actor → independent
  });
});

describe("idempotency — DATABASE_URL guard", () => {
  it("idempotencyConfigured reflects DATABASE_URL", () => {
    vi.stubEnv("DATABASE_URL", "");
    expect(idempotencyConfigured()).toBe(false);
    vi.stubEnv("DATABASE_URL", "postgres://example");
    expect(idempotencyConfigured()).toBe(true);
  });

  it("pgIdemStore throws when DATABASE_URL is unset", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(pgIdemStore().claim("u", "k", "d")).rejects.toThrow(/DATABASE_URL/);
  });
});
