import { describe, expect, it } from "vitest";
import {
  ensureStay,
  rememberQuestion,
  rememberItem,
  rememberQuote,
  rememberCounterparty,
  rememberOffer,
  rememberWait,
  clearWait,
  waitingMs,
  staySummary,
  recentTurnsText,
  llmStayBlock,
} from "./memory.js";
import type { StayMemory } from "./types.js";

describe("ensureStay", () => {
  it("creates a stay with openedAt when none is passed, else returns the existing one", () => {
    const made = ensureStay(undefined);
    expect(typeof made.openedAt).toBe("number");
    const existing: StayMemory = { lastItem: "iPhone" };
    expect(ensureStay(existing)).toBe(existing);
  });
});

describe("remember* setters", () => {
  it("trims and stores values", () => {
    const s: StayMemory = {};
    rememberItem(s, "  iPhone 15  ");
    rememberQuestion(s, "  What by?  ");
    rememberCounterparty(s, "  Ada  ", "  trav_1  ");
    rememberOffer(s, "  o1  ");
    expect(s.lastItem).toBe("iPhone 15");
    expect(s.lastQuestion).toBe("What by?");
    expect(s.lastTravelerName).toBe("Ada");
    expect(s.lastTravelerId).toBe("trav_1");
    expect(s.lastOfferId).toBe("o1");
  });

  it("truncates long values to their caps", () => {
    const s: StayMemory = {};
    rememberItem(s, "x".repeat(200));
    rememberQuestion(s, "q".repeat(400));
    rememberCounterparty(s, "n".repeat(200));
    expect(s.lastItem!.length).toBe(120);
    expect(s.lastQuestion!.length).toBe(280);
    expect(s.lastTravelerName!.length).toBe(80);
  });

  it("rememberQuote only keeps a positive, finite amount", () => {
    const s: StayMemory = {};
    rememberQuote(s, 1_500);
    expect(s.lastQuoteCents).toBe(1_500);
    rememberQuote(s, 0);
    rememberQuote(s, -5);
    rememberQuote(s, Number.NaN);
    expect(s.lastQuoteCents).toBe(1_500); // unchanged
  });
});

describe("wait tracking", () => {
  it("sets waitingSince once, measures elapsed, and clears", () => {
    const s: StayMemory = {};
    expect(waitingMs(s)).toBeNull();
    rememberWait(s, 1_000);
    rememberWait(s, 5_000); // idempotent — does not overwrite
    expect(s.waitingSince).toBe(1_000);
    expect(waitingMs(s, 61_000)).toBe(60_000);
    clearWait(s);
    expect(s.waitingSince).toBeUndefined();
    expect(waitingMs(s)).toBeNull();
  });
});

describe("staySummary", () => {
  it("joins the populated fields with ' · '", () => {
    const s: StayMemory = {
      lastItem: "iPhone",
      lastQuoteCents: 1_500,
      lastTravelerName: "Ada",
      lastOfferId: "o1",
      waitingSince: 0,
      lastQuestion: "What by?",
      lastAct: "META",
    };
    const out = staySummary(s, 60_000);
    expect(out).toContain("item=");
    expect(out).toContain("quote_cents=1500");
    expect(out).toContain("counterparty=Ada");
    expect(out).toContain("offer=o1");
    expect(out).toContain("waiting=");
    expect(out).toContain("last_ask=What by?");
    expect(out).toContain("last_act=META");
    expect(out).toContain(" · ");
  });

  it("is empty for an empty stay", () => {
    expect(staySummary({})).toBe("");
  });
});

describe("recentTurnsText + llmStayBlock", () => {
  it("formats the last n turns as role: text", () => {
    const turns = [
      { role: "user" as const, text: "hi" },
      { role: "assistant" as const, text: "hello" },
    ];
    expect(recentTurnsText(turns)).toBe("user: hi\nassistant: hello");
    expect(recentTurnsText([])).toBe("");
    expect(recentTurnsText(undefined)).toBe("");
  });

  it("keeps only the last n turns", () => {
    const turns = Array.from({ length: 10 }, (_, i) => ({ role: "user" as const, text: `m${i}` }));
    const out = recentTurnsText(turns, 3);
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain("m9");
    expect(out).not.toContain("m6");
  });

  it("combines stay summary and recent turns into the LLM block", () => {
    const block = llmStayBlock({ lastItem: "iPhone" }, [{ role: "user", text: "hi" }]);
    expect(block).toContain("Stay:");
    expect(block).toContain("Recent turns:");
    expect(llmStayBlock(undefined, [])).toBe("");
  });
});
