/**
 * Ask an approved store's own search, for when Google Shopping comes back thin.
 *
 * Google Shopping mixes every seller on the web: 40 rows for "pocket notebook"
 * can hold only two from the stores we accept. Amazon and Walmart have their own
 * SerpAPI searches, whose rows all come from that store and already carry its
 * real product link. The other stores have none, so for those we name the store
 * in the Google Shopping query.
 *
 * Each call here costs one SerpAPI search, so callers only use it as a fallback.
 */
import type { ProductListing } from "./types.js";
import { listingIdFor } from "./cache.js";
import { registrableDomain } from "./quality.js";
import { inferCategory, isNoResultsError, parsePriceToCents, searchGoogleShoppingLive } from "./serp-shopping.js";
import { VERIFIED_STORES, type StoreSlug } from "./verified-stores.js";

const STORE_TIMEOUT_MS = 20_000;

interface StoreRow {
  title?: string;
  thumbnail?: string;
  // Amazon
  link?: string;
  link_clean?: string;
  price?: string;
  extracted_price?: number;
  // Walmart
  product_page_url?: string;
  out_of_stock?: boolean;
  primary_offer?: { offer_price?: number };
}

const STORE_ENGINES: Partial<Record<StoreSlug, (query: string) => Record<string, string>>> = {
  amazon: (query) => ({ engine: "amazon", amazon_domain: "amazon.com", k: query }),
  walmart: (query) => ({ engine: "walmart", query }),
};

/** Walmart sends titles HTML-escaped ("Women &amp; Men"). */
function plainText(title: string): string {
  return title
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The stores to ask: the one the shopper named, else those with their own search. */
export function storesToAsk(merchant?: StoreSlug): StoreSlug[] {
  return merchant ? [merchant] : (Object.keys(STORE_ENGINES) as StoreSlug[]);
}

export async function searchStore(
  slug: StoreSlug,
  args: { query: string; shoppingCity?: string },
): Promise<ProductListing[]> {
  const store = VERIFIED_STORES.find((s) => s.slug === slug)!;
  const engine = STORE_ENGINES[slug];
  if (!engine) {
    const rows = await searchGoogleShoppingLive({ ...args, query: `${args.query} ${store.name}` });
    return rows.filter((l) => l.storeSlug === slug);
  }

  const apiKey = process.env.SERPAPI_API_KEY?.trim();
  if (!apiKey) throw new Error("Store search requires SERPAPI_API_KEY");
  const params = new URLSearchParams({ ...engine(args.query), api_key: apiKey });
  const res = await fetch(`https://serpapi.com/search.json?${params}`, {
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`SerpAPI ${slug} ${res.status}`);
  const data = (await res.json()) as { error?: string; organic_results?: StoreRow[] };
  if (data.error && !isNoResultsError(data.error)) throw new Error(`SerpAPI ${slug}: ${data.error}`);

  const listings: ProductListing[] = [];
  for (const row of data.organic_results ?? []) {
    const url = row.link_clean || row.product_page_url || row.link;
    const title = plainText(row.title ?? "").trim();
    if (!title || !url || row.out_of_stock) continue;
    // The link goes to the traveler as the page to buy from, so it must be the store's own.
    if (!store.domains.some((d) => d === registrableDomain(url))) continue;
    const priceCents = parsePriceToCents(row.extracted_price ?? row.primary_offer?.offer_price ?? row.price);
    if (priceCents == null) continue;
    listings.push({
      listingId: listingIdFor(slug, url),
      storeName: store.name,
      storeSlug: slug,
      productTitle: title,
      priceCents,
      currency: "USD",
      availability: "unknown",
      availabilityLabel: "See store",
      productUrl: url,
      urlVerified: true,
      imageUrl: row.thumbnail || "",
      shoppingCity: args.shoppingCity ?? "",
      category: inferCategory(args.query, title),
    });
  }
  return listings;
}
