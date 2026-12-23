import { afterEach, describe, expect, it, vi } from "vitest";
import { kvConfigured, kvLoad, kvPut, kvPutMany, kvDelete } from "./agent-kv";

// These tests cover the no-DATABASE_URL guard (the fallback path used in dev and
// tests). The Postgres path needs a live DB and is exercised in deployment.
afterEach(() => vi.unstubAllEnvs());

describe("agent-kv — DATABASE_URL guard", () => {
  it("kvConfigured reflects DATABASE_URL", () => {
    vi.stubEnv("DATABASE_URL", "");
    expect(kvConfigured()).toBe(false);
    vi.stubEnv("DATABASE_URL", "postgres://example");
    expect(kvConfigured()).toBe(true);
  });

  it("read/write/delete throw when DATABASE_URL is unset", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(kvLoad("ns")).rejects.toThrow(/DATABASE_URL/);
    await expect(kvPut("ns", "k", { a: 1 })).rejects.toThrow(/DATABASE_URL/);
    await expect(kvDelete("ns", "k")).rejects.toThrow(/DATABASE_URL/);
    await expect(kvPutMany("ns", [{ key: "k", value: 1 }])).rejects.toThrow(/DATABASE_URL/);
  });

  it("kvPutMany with no entries is a no-op (never touches the DB)", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(kvPutMany("ns", [])).resolves.toBeUndefined();
  });
});
