import { describe, expect, it } from "vitest";
import {
  BID_STATUSES,
  TRANSITIONS,
  canTransition,
  assertTransition,
  availableTransitions,
  isTerminal,
  isFundsHeld,
  mayExpire,
  IllegalTransitionError,
  type BidStatus,
} from "./bidStateMachine.js";

describe("canTransition / assertTransition — the happy escrow path", () => {
  it("allows each legal edge for its authorized actor", () => {
    expect(canTransition("pending", "accepted", "shopper")).toBe(true);
    expect(canTransition("accepted", "funded", "system")).toBe(true);
    expect(canTransition("funded", "purchased", "traveler")).toBe(true);
    expect(canTransition("purchased", "in_transit", "traveler")).toBe(true);
    expect(canTransition("in_transit", "arrived", "traveler")).toBe(true);
    expect(canTransition("arrived", "delivered", "system")).toBe(true);
  });

  it("returns the matched rule from assertTransition", () => {
    const rule = assertTransition("arrived", "delivered", "system");
    expect(rule.to).toBe("delivered");
    expect(rule.intent).toMatch(/handover/i);
  });
});

describe("illegal transitions fail closed", () => {
  it("rejects an edge that does not exist in the machine", () => {
    expect(canTransition("pending", "delivered", "system")).toBe(false);
    expect(() => assertTransition("pending", "delivered", "system")).toThrow(IllegalTransitionError);
  });

  it("rejects a legal edge attempted by the wrong actor", () => {
    // Only the shopper may accept a pending bid; a traveler may not.
    expect(canTransition("pending", "accepted", "traveler")).toBe(false);
    // Only the traveler may mark a funded bid purchased; the shopper may not.
    expect(canTransition("funded", "purchased", "shopper")).toBe(false);
    expect(() => assertTransition("funded", "purchased", "shopper")).toThrow(/only \[traveler\]/);
  });

  it("carries from/to/actor on the error for the API layer (409s)", () => {
    try {
      assertTransition("delivered", "funded", "admin");
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(IllegalTransitionError);
      const err = e as IllegalTransitionError;
      expect(err.from).toBe("delivered");
      expect(err.to).toBe("funded");
      expect(err.actor).toBe("admin");
    }
  });
});

describe("availableTransitions", () => {
  it("lists only the edges the actor may take", () => {
    expect(availableTransitions("pending", "shopper")).toEqual(["accepted"]);
    expect(availableTransitions("funded", "traveler")).toEqual(["purchased"]);
    expect(availableTransitions("funded", "shopper")).toEqual([]);
    expect(availableTransitions("delivered", "shopper")).toEqual(["disputed"]);
  });
});

describe("state predicates", () => {
  it("isTerminal: refunded / expired / withdrawn are terminal, others are not", () => {
    expect(isTerminal("refunded")).toBe(true);
    expect(isTerminal("expired")).toBe(true);
    expect(isTerminal("withdrawn")).toBe(true);
    expect(isTerminal("pending")).toBe(false);
    expect(isTerminal("delivered")).toBe(false); // can still be disputed
  });

  it("isFundsHeld: true once funded through the dispute window", () => {
    for (const s of ["funded", "purchased", "in_transit", "arrived", "disputed"] as BidStatus[]) {
      expect(isFundsHeld(s)).toBe(true);
    }
    for (const s of ["pending", "accepted", "delivered", "refunded", "expired", "withdrawn"] as BidStatus[]) {
      expect(isFundsHeld(s)).toBe(false);
    }
  });

  it("mayExpire: only pending and accepted", () => {
    expect(mayExpire("pending")).toBe(true);
    expect(mayExpire("accepted")).toBe(true);
    expect(mayExpire("funded")).toBe(false);
  });
});

describe("machine integrity invariants", () => {
  it("every transition target is a known BidStatus", () => {
    const known = new Set<string>(BID_STATUSES);
    for (const from of BID_STATUSES) {
      for (const rule of TRANSITIONS[from]) {
        expect(known.has(rule.to)).toBe(true);
      }
    }
  });

  it("terminal states have no outgoing edges", () => {
    for (const s of ["refunded", "expired", "withdrawn"] as BidStatus[]) {
      expect(TRANSITIONS[s]).toEqual([]);
    }
  });

  it("every transition names at least one authorized actor", () => {
    for (const from of BID_STATUSES) {
      for (const rule of TRANSITIONS[from]) {
        expect(rule.actors.length).toBeGreaterThan(0);
      }
    }
  });

  it("no bid can leave a terminal state", () => {
    for (const from of BID_STATUSES) {
      if (!isTerminal(from)) continue;
      for (const to of BID_STATUSES) {
        for (const actor of ["shopper", "traveler", "system", "admin"] as const) {
          expect(canTransition(from, to, actor)).toBe(false);
        }
      }
    }
  });
});
