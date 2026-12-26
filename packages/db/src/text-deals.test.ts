import { afterEach, describe, expect, it, vi } from "vitest";
import { hidePrivateLinks } from "@manebra/shared";
import { dealPageUrl, newsFor } from "./text-deals";

const now = Date.now();
const deal = (told: string | null, status = "agreed") => ({ status, shopperTold: told, travelerTold: told });
const pay = (state: string, ageMs = 10 * 60_000, over = {}) =>
  ({ state, updatedAt: new Date(now - ageMs), buyerWallet: "0x1", travelerWallet: "0x2", network: "base", ...over });

describe("newsFor", () => {
  it("starts with the link, once", () => {
    expect(newsFor("shopper", deal(null), null, now)).toBe("start");
    expect(newsFor("traveler", deal("start"), null, now)).toBeNull();
  });

  it("only texts the person whose turn it is", () => {
    const both = (state: string) => [newsFor("shopper", deal("start"), pay(state), now), newsFor("traveler", deal("start"), pay(state), now)];
    expect(both("traveler")).toEqual([null, "approve"]);
    expect(both("buyer")).toEqual(["pay", null]);
    expect(both("sending")).toEqual([null, null]);
    expect(both("securing")).toEqual([null, null]);
    expect(both("funded")).toEqual(["funded", "funded"]);
    expect(both("claimed")).toEqual(["claimed", null]);
    expect(both("confirmed")).toEqual([null, "confirmed"]);
    expect(both("disputed")).toEqual(["disputed", "disputed"]);
    expect(both("paid")).toEqual(["paid", "paid"]);
    expect(both("refunded")).toEqual(["refunded", "refunded"]);
  });

  it("doesn't nudge someone who may still be on the page, but never delays news about money", () => {
    expect(newsFor("shopper", deal("start"), pay("buyer", 60_000), now)).toBeNull();
    expect(newsFor("traveler", deal("start"), pay("traveler", 60_000), now)).toBeNull();
    expect(newsFor("traveler", deal("start"), pay("funded", 0), now)).toBe("funded");
  });

  it("says when two connected wallets share no network", () => {
    expect(newsFor("shopper", deal("start"), pay("wallets", undefined, { network: null }), now)).toBe("networks");
    expect(newsFor("shopper", deal("start"), pay("wallets", undefined, { network: null, travelerWallet: null }), now)).toBeNull();
  });

  it("says a deal was called off, even to someone never reached", () => {
    expect(newsFor("traveler", deal(null, "canceled"), null, now)).toBe("canceled");
    expect(newsFor("traveler", deal("canceled", "canceled"), null, now)).toBeNull();
  });
});

describe("dealPageUrl", () => {
  afterEach(() => vi.unstubAllEnvs());
  const at = (url: string) => {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/x");
    vi.stubEnv("DEAL_PAGE_URL", url);
    return dealPageUrl();
  };
  it("is off unless set, and only ever https away from this computer", () => {
    expect(at("")).toBeNull();
    expect(at("https://pay.example.com/anything")).toBe("https://pay.example.com");
    expect(at("http://localhost:8790")).toBe("http://localhost:8790");
    for (const bad of ["http://pay.example.com", "pay.example.com", "javascript:alert(1)"]) expect(() => at(bad)).toThrow(/https/);
  });
});

it("private links never reach logs or chat history", () => {
  const link = `https://pay.example.com/t/${"aB3_-".repeat(9)}`;
  expect(hidePrivateLinks(`Here: ${link}\nthanks`)).toBe("Here: https://pay.example.com/t/(private link)\nthanks");
  expect(hidePrivateLinks("See https://shop.example.com/t/shoes")).toContain("/t/shoes");
});
