import type { ProductListing, ProductSearchResult } from "./types.js";
import { hasSerpApiKey } from "./serp-shopping.js";
import { searchAllSources } from "./sources.js";
import { searchStore, storesToAsk } from "./store-search.js";
import { cacheListings, getCachedListing } from "./cache.js";
import { supportedShoppingCities, matchVerifiedStore } from "./verified-stores.js";
import { shopMarketForCity, nationalShopMarket, NoShopMarketError } from "./markets.js";
import {
  classifySearchQuery,
  filterCatalogListings,
  flattenCatalogListings,
  normalizeListing,
} from "./quality.js";

export { supportedShoppingCities, hasSerpApiKey, shopMarketForCity, nationalShopMarket, NoShopMarketError };
export {
  classifySearchQuery,
  filterCatalogListings,
  flattenCatalogListings,
  normalizeListing,
  resolveListingPick,
  titleMatchesQuery,
  significantQueryTokens,
} from "./quality.js";
export type { SearchQueryKind, FilterDropReason, FilterDrop } from "./quality.js";

/** Fewer than this is no choice for the shopper, so we ask the stores themselves. */
const MIN_CHOICES = 2;

/** Empty = national catalog. Never invent New York. */
export function catalogSearchCity(shoppingCity?: string | null): string {
  return shoppingCity?.trim() ?? "";
}

/**
 * Live product search across verified stores (Apple, Best Buy, Walmart, Target, Amazon).
 * Uses Google Shopping via SerpAPI — not each store's API, and not dummy data.
 * Catalog is national approved merchants; shoppingCity is optional and never defaults to a city.
 * Classify → Google Shopping → normalize → filter; if that leaves too few, ask the stores directly.
 */
export async function searchProducts(args: {
  query: string;
  shoppingCity?: string;
  merchant?: string;
}): Promise<ProductSearchResult> {
  const shoppingCity = catalogSearchCity(args.shoppingCity);
  const query = args.query.trim();
  if (!query) {
    return { query, shoppingCity, identifiedProduct: null, listings: [] };
  }
  const queryKind = classifySearchQuery(query);

  const keep = (rows: ProductListing[]) =>
    filterCatalogListings(rows.map(normalizeListing), query, queryKind).listings;

  let rows: ProductListing[] = [];
  let failure: unknown;
  try {
    rows = listingsForMerchant(
      await searchAllSources({ query, shoppingCity: shoppingCity || undefined }),
      args.merchant,
    );
  } catch (e) {
    // Without a key or a market, asking the stores would fail the same way.
    if (e instanceof NoShopMarketError || !hasSerpApiKey()) throw e;
    failure = e;
  }
  let filtered = keep(rows);
  if (filtered.length < MIN_CHOICES) {
    const before = filtered.length;
    const stores = storesToAsk(matchVerifiedStore(args.merchant ?? "")?.slug);
    const answers = await Promise.allSettled(
      stores.map((slug) => searchStore(slug, { query, shoppingCity: shoppingCity || undefined })),
    );
    answers.forEach((a, i) => {
      if (a.status === "fulfilled") rows = [...rows, ...a.value];
      else console.warn(`[catalog] ${stores[i]} search failed: ${a.reason?.message ?? a.reason}`);
    });
    if (failure && answers.every((a) => a.status === "rejected")) throw failure;
    filtered = keep(rows);
    console.log(`[catalog] few matches (${before}); asked ${stores.join(", ")}: now ${filtered.length}`);
  }
  cacheListings(flattenCatalogListings(filtered));

  return {
    query,
    shoppingCity,
    identifiedProduct: filtered[0]?.productTitle ?? null,
    listings: filtered,
  };
}

/** Keep rows for a named merchant (“from Amazon”). Unknown names leave the list as-is. */
export function listingsForMerchant(
  listings: ProductListing[],
  merchant?: string | null,
): ProductListing[] {
  if (!merchant?.trim()) return listings;
  const hit = matchVerifiedStore(merchant);
  if (!hit) return listings;
  return listings.filter((l) => l.storeSlug === hit.slug);
}

/** Resolve a listing the shopper selected from a recent live search. */
export function findListing(listingId: string, _shoppingCity?: string): ProductListing | null {
  return getCachedListing(listingId);
}
