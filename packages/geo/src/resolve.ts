import { AIRPORTS, ALIASES, CATCHMENTS, COUNTRIES, SHORT_NAMES, type AirportRow } from "./airports";

export type Metro = {
  id: string;
  city: string;
  country: string;
};

function slug(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function clean(raw: string): string {
  return raw.toLowerCase().replace(/[(),.]/g, " ").replace(/\s+/g, " ").trim();
}

function titleCity(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const BY_IATA = new Map<string, AirportRow>();
const BY_METRO = new Map<string, AirportRow>();
const BY_CITY = new Map<string, AirportRow>();

for (const row of AIRPORTS) {
  BY_IATA.set(row.iata.toLowerCase(), row);
  if (!BY_METRO.has(row.metro)) BY_METRO.set(row.metro, row);
  BY_CITY.set(clean(row.city), row);
}

function metroOf(row: AirportRow): Metro {
  return { id: row.metro, city: row.city, country: row.country };
}

/** Exact place: IATA, alias, catchment, or city name. Does not scan tokens in a sentence. */
function lookupExact(t: string): Metro | null {
  if (/^[a-z]{3}$/.test(t) && BY_IATA.has(t)) return metroOf(BY_IATA.get(t)!);

  const named = ALIASES[t] ?? CATCHMENTS[t] ?? SHORT_NAMES[t];
  if (named && BY_METRO.has(named)) return metroOf(BY_METRO.get(named)!);

  if (BY_CITY.has(t)) return metroOf(BY_CITY.get(t)!);
  if (BY_METRO.has(slug(t))) return metroOf(BY_METRO.get(slug(t))!);
  return null;
}

function lookupKnown(t: string): Metro | null {
  const exact = lookupExact(t);
  if (exact) return exact;

  for (const tok of t.split(/[\s\-–—/|]+/)) {
    if (tok.length === 3 && BY_IATA.has(tok)) return metroOf(BY_IATA.get(tok)!);
    const tokNamed = ALIASES[tok] ?? CATCHMENTS[tok];
    if (tokNamed && BY_METRO.has(tokNamed)) return metroOf(BY_METRO.get(tokNamed)!);
    if (BY_CITY.has(tok)) return metroOf(BY_CITY.get(tok)!);
  }
  return null;
}

/** A named place by itself (Lagos, ACC, New York). Not a full chat sentence. */
export function placeMetro(raw?: string | null): Metro | null {
  if (!raw?.trim()) return null;
  const t = clean(raw);
  if (!t) return null;
  return lookupExact(t);
}

function stripPlaceTail(raw: string): string {
  return raw
    .replace(/\s+(?:on|by|next|this|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b.*$/i, "")
    .replace(/[?!.,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const DEST_SHAPED =
  /\b(?:going|flying|heading|headed|traveling|travelling|off|trip|flight|fly)\s+to\s+(.+)$/i;

/**
 * Arrival city from an utterance. Dest-shaped ("I'm going to Lagos") wins;
 * otherwise a bare place. Never returns an IATA code.
 */
export function destinationMetro(raw?: string | null): Metro | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const shaped =
    trimmed.match(DEST_SHAPED) ||
    trimmed.match(/\bbe\s+(?:in|at)\s+(.+)$/i) ||
    trimmed.match(/\b(?:to|into)\s+([A-Za-z][A-Za-z\s.'-]{1,40})$/i);
  if (shaped?.[1]) {
    const inner = stripPlaceTail(shaped[1]);
    const found = placeMetro(inner) ?? lookupExact(clean(inner));
    if (found) return found;
  }
  return placeMetro(trimmed);
}

/** Origin city from "from X" or a bare place. */
export function originMetro(raw?: string | null): Metro | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const from = trimmed.match(/\bfrom\s+([A-Za-z][A-Za-z\s.'-]{1,40}?)(?:\s+to\b|$)/i);
  if (from?.[1]) {
    const found = placeMetro(stripPlaceTail(from[1]));
    if (found) return found;
  }
  return placeMetro(trimmed);
}

/**
 * IATA for flight search. A typed code stays itself (LGA → LGA);
 * a city/alias maps to that metro's primary airport (New York → JFK, Lagos → LOS).
 */
export function hubIata(raw?: string | null): string | null {
  if (!raw?.trim()) return null;
  const t = clean(raw);
  if (/^[a-z]{3}$/.test(t) && BY_IATA.has(t)) return BY_IATA.get(t)!.iata;
  const metro = placeMetro(raw) ?? resolveHub(raw);
  if (!metro) return null;
  const row = BY_METRO.get(metro.id);
  return row?.iata ?? null;
}

/**
 * Every airport serving the metro named by `raw` (city, IATA, alias, or
 * catchment). Returns [] for an unknown place, one row for a single-airport
 * metro (Accra), several for a multi-airport metro (New York → JFK/LGA/EWR).
 */
export function metroAirports(raw?: string | null): AirportRow[] {
  const metro = placeMetro(raw) ?? resolveHub(raw);
  if (!metro) return [];
  return AIRPORTS.filter((a) => a.metro === metro.id);
}

/**
 * The country named by `raw` and the cities we know in it, or null when `raw`
 * is not a country. `gateway` is set when one city takes nearly all international
 * flights (Ghana → Accra); without it, ask which city.
 */
export function countryCities(raw?: string | null): { country: string; cities: string[]; gateway?: string } | null {
  if (!raw?.trim()) return null;
  const t = clean(raw).replace(/^the /, "");
  for (const [code, c] of Object.entries(COUNTRIES)) {
    if (t !== c.name.toLowerCase() && !c.aka?.includes(t)) continue;
    const cities = AIRPORTS.filter((a) => a.country === code).map((a) => a.city);
    return { country: c.name, cities: [...new Set(cities)], ...(c.gateway && { gateway: c.gateway }) };
  }
  return null;
}

/**
 * Resolve a free-text airport reply to one specific airport among `candidates`:
 * by IATA token first (jfk → JFK), then by airport name / aka keyword
 * (newark → EWR, "la guardia" → LGA). Returns null when nothing clearly
 * matches, so the caller can fall back to the LLM or re-ask.
 */
export function resolveAirportInMetro<T extends { iata: string; name?: string; aka?: readonly string[] }>(
  raw: string | null | undefined,
  candidates: readonly T[],
): T | null {
  if (!raw?.trim() || !candidates.length) return null;
  const t = clean(raw);
  const tokens = new Set(t.split(/[\s\-–—/|]+/).filter(Boolean));
  for (const c of candidates) {
    if (tokens.has(c.iata.toLowerCase())) return c;
  }
  for (const c of candidates) {
    const keys = [c.name, ...(c.aka ?? [])]
      .filter((k): k is string => Boolean(k))
      .map((k) => clean(k));
    for (const k of keys) {
      if (k && t.includes(k)) return c;
    }
  }
  return null;
}

/**
 * IATA, hub city, airport alias, or catchment town → metro.
 * Unknown proper names are not hubs (use resolveMetro for those).
 */
export function resolveHub(raw?: string | null): Metro | null {
  if (!raw?.trim()) return null;
  const t = clean(raw);
  if (!t) return null;
  return lookupKnown(t);
}

/** Canonical hub city for matching stamps (Tema → Accra, ACC → Accra). */
export function hubCity(raw?: string | null): string | null {
  return resolveHub(raw)?.city ?? null;
}

/** Guest-facing town: catchment names stay (Tema), hubs use the airport city (Accra). */
export function guestTown(raw?: string | null): string | null {
  if (!raw?.trim()) return null;
  const t = clean(raw);
  if (!t) return null;
  if (CATCHMENTS[t]) return titleCity(raw);
  const known = lookupKnown(t);
  if (known) return known.city;
  if (/^[a-z][a-z\s'-]{1,40}$/.test(t)) return titleCity(raw);
  return null;
}

/**
 * Resolve free text or a stored trip city to a metro.
 * Known hubs and catchment towns share a metro. Unknown proper names get their own.
 * A different hub city is never collapsed (Accra ≠ Kumasi).
 */
export function resolveMetro(raw?: string | null): Metro | null {
  if (!raw?.trim()) return null;
  const t = clean(raw);
  if (!t) return null;

  const known = lookupKnown(t);
  if (known) return known;

  if (/^[a-z][a-z\s'-]{1,40}$/.test(t)) {
    const id = slug(t);
    if (!id) return null;
    return { id, city: titleCity(t), country: "" };
  }
  return null;
}

/** Same hub or catchment. Accra = Tema. Accra ≠ Kumasi. JFK = New York. */
export function sameMetro(a?: string | null, b?: string | null): boolean {
  const ma = resolveMetro(a);
  const mb = resolveMetro(b);
  if (!ma || !mb) return false;
  return ma.id === mb.id;
}
