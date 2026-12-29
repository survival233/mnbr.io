import { describe, expect, it } from "vitest";
import { parseItem, parseMerchant, parseMerchantName, parseMerchantNames, parseCartQty,
  parseCountedItem, extractProductUrl } from "./item";

describe("parseItem — product only, never the utterance", () => {
  it("returns null for shop intent without a named product", () => {
    expect(parseItem("I want to shop")).toBeNull();
    expect(parseItem("hello I want to shop")).toBeNull();
    expect(parseItem("can you help me shop")).toBeNull();
    expect(parseItem("shop for me")).toBeNull();
    expect(parseItem("something")).toBeNull();
  });

  it("extracts a concrete product from a request shell", () => {
    expect(parseItem("get me a PS5")).toBe("PS5");
    expect(parseItem("I want AirPods Pro")).toMatch(/AirPods Pro/i);
    expect(parseItem("hoodie")).toBe("hoodie");
  });

  it("keeps only the product when it sits inside other words", () => {
    expect(parseItem("I want you to shop me a PS5 from the US")).toMatch(/^PS5$/i);
    expect(parseItem("A USB-C charger from Amazon")).toMatch(/^USB-C charger$/i);
    expect(parseMerchant("A USB-C charger from Amazon")).toBe("amazon");
    expect(parseMerchant("hoodie")).toBeNull();
    expect(parseMerchantName("target")).toBe("target");
    expect(parseMerchantName("from Target")).toBe("target");
    expect(parseMerchantNames("Apple iPad Target")).toEqual(["apple", "target"]);
  });

  it("parses cart qty from CONTINUE copy", () => {
    expect(parseCartQty("2 of those")).toBe(2);
    expect(parseCartQty("50 of those")).toBe(50);
    expect(parseCartQty("the pink one instead")).toBeNull();
  });

  it.each([
    ["I need 10 iPhones", 10, "iPhones", "I need iPhones"],
    ["50 pairs of Nike shoes to Lagos", 50, "Nike shoes to Lagos", "Nike shoes to Lagos"],
    ["get me three books", 3, "books", "get me books"],
    ["can you find a dozen hoodies", 12, "hoodies", "can you find hoodies"],
    ["2 x PS5", 2, "PS5", "PS5"],
  ])("reads how many in %s", (text, quantity, item, rest) => {
    expect(parseCountedItem(text)).toEqual({ quantity, item, rest });
  });

  it.each(["a 12 pack of socks", "12 pack of socks", "I want a 65 inch TV", "65 inch TV", "501 jeans", "2TB hard drive", "2 TB hard drive", "iPhone 17", "1 book",
    "2 of those", "in 2 weeks", "2 weeks", "20 dollars", "March 3", "3 March", "5"])("doesn't mistake %s for a quantity", (text) => {
    expect(parseCountedItem(text)).toBeNull();
  });

  it("does not treat a city or date as an item", () => {
    expect(parseItem("New York")).toBeNull();
    expect(parseItem("Tema")).toBeNull();
    expect(parseItem("tomorrow")).toBeNull();
  });

  it("does not fill item with a pasted product URL", () => {
    expect(parseItem("https://www.ebay.com/itm/usb-c-charger")).toBeNull();
    expect(extractProductUrl("https://www.ebay.com/itm/usb-c-charger")).toMatch(/^https:\/\//);
  });
});
