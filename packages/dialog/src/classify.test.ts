import { describe, expect, it } from "vitest";
import { actFromModel, classifyTurn, type ClassifiedTurn, type DialogSession } from "./classify";

function sess(partial: Partial<DialogSession>): DialogSession {
  return {
    step: "idle",
    shoppingCity: "New York",
    pending: null,
    ...partial,
  };
}

function act(s: DialogSession, text: string, hasPhoto = false): ClassifiedTurn {
  return classifyTurn(s, { text, hasPhoto });
}

describe("classifyTurn — a committed order is never silently restarted as a search", () => {
  const committed = (over: Partial<DialogSession> = {}) =>
    sess({
      step: "await_traveler_decision",
      searchQuery: "AirPods",
      selected: { productTitle: "AirPods Pro" },
      stay: { lastItem: "AirPods Pro", lastOfferId: "offer-1" },
      ...over,
    });

  for (const q of ["found anybody yet?", "any luck?", "did you find a traveler?", "you there?"]) {
    it(`ambiguous "${q}" does not become a new search`, () => {
      expect(act(committed(), q).act, q).not.toBe("NEW");
    });
  }

  it("a stray product-ish phrase does not abandon the in-flight order", () => {
    // Before: parseItem pulled a product token out and fell through to NEW -> SKU_TOO_FEW.
    const t = act(committed(), "any news on my airpods?");
    expect(t.act).not.toBe("NEW");
  });

  it("the committed guard follows the order via stay memory even if the step drifts", () => {
    const t = act(committed({ step: "idle" }), "found anyone?");
    expect(t.act).not.toBe("NEW");
  });

  it("an explicit replacement still starts a new search", () => {
    expect(act(committed(), "actually search for a PS5 instead").act).toBe("NEW");
  });

  it("does not change intake: a bare product while idle is still a search", () => {
    expect(act(sess({ step: "idle" }), "airpods pro").act).toBe("NEW");
  });
});

