import { describe, expect, it } from "vitest";
import { composeHostReply, hostBeats } from "./reply.js";
import type { StayMemory } from "./types.js";

const stay = (over: Partial<StayMemory> = {}): StayMemory => ({ ...over });

describe("composeHostReply — act-first leads", () => {
  it("META cancel acknowledges and then asks the follow", () => {
    const out = composeHostReply({ act: "META", meta: "cancel", stay: stay(), next: "What by?" });
    expect(out).toEqual(["Alright — we’ll leave that.", "What by?"]);
  });

  it("META (status) restates the open item", () => {
    const out = composeHostReply({ act: "META", stay: stay({ lastItem: "iPhone" }) });
    expect(out).toEqual(["iPhone."]);
  });

  it("META renders a 3-letter airport code as the city name", () => {
    const out = composeHostReply({ act: "META", stay: stay({ lastItem: "ACC" }) });
    expect(out).toEqual(["Accra."]);
  });

  it("META with no item says the request is still open", () => {
    const out = composeHostReply({ act: "META", stay: stay() });
    expect(out).toEqual(["This is still open."]);
  });

  it("REPAIR confirms the update, with or without an item", () => {
    expect(composeHostReply({ act: "REPAIR", stay: stay({ lastItem: "iPhone" }) })).toEqual(["Updated — iPhone."]);
    expect(composeHostReply({ act: "REPAIR", stay: stay() })).toEqual(["Updated."]);
  });

  it("REASK leads only when it has been waiting on a known item", () => {
    // no waitingSince → no lead, just the follow
    expect(composeHostReply({ act: "REASK", stay: stay({ lastItem: "iPhone" }), next: "What by?" })).toEqual(["What by?"]);
    // waiting 5 minutes on a known item → lead carries the wait badge
    const out = composeHostReply({ act: "REASK", stay: stay({ lastItem: "iPhone", waitingSince: 1_000 }), now: 301_000 });
    expect(out).toEqual(["iPhone (5m)."]);
  });

  it("CONTINUE acknowledges then follows", () => {
    expect(composeHostReply({ act: "CONTINUE", stay: stay(), next: "Anything else?" })).toEqual(["Got it.", "Anything else?"]);
  });
});

describe("composeHostReply — dedup and empties", () => {
  it("drops the lead when it duplicates the follow", () => {
    const out = composeHostReply({ act: "CONTINUE", stay: stay(), next: "Got it." });
    expect(out).toEqual(["Got it."]);
  });

  it("returns just the follow for an act with no lead", () => {
    expect(composeHostReply({ act: "NEW", stay: stay(), next: "What are you after?" })).toEqual(["What are you after?"]);
  });

  it("returns nothing when there is neither a lead nor a follow", () => {
    expect(composeHostReply({ act: "NEW", stay: stay() })).toEqual([]);
  });
});

describe("hostBeats", () => {
  it("splits a two-line reply into lead + follow, else follow only", () => {
    expect(hostBeats({ act: "CONTINUE", stay: stay(), next: "Anything else?" })).toEqual({
      lead: "Got it.",
      follow: "Anything else?",
    });
    expect(hostBeats({ act: "NEW", stay: stay(), next: "What are you after?" })).toEqual({
      follow: "What are you after?",
    });
  });
});
