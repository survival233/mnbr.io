import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchProducts } from "./search.js";
import { titleMatchesQuery } from "./quality.js";

const google = (title: string, source: string, price = 12.99) => ({
  title, source, extracted_price: price, product_id: "g1", thumbnail: "https://img.example/g.jpg",
  product_link: `https://www.google.com/search?prds=${encodeURIComponent(source + title)}`,
});
const amazon = (title: string, price: number, id: string) => ({
  title, extracted_price: price, thumbnail: "https://img.example/a.jpg",
  link: `https://www.amazon.com/x/dp/${id}/ref=sr_1_1?qid=1`, link_clean: `https://www.amazon.com/x/dp/${id}/`,
});
const walmart = (title: string, price: number, id: string, extra = {}) => ({
  title, primary_offer: { offer_price: price }, thumbnail: "https://img.example/w.jpg",
  product_page_url: `https://www.walmart.com/ip/x/${id}`, out_of_stock: false, ...extra,
});

/** Answers each SerpAPI engine; an Error value makes that engine fail. */
function serp(answers: Record<string, unknown>) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const p = new URL(input).searchParams;
    const engine = p.get("engine")!;
    asked.push(`${engine}:${p.get("q") ?? p.get("k") ?? p.get("query")}`);
    const a = answers[engine];
    if (a instanceof Error) return new Response("no", { status: 500 });
    return new Response(JSON.stringify(a ?? {}));
  });
  return asked;
}

beforeEach(() => {
  vi.stubEnv("SERPAPI_API_KEY", "test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneMatch = {
  shopping_results: [
    google("Pocket Notebook", "Rifle Paper Co."),
    google("Pocket Notebook Leather", "lochby.com"),
    google("12 Pack Pocket Notebook", "Target"),
  ],
};

describe("when Google Shopping has too few rows from approved stores", () => {
  it("asks Amazon and Walmart and offers their products", async () => {
    const asked = serp({
      google_shopping: oneMatch,
      amazon: { organic_results: [amazon("Small Pocket Notebooks, 3 Pack", 7.99, "B01")] },
      walmart: { organic_results: [walmart("Pocket Notebook for Women &amp; Men", 4.59, "9")] },
    });
    const { listings } = await searchProducts({ query: "pocket notebook" });
    expect(asked).toEqual(["google_shopping:pocket notebook", "amazon:pocket notebook", "walmart:pocket notebook"]);
    expect(listings.map((l) => [l.storeSlug, l.priceCents])).toEqual([["walmart", 459], ["amazon", 799], ["target", 1299]]);
    expect(listings[0]!.productTitle).toBe("Pocket Notebook for Women & Men");
    expect(listings[1]).toMatchObject({ productUrl: "https://www.amazon.com/x/dp/B01/", urlVerified: true });
  });

  it("does not spend extra searches when there is already a choice", async () => {
    const asked = serp({
      google_shopping: { shopping_results: [google("Pocket Notebook A", "Target"), google("Pocket Notebook B", "Walmart")] },
    });
    expect((await searchProducts({ query: "pocket notebook" })).listings).toHaveLength(2);
    expect(asked).toHaveLength(1);
  });

  it("asks only the store the shopper named", async () => {
    const asked = serp({ google_shopping: oneMatch, amazon: { organic_results: [amazon("Pocket Notebook", 5, "B02")] } });
    const { listings } = await searchProducts({ query: "pocket notebook", merchant: "amazon" });
    expect(asked.slice(1)).toEqual(["amazon:pocket notebook"]);
    expect(listings.map((l) => l.storeSlug)).toEqual(["amazon"]);
  });

  it("names the store in the search when it has no search of its own", async () => {
    const asked = serp({ google_shopping: oneMatch });
    const { listings } = await searchProducts({ query: "pocket notebook", merchant: "target" });
    expect(asked[1]).toBe("google_shopping:pocket notebook Target");
    expect(listings.every((l) => l.storeSlug === "target")).toBe(true);
  });

  it("still rejects the wrong product, used items, sold-out items and other sites", async () => {
    serp({
      google_shopping: {},
      amazon: {
        organic_results: [
          amazon("Apple iPhone 18 Pro (Renewed)", 1244, "R"),
          amazon("Apple iPhone 15", 700, "W"),
          { ...amazon("Apple iPhone 18", 900, "X"), link_clean: "https://notamazon.com/dp/X" },
          amazon("iPhone 18 Pro Black 256GB", 1439, "OK"),
        ],
      },
      walmart: { organic_results: [walmart("Apple iPhone 18", 899, "S", { out_of_stock: true })] },
    });
    const { listings } = await searchProducts({ query: "iphone 18" });
    expect(listings.map((l) => l.productUrl)).toEqual(["https://www.amazon.com/x/dp/OK/"]);
  });
});

describe("when a search fails", () => {
  it("keeps going if one store is down", async () => {
    serp({ google_shopping: oneMatch, amazon: new Error(), walmart: { organic_results: [walmart("Pocket Notebook", 3, "1")] } });
    expect((await searchProducts({ query: "pocket notebook" })).listings).toHaveLength(2);
  });

  it("uses the stores when Google Shopping is down", async () => {
    serp({ google_shopping: new Error(), amazon: { organic_results: [amazon("Pocket Notebook", 5, "B")] }, walmart: new Error() });
    expect((await searchProducts({ query: "pocket notebook" })).listings).toHaveLength(1);
  });

  it("reports the failure when everything is down", async () => {
    serp({ google_shopping: new Error(), amazon: new Error(), walmart: new Error() });
    await expect(searchProducts({ query: "pocket notebook" })).rejects.toThrow(/Google Shopping 500/);
  });

  it("treats SerpAPI's no-results message as an empty list", async () => {
    serp({
      google_shopping: { error: "Google hasn't returned any results for this query." },
      amazon: {}, walmart: { error: "The product has not found." },
    });
    expect((await searchProducts({ query: "zzz" })).listings).toEqual([]);
  });
});

describe("plurals", () => {
  it("matches one against many, without loosening the model", () => {
    expect(titleMatchesQuery("pocket notebook", "Pocket Notebooks, 3 Pack")).toBe(true);
    expect(titleMatchesQuery("airpods", "Apple AirPods Pro")).toBe(true);
    expect(titleMatchesQuery("iphone 17 plus", "iPhone 17 Plu")).toBe(false);
    expect(titleMatchesQuery("iphone 18", "Apple iPhone 15")).toBe(false);
  });
});