describe("classifyTurn — open question after a gap is never a search", () => {
  it("fuzzy date typo fills need_by (tomorow)", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      selected: { productTitle: "PS5" },
      pending: {
        slot: "need_by",
        proposed: "15th August",
        kind: "date",
        prompt: "Need it by 15th August?",
      },
    });
    const t = act(s, "tomorow");
    expect(t.act).toBe("CONTINUE");
    expect(t.slot).toBe("need_by");
    expect(t.value).toBeTruthy();
  });

  it("weekday typo teusday fills date", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "charger",
      pending: { slot: "need_by", proposed: "Friday", kind: "date", prompt: "Need it by Friday?" },
    });
    expect(act(s, "teusday").act).toBe("CONTINUE");
  });

  it("single word binds to last listing option", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "hoodie",
      listings: [
        { storeName: "Target", productTitle: "Black hoodie", priceCents: 4000 },
        { storeName: "Walmart", productTitle: "Grey hoodie", priceCents: 2500 },
      ],
      pending: {
        slot: "listing",
        proposed: "0",
        kind: "choice",
        prompt: "Pick one",
        options: [
          { id: "0", label: "Target" },
          { id: "1", label: "Walmart" },
        ],
      },
    });
    const t = act(s, "black");
    expect(t.act).toBe("CONTINUE");
    expect(t.optionIndex).toBe(0);
  });

  it("the cheaper one binds to lowest-priced option", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "hoodie",
      listings: [
        { storeName: "Target", productTitle: "Hoodie A", priceCents: 4000 },
        { storeName: "Walmart", productTitle: "Hoodie B", priceCents: 2500 },
      ],
      pending: { slot: "listing", proposed: "0", kind: "choice", prompt: "Pick one" },
    });
    const t = act(s, "the cheaper one");
    expect(t.act).toBe("CONTINUE");
    expect(t.optionIndex).toBe(1);
  });

  it("bare hmm / that re-asks the open question", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      pending: { slot: "need_by", proposed: "15th August", kind: "date", prompt: "Need it by 15th August?" },
    });
    expect(act(s, "hmm").act).toBe("REASK");
    expect(act(s, "that").act).toBe("REASK");
  });

  it("ok while a slot is open continues (apply proposed)", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      pending: { slot: "need_by", proposed: "15th August", kind: "date", prompt: "Need it by 15th August?" },
    });
    expect(act(s, "ok").act).toBe("CONTINUE");
  });

  it("Amaa fuzzy-matches traveler option", () => {
    const s = sess({
      step: "await_traveler",
      searchQuery: "PS5",
      ranked: [{ name: "Ama", departs: "Fri" }],
      pending: {
        slot: "traveler",
        proposed: "0",
        kind: "choice",
        prompt: "Pick a traveler",
        options: [{ id: "0", label: "Ama" }],
      },
    });
    const t = act(s, "Amaa");
    expect(t.act).toBe("CONTINUE");
    expect(t.optionIndex).toBe(0);
  });

  it("actually Friday repairs a filled date", () => {
    const s = sess({
      step: "await_max_fee",
      searchQuery: "PS5",
      deadline: new Date("2026-08-20"),
      pending: { slot: "delivery_fee", proposed: 3000, kind: "money", prompt: "Cap?" },
    });
    const t = act(s, "actually make it Friday");
    expect(t.act).toBe("REPAIR");
    expect(t.slot).toBe("need_by");
  });

  it("ambiguous fragment while requested_slot is set is REASK not NEW", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      pending: { slot: "need_by", proposed: "15th August", kind: "date", prompt: "Need it by 15th August?" },
    });
    expect(act(s, "stuff").act).toBe("REASK");
    expect(act(s, "maybe").act).toBe("REASK");
  });

  it("unmistakable new item (photo or replacement product) is NEW", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      pending: { slot: "need_by", proposed: "15th August", kind: "date", prompt: "Need it by 15th August?" },
    });
    expect(act(s, "actually get me a charger instead").act).toBe("NEW");
    expect(act(s, "", true).act).toBe("NEW");
    expect(act(s, "", true).act).toBe("NEW");
  });

  it("bare yes on SKU cards is a reask, not pick-first / yes-to-search", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "USB-C charger",
      listings: [
        { storeName: "Target", productTitle: "USB-C Charger", priceCents: 39999 },
        { storeName: "Amazon", productTitle: "USB-C Charger 25W", priceCents: 1599 },
      ],
      pending: {
        slot: "listing",
        proposed: "0",
        kind: "choice",
        prompt: "Found a few — any of these, or want me to narrow?",
      },
    });
    expect(act(s, "yes").act).toBe("REASK");
    const pick = act(s, "1");
    expect(pick.act).toBe("CONTINUE");
    expect(pick.optionIndex).toBe(0);
    const byPrice = act(s, "the 15.99 one");
    expect(byPrice.act).toBe("CONTINUE");
    expect(byPrice.optionIndex).toBe(1);
  });

  it("picker 1 and pink 512GB resolve on persisted listings", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "iphone",
      listings: [
        {
          storeName: "Amazon",
          productTitle: "Apple iPhone 15 Pro Max Pink 256GB",
          priceCents: 119900,
          variants: [
            {
              productTitle: "Apple iPhone 15 Pro Max Pink 512GB",
              priceCents: 129900,
              color: "pink",
              storage: "512GB",
            },
          ],
        },
        { storeName: "Target", productTitle: "Apple iPhone 15 128GB", priceCents: 79900 },
      ],
      pending: {
        slot: "listing",
        proposed: null,
        kind: "choice",
        prompt: "Found a few — any of these, or want me to narrow?",
      },
    });
    expect(act(s, "1").act).toBe("CONTINUE");
    expect(act(s, "1").optionIndex).toBe(0);
    expect(act(s, "pink 512GB").act).toBe("CONTINUE");
    expect(act(s, "pink 512GB").optionIndex).toBe(0);
  });

  it("merchant name picks the store, including let's-go-with filler", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "ipad a16",
      listings: [
        { storeName: "Target", storeSlug: "target", productTitle: "Apple iPad", priceCents: 39999 },
        { storeName: "Best Buy", storeSlug: "bestbuy", productTitle: "Apple 11-inch iPad A16 chip with Wi-Fi md4", priceCents: 49499 },
      ],
      pending: {
        slot: "listing",
        proposed: null,
        kind: "choice",
        prompt: "Found a few — any of these, or want me to narrow?",
      },
    });
    expect(act(s, "Lets go with Target").act).toBe("CONTINUE");
    expect(act(s, "Lets go with Target").optionIndex).toBe(0);
    expect(act(s, "from Target").act).toBe("CONTINUE");
    expect(act(s, "from Target").optionIndex).toBe(0);
    expect(act(s, "target").act).toBe("CONTINUE");
    expect(act(s, "target").optionIndex).toBe(0);
    expect(act(s, "Apple iPad Target").act).toBe("CONTINUE");
    expect(act(s, "Apple iPad Target").optionIndex).toBe(0);
  });

  it("names a store with two rows as CONTINUE filter, not Best Buy", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "ipad a16",
      listings: [
        { storeName: "Target", storeSlug: "target", productTitle: "Apple iPad", priceCents: 39999 },
        { storeName: "Target", storeSlug: "target", productTitle: "Apple iPad A16 256GB", priceCents: 49999 },
        { storeName: "Best Buy", storeSlug: "bestbuy", productTitle: "Apple 11-inch iPad A16", priceCents: 49499 },
      ],
      pending: {
        slot: "listing",
        proposed: null,
        kind: "choice",
        prompt: "Pick 1–4, or name the store.",
      },
    });
    const t = act(s, "from Target");
    expect(t.act).toBe("CONTINUE");
    expect(t.slot).toBe("listing");
    expect(t.value).toBe("merchant:target");
    expect(t.optionIndex).toBeUndefined();
  });

  it("picker provenance: a number not on this session’s list is REASK", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "ipad a16",
      listings: [
        { storeName: "Target", storeSlug: "target", productTitle: "Apple iPad", priceCents: 39999 },
        { storeName: "Best Buy", storeSlug: "bestbuy", productTitle: "Apple iPad A16", priceCents: 49499 },
      ],
      pending: {
        slot: "listing",
        proposed: null,
        kind: "choice",
        prompt: "Pick 1–4, or name the store.",
        options: [
          { id: "1", label: "1. Apple iPad · Target · $399.99" },
          { id: "2", label: "2. Apple iPad A16 · Best Buy · $494.99" },
        ],
      },
    });
    expect(act(s, "2").act).toBe("CONTINUE");
    expect(act(s, "2").optionIndex).toBe(1);
    expect(act(s, "99").act).toBe("REASK");
    expect(act(s, "99").optionIndex).toBeUndefined();
  });

  it("yes on recap wait is CONTINUE pay, not a new search", () => {
    const s = sess({
      step: "await_pay_confirm",
      searchQuery: "USB-C charger",
      selected: { productTitle: "USB-C Charger 25W" },
      pending: {
        slot: "pay",
        proposed: "abc123",
        kind: "bool",
        prompt: "That’s the total. Say yes and I’ll send the pay sheet.",
      },
    });
    const t = act(s, "yes");
    expect(t.act).toBe("CONTINUE");
    expect(t.slot).toBe("pay");
  });

  it("expired / resend wallet on recap wait is CONTINUE pay, not a new shop", () => {
    const s = sess({
      step: "await_pay_confirm",
      searchQuery: "USB-C charger",
      selected: { productTitle: "USB-C Charger 25W" },
      pending: {
        slot: "pay",
        proposed: "abc123",
        kind: "bool",
        prompt: "That’s the total. Say yes and I’ll send the pay sheet.",
      },
    });
    expect(act(s, "Wallet link expired so send new link").act).toBe("CONTINUE");
    expect(act(s, "Send me a new agent card wallet link").slot).toBe("pay");
    expect(act(s, "Yes resend wallet link").act).toBe("CONTINUE");
  });

  it("2 of those continues the cart, not a new search", () => {
    const s = sess({
      step: "await_listing",
      searchQuery: "charger",
      listings: [
        { storeName: "Amazon", productTitle: "USB-C Charger 25W", priceCents: 1599 },
        { storeName: "Walmart", productTitle: "Anker charger", priceCents: 1899 },
      ],
      pending: { slot: "listing", proposed: null, kind: "choice", prompt: "Found a few" },
    });
    const t = act(s, "2 of those");
    expect(t.act).toBe("CONTINUE");
    expect(t.slot).toBe("listing");
    expect(t.value).toBe(2);
  });

  it("cancel / status win over CONTINUE while a slot is open", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      pending: { slot: "need_by", proposed: "15th August", kind: "date", prompt: "Need it by?" },
    });
    expect(act(s, "cancel").act).toBe("META");
    expect(act(s, "cancel").meta).toBe("cancel");
    expect(act(s, "status").act).toBe("META");
  });

  it("malformed model act falls back to REASK never NEW", () => {
    const s = sess({
      step: "await_deadline",
      pending: { slot: "need_by", proposed: "x", kind: "date", prompt: "Need it by?" },
    });
    expect(actFromModel(undefined, s)).toBe("REASK");
    expect(actFromModel({ nope: true }, s)).toBe("REASK");
    expect(actFromModel("SEARCH", s)).toBe("REASK");
  });

  it("recap title is not a new shop", () => {
    const s = sess({
      step: "await_traveler_decision",
      searchQuery: "Sony WH-1000XM5",
      selected: {
        productTitle: "Sony WH-1000XM5 Wireless Headphones",
      },
    });
    expect(act(s, "Sony WH-1000XM5 Wireless Headphones").act).not.toBe("NEW");
  });

  it("gap does not change classification (same utterance, same state)", () => {
    const s = sess({
      step: "await_deadline",
      searchQuery: "PS5",
      pending: { slot: "need_by", proposed: "15th August", kind: "date", prompt: "Need it by?" },
    });
    const now = act(s, "tomorow");
    const later = act({ ...s }, "tomorow");
    expect(now.act).toBe(later.act);
    expect(now.act).toBe("CONTINUE");
  });
});

