import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateHandoverCode,
  hashHandoverCode,
  verifyHandoverCode,
  storedHandoverCode,
  verifyStoredHandoverCode,
  isHashedHandover,
  handoverSecret,
} from "./handover.js";

afterEach(() => vi.unstubAllEnvs());

describe("generateHandoverCode", () => {
  it("is always a 6-digit, zero-padded string in [000000, 999999]", () => {
    for (let i = 0; i < 500; i++) {
      const code = generateHandoverCode();
      expect(code).toMatch(/^\d{6}$/);
      const n = Number(code);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThanOrEqual(999_999);
    }
  });
});

describe("hashHandoverCode — bid-bound HMAC", () => {
  const secret = "s3cr3t";

  it("is a deterministic 64-char hex for the same code/bid/secret", () => {
    const a = hashHandoverCode("123456", "bid_1", secret);
    const b = hashHandoverCode("123456", "bid_1", secret);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is bound to the bid — same code, different bid → different hash", () => {
    expect(hashHandoverCode("123456", "bid_1", secret)).not.toBe(
      hashHandoverCode("123456", "bid_2", secret),
    );
  });

  it("is keyed by the secret — same code/bid, different secret → different hash", () => {
    expect(hashHandoverCode("123456", "bid_1", "A")).not.toBe(
      hashHandoverCode("123456", "bid_1", "B"),
    );
  });
});

describe("verifyHandoverCode", () => {
  const secret = "s3cr3t";
  const stored = hashHandoverCode("123456", "bid_1", secret);

  it("accepts the exact code against its own hash", () => {
    expect(verifyHandoverCode("123456", "bid_1", stored, secret)).toBe(true);
  });

  it("rejects a wrong code, wrong bid, or wrong secret", () => {
    expect(verifyHandoverCode("000000", "bid_1", stored, secret)).toBe(false);
    expect(verifyHandoverCode("123456", "bid_2", stored, secret)).toBe(false);
    expect(verifyHandoverCode("123456", "bid_1", stored, "other")).toBe(false);
  });
});

describe("handoverSecret", () => {
  it("reads HANDOVER_SECRET, trims it, and returns null when unset/blank", () => {
    vi.stubEnv("HANDOVER_SECRET", "  topsecret  ");
    expect(handoverSecret()).toBe("topsecret");
    vi.stubEnv("HANDOVER_SECRET", "   ");
    expect(handoverSecret()).toBeNull();
    vi.stubEnv("HANDOVER_SECRET", "");
    expect(handoverSecret()).toBeNull();
  });
});

describe("storedHandoverCode + isHashedHandover", () => {
  it("without a secret, stores the PLAINTEXT code (legacy, unchanged behavior)", () => {
    vi.stubEnv("HANDOVER_SECRET", "");
    const stored = storedHandoverCode("123456", "bid_1");
    expect(stored).toBe("123456");
    expect(isHashedHandover(stored)).toBe(false);
  });

  it("with a secret, stores an 'h:' + 30-hex value that fits VarChar(32)", () => {
    vi.stubEnv("HANDOVER_SECRET", "topsecret");
    const stored = storedHandoverCode("123456", "bid_1");
    expect(stored).toMatch(/^h:[0-9a-f]{30}$/);
    expect(stored.length).toBe(32); // must fit the existing handover_code column
    expect(isHashedHandover(stored)).toBe(true);
  });

  it("is bid-bound even when truncated — different bids give different stored values", () => {
    vi.stubEnv("HANDOVER_SECRET", "topsecret");
    expect(storedHandoverCode("123456", "bid_1")).not.toBe(
      storedHandoverCode("123456", "bid_2"),
    );
  });
});

describe("verifyStoredHandoverCode", () => {
  it("round-trips a hashed code: correct code+bid+secret verifies, wrong code does not", () => {
    vi.stubEnv("HANDOVER_SECRET", "topsecret");
    const stored = storedHandoverCode("123456", "bid_1");
    expect(verifyStoredHandoverCode("123456", "bid_1", stored)).toBe(true);
    expect(verifyStoredHandoverCode("654321", "bid_1", stored)).toBe(false);
    expect(verifyStoredHandoverCode("123456", "bid_2", stored)).toBe(false);
  });

  it("rejects a tampered stored hash (secret present, bad HMAC) even with the right code", () => {
    vi.stubEnv("HANDOVER_SECRET", "topsecret");
    const stored = storedHandoverCode("123456", "bid_1"); // "h:" + 30 hex
    // Flip the last hex nibble of the stored HMAC — a corrupted / forged row.
    const last = stored.slice(-1);
    const flipped = last === "0" ? "1" : "0";
    const tampered = stored.slice(0, -1) + flipped;
    expect(tampered).not.toBe(stored);
    expect(isHashedHandover(tampered)).toBe(true);
    expect(verifyStoredHandoverCode("123456", "bid_1", tampered)).toBe(false);
  });

  it("fails closed on a hashed value when the secret is missing", () => {
    vi.stubEnv("HANDOVER_SECRET", "topsecret");
    const stored = storedHandoverCode("123456", "bid_1");
    vi.stubEnv("HANDOVER_SECRET", ""); // secret rotated away / not configured on this service
    expect(verifyStoredHandoverCode("123456", "bid_1", stored)).toBe(false);
  });

  it("verifies a legacy plaintext stored code without a secret", () => {
    vi.stubEnv("HANDOVER_SECRET", "");
    expect(verifyStoredHandoverCode("123456", "bid_1", "123456")).toBe(true);
    expect(verifyStoredHandoverCode("000000", "bid_1", "123456")).toBe(false);
  });

  it("rejects an empty stored value", () => {
    expect(verifyStoredHandoverCode("123456", "bid_1", "")).toBe(false);
  });
});
