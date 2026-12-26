import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nextState } from "./deals";
import { NETWORKS, networkFor } from "./networks";

describe("networks", () => {
  it("are test networks only", () => {
    expect(NETWORKS.map((n) => [n.key, n.chain.id])).toEqual([["base", 84532], ["ethereum", 11155111], ["avalanche", 43113]]);
    expect(NETWORKS.every((n) => n.chain.testnet)).toBe(true);
    for (const key of ["mainnet", "base-mainnet", "8453", ""]) expect(() => networkFor(key)).toThrow();
  });
});

describe("payments", () => {
  it("know nothing about the marketplace", () => {
    const dir = new URL(".", import.meta.url);
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && !x.includes(".test."))) {
      const code = readFileSync(new URL(f, dir), "utf8");
      for (const [, from] of code.matchAll(/from "([^"]+)"/g)) expect(from, f).toMatch(/^(\.\/|\.\.\/common$|@manebra\/(db|settlement|shared)$|viem|node:)/);
      expect(code, f).not.toMatch(/plugin(Offer|Request|Trip|User)|plugin_(offers|requests|trips|users)/);
    }
  });
});

describe("where a deal stands", () => {
  const t = Date.UTC(2027, 0, 1);
  const min = (n: number) => new Date(t + n * 60_000);
  type S = Parameters<typeof nextState>[1]["latest"]["state"];
  /** `at`: how many minutes after our last change the network's final block is. */
  const next = (state: string, latest: S, final: S, at = -10) =>
    nextState({ state, updatedAt: min(0), sendingUntil: min(20) }, { latest: { state: latest, deadline: min(99) }, final: { state: final, deadline: min(99) }, finalTime: min(at) })?.state ?? null;

  it.each([
    ["sending", "none", "none", -10, null], ["sending", "none", "none", 20, null], ["sending", "none", "none", 22, "buyer"],
    ["sending", "funded", "none", -10, "securing"], ["sending", "funded", "none", 30, "securing"], ["sending", "funded", "funded", 1, "funded"],
    ["securing", "funded", "none", -10, null], ["securing", "none", "none", -10, null], ["securing", "none", "none", 5, "sending"],
    ["securing", "none", "none", 22, "buyer"], ["securing", "funded", "funded", 5, "funded"], ["securing", "none", "funded", 5, "funded"],
    ["securing", "refunded", "funded", 5, "refunding"],
    ["funded", "claimed", "funded", -1, "claimed"], ["claimed", "funded", "funded", -1, null], ["claimed", "funded", "funded", 5, "funded"],
    ["funded", "none", "none", -1, null], ["funded", "none", "none", 5, "sending"], ["funded", "none", "funded", 5, null],
    ["confirmed", "paid", "confirmed", -1, "paying"], ["paying", "paid", "confirmed", 5, null], ["paying", "paid", "paid", 5, "paid"],
    ["paying", "confirmed", "confirmed", -1, null], ["paying", "confirmed", "confirmed", 5, "confirmed"],
    ["funded", "refunded", "funded", -1, "refunding"], ["refunding", "refunded", "refunded", 1, "refunded"],
  ] as [string, S, S, number, string | null][])("%s, now %s, final %s (%i min) → %s", (state, latest, final, at, expected) => {
    expect(next(state, latest, final, at)).toBe(expected);
  });
});