describe("classifyTurn — item is a product, not the raw sentence", () => {
  it("vague shop intent is not NEW", () => {
    const s = sess({ step: "idle" });
    expect(act(s, "I want to shop").act).not.toBe("NEW");
    expect(act(s, "hello I want to shop").act).not.toBe("NEW");
    expect(act(s, "I want to shop").slot).toBe("product");
  });

  it("extracts the product from a shopping sentence", () => {
    const s = sess({ step: "idle" });
    const t = act(s, "get me a PS5");
    expect(t.act).toBe("NEW");
    expect(t.query).toBe("PS5");
  });

  it("extracts a product buried in other words", () => {
    const s = sess({ step: "idle" });
    const t = act(s, "I want you to shop me a PS5 from the US");
    expect(t.act).toBe("NEW");
    expect(t.query).toMatch(/^PS5$/i);
  });

  it("photo is NEW without using the raw sentence as the item", () => {
    const s = sess({ step: "idle" });
    const t = act(s, "please shop this", true);
    expect(t.act).toBe("NEW");
    expect(t.query).not.toBe("please shop this");
  });
});

describe("classifyTurn — words said to the agent are never a product or a place", () => {
  const asks: Array<[string, Partial<DialogSession>]> = [
    ["nothing yet", { step: "idle" }],
    ["the product", { step: "await_product", pending: { slot: "product", proposed: null, kind: "text", prompt: "What?" } }],
    ["the city", { step: "await_delivery_city", searchQuery: "pen", pending: { slot: "delivery_city", proposed: null, kind: "text", prompt: "Where?" } }],
    ["a traveler", { step: "await_traveler_decision", searchQuery: "pen", stay: { lastOfferId: "o1" } }],
  ];
  for (const [asked, state] of asks) {
    it.each(["restart", "Restart.", "start again", "new order", "quit", "Exit!"])(`waiting for ${asked}: "%s" starts over`, (w) => {
      expect(act(sess(state), w)).toEqual({ act: "META", meta: "cancel" });
    });
    it.each(["hi", "Hello", "hey there!", "start", "menu", "help", "Help?", "thanks", "Thank you!"])(`waiting for ${asked}: "%s" gets the question again`, (w) => {
      const t = act(sess(state), w);
      expect([t.act, t.value, t.query]).toEqual(["REASK", undefined, undefined]);
    });
  }

  it.each(["menu board", "exit sign", "hello kitty mug", "thank you cards", "quit smoking patches", "start button"])('still shops for "%s"', (item) => {
    const t = act(sess(asks[1]![1]), item);
    expect([t.act, t.slot]).toEqual(["CONTINUE", "product"]);
  });
});
