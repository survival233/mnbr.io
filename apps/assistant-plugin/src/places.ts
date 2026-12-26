/** Places and dates as assistants send them. Any city in any country. */
import { AIRPORTS, placeMetro } from "@manebra/geo";

/** The caller did something that isn't allowed. The message is shown to them. */
export class Refused extends Error {}

export type Place = { city: string; country: string; metro: string };

/** Codes that have a name but aren't countries. */
const NOT_COUNTRIES = new Set(["ZZ", "EU", "EZ", "UN", "QO", "XA", "XB"]);
const countryNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

export function toCountry(raw: string): string {
  const code = raw.trim().toUpperCase();
  const cc = code === "UK" ? "GB" : code;
  if (!/^[A-Z]{2}$/.test(cc) || NOT_COUNTRIES.has(cc) || !countryNames.of(cc)) {
    throw new Refused(`"${raw}" is not a two-letter country code, like US, GH or GB.`);
  }
  return cc;
}

/**
 * Towns served by the same airport city match each other (Tema and Accra). The country must
 * agree, so London in Canada is never mistaken for London in Britain.
 */
export function toPlace(rawCity: string, rawCountry: string): Place {
  const country = toCountry(rawCountry);
  const city = rawCity.trim().replace(/\s+/g, " ");
  const slug = city.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (!slug || /[^\p{L}\p{M}\s.'’-]/u.test(city)) {
    throw new Refused("Give the city by itself, in English letters, and the country separately.");
  }
  // Newark is an airport of the New York area rather than a city the shared list knows.
  const airport = AIRPORTS.find((a) => a.country === country && a.aka?.includes(city.toLowerCase()));
  const known = airport ? { id: airport.metro, city, country } : placeMetro(city);
  if (known?.country === country) {
    const isCode = /^[A-Z]{3}$/i.test(city);
    return { city: isCode ? placeMetro(city)?.city ?? city : city, country, metro: known.id };
  }
  return { city, country, metro: `${slug}_${country.toLowerCase()}` };
}

const DAY = 86_400_000;

/** YYYY-MM-DD → UTC midnight, the way date columns store it. */
export function toDay(raw: string, label: string): Date {
  const d = new Date(`${raw}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(d.getTime()) || fromDay(d) !== raw) {
    throw new Refused(`${label} must be a real date written like 2027-01-15.`);
  }
  return d;
}

export const fromDay = (d: Date) => d.toISOString().slice(0, 10);

/** The earliest day that is still "today" somewhere in the world. */
export const earliestToday = (now = Date.now()) => new Date(Math.floor((now - DAY / 2) / DAY) * DAY);

export const addDays = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
