/** IATA + city + country + metro. Same hub airport = one arrival city. */

export type AirportRow = {
  iata: string;
  city: string;
  country: string;
  metro: string;
  /** Full airport name — shown only when a metro has more than one airport. */
  name?: string;
  /** Extra keywords that identify this specific airport in a user's reply. */
  aka?: readonly string[];
};

export const AIRPORTS: readonly AirportRow[] = [
  { iata: "ACC", city: "Accra", country: "GH", metro: "accra" },
  { iata: "KMS", city: "Kumasi", country: "GH", metro: "kumasi" },
  { iata: "TML", city: "Tamale", country: "GH", metro: "tamale" },
  { iata: "LOS", city: "Lagos", country: "NG", metro: "lagos" },
  { iata: "ABV", city: "Abuja", country: "NG", metro: "abuja" },
  { iata: "NBO", city: "Nairobi", country: "KE", metro: "nairobi" },
  { iata: "JNB", city: "Johannesburg", country: "ZA", metro: "johannesburg" },
  { iata: "CPT", city: "Cape Town", country: "ZA", metro: "cape_town" },
  { iata: "ADD", city: "Addis Ababa", country: "ET", metro: "addis_ababa" },
  { iata: "CAI", city: "Cairo", country: "EG", metro: "cairo" },
  { iata: "JFK", city: "New York", country: "US", metro: "new_york", name: "John F. Kennedy", aka: ["jfk", "kennedy", "john f kennedy"] },
  { iata: "LGA", city: "New York", country: "US", metro: "new_york", name: "LaGuardia", aka: ["lga", "laguardia", "la guardia"] },
  { iata: "EWR", city: "New York", country: "US", metro: "new_york", name: "Newark Liberty", aka: ["ewr", "newark", "liberty"] },
  { iata: "IAD", city: "Washington", country: "US", metro: "washington", name: "Dulles", aka: ["iad", "dulles", "washington dulles"] },
  { iata: "DCA", city: "Washington", country: "US", metro: "washington", name: "Reagan National", aka: ["dca", "reagan", "national", "washington national"] },
  { iata: "ATL", city: "Atlanta", country: "US", metro: "atlanta" },
  { iata: "ORD", city: "Chicago", country: "US", metro: "chicago", name: "O'Hare", aka: ["ord", "o'hare", "ohare"] },
  { iata: "MDW", city: "Chicago", country: "US", metro: "chicago", name: "Midway", aka: ["mdw", "midway"] },
  { iata: "IAH", city: "Houston", country: "US", metro: "houston" },
  { iata: "LAX", city: "Los Angeles", country: "US", metro: "los_angeles" },
  { iata: "DFW", city: "Dallas", country: "US", metro: "dallas" },
  { iata: "BOS", city: "Boston", country: "US", metro: "boston" },
  { iata: "SFO", city: "San Francisco", country: "US", metro: "san_francisco" },
  { iata: "MIA", city: "Miami", country: "US", metro: "miami" },
  { iata: "SEA", city: "Seattle", country: "US", metro: "seattle" },
  { iata: "LHR", city: "London", country: "GB", metro: "london", name: "Heathrow", aka: ["lhr", "heathrow"] },
  { iata: "LGW", city: "London", country: "GB", metro: "london", name: "Gatwick", aka: ["lgw", "gatwick"] },
  { iata: "STN", city: "London", country: "GB", metro: "london", name: "Stansted", aka: ["stn", "stansted"] },
  { iata: "LCY", city: "London", country: "GB", metro: "london", name: "London City", aka: ["lcy", "london city", "city airport"] },
  { iata: "MAN", city: "Manchester", country: "GB", metro: "manchester" },
  { iata: "CDG", city: "Paris", country: "FR", metro: "paris", name: "Charles de Gaulle", aka: ["cdg", "charles de gaulle", "roissy"] },
  { iata: "ORY", city: "Paris", country: "FR", metro: "paris", name: "Orly", aka: ["ory", "orly"] },
  { iata: "FRA", city: "Frankfurt", country: "DE", metro: "frankfurt" },
  { iata: "MUC", city: "Munich", country: "DE", metro: "munich" },
  { iata: "AMS", city: "Amsterdam", country: "NL", metro: "amsterdam" },
  { iata: "MAD", city: "Madrid", country: "ES", metro: "madrid" },
  { iata: "FCO", city: "Rome", country: "IT", metro: "rome" },
  { iata: "DXB", city: "Dubai", country: "AE", metro: "dubai" },
  { iata: "DOH", city: "Doha", country: "QA", metro: "doha" },
  { iata: "IST", city: "Istanbul", country: "TR", metro: "istanbul" },
  { iata: "BOM", city: "Mumbai", country: "IN", metro: "mumbai" },
  { iata: "DEL", city: "Delhi", country: "IN", metro: "delhi" },
  { iata: "SIN", city: "Singapore", country: "SG", metro: "singapore" },
  { iata: "HKG", city: "Hong Kong", country: "HK", metro: "hong_kong" },
  { iata: "NRT", city: "Tokyo", country: "JP", metro: "tokyo", name: "Narita", aka: ["nrt", "narita"] },
  { iata: "HND", city: "Tokyo", country: "JP", metro: "tokyo", name: "Haneda", aka: ["hnd", "haneda"] },
  { iata: "ICN", city: "Seoul", country: "KR", metro: "seoul" },
  { iata: "PEK", city: "Beijing", country: "CN", metro: "beijing" },
  { iata: "PVG", city: "Shanghai", country: "CN", metro: "shanghai" },
  { iata: "SYD", city: "Sydney", country: "AU", metro: "sydney" },
  { iata: "GRU", city: "São Paulo", country: "BR", metro: "sao_paulo" },
  { iata: "EZE", city: "Buenos Aires", country: "AR", metro: "buenos_aires", name: "Ezeiza", aka: ["eze", "ezeiza"] },
  { iata: "AEP", city: "Buenos Aires", country: "AR", metro: "buenos_aires", name: "Aeroparque", aka: ["aep", "aeroparque", "jorge newbery"] },
  { iata: "SJO", city: "San José", country: "CR", metro: "san_jose" },
  { iata: "YYZ", city: "Toronto", country: "CA", metro: "toronto" },
];

/**
 * Towns that share a hub airport's catchment. Not a country collapse:
 * Accra ≠ Kumasi. Add a town here when it is served by that hub.
 */
export const CATCHMENTS: Record<string, string> = {
  tema: "accra",
  madina: "accra",
  kasoa: "accra",
  legon: "accra",
  "east legon": "accra",
  spintex: "accra",
  "airport residential": "accra",
  brooklyn: "new_york",
  manhattan: "new_york",
  queens: "new_york",
  "east harlem": "new_york",
  escazu: "san_jose",
  "escazú": "san_jose",
  quilmes: "buenos_aires",
  avellaneda: "buenos_aires",
};

/** Extra names that are not IATA (airport names, common short forms). */
export const ALIASES: Record<string, string> = {
  kotoka: "accra",
  "kotoka international": "accra",
  nyc: "new_york",
  "new york city": "new_york",
  "washington dc": "washington",
  "washington d.c.": "washington",
  dulles: "washington",
  "o'hare": "chicago",
  ohare: "chicago",
  heathrow: "london",
  gatwick: "london",
  "charles de gaulle": "paris",
  "cape town": "cape_town",
  "addis ababa": "addis_ababa",
  "los angeles": "los_angeles",
  "san francisco": "san_francisco",
  "hong kong": "hong_kong",
  "sao paulo": "sao_paulo",
  "são paulo": "sao_paulo",
  "san jose": "san_jose",
  "san josé": "san_jose",
  "buenos aires": "buenos_aires",
};

/**
 * Short forms that only count when they are the whole place ("LA"), never as a
 * word inside another name ("La Paz").
 */
export const SHORT_NAMES: Record<string, string> = {
  ny: "new_york",
  "new york ny": "new_york",
  la: "los_angeles",
  dc: "washington",
  sf: "san_francisco",
};

/**
 * Names people use for a country, by the country code used in AIRPORTS.
 * `gateway` is the city nearly all international flights use. Set it only when
 * there is one: having a single city in AIRPORTS doesn't make it the gateway
 * (we list only Toronto for Canada).
 */
export const COUNTRIES: Record<string, { name: string; aka?: readonly string[]; gateway?: string }> = {
  GH: { name: "Ghana", gateway: "Accra" },
  NG: { name: "Nigeria" },
  KE: { name: "Kenya" },
  ZA: { name: "South Africa" },
  ET: { name: "Ethiopia", gateway: "Addis Ababa" },
  EG: { name: "Egypt" },
  US: { name: "United States", aka: ["us", "usa", "america", "united states of america"] },
  GB: { name: "United Kingdom", aka: ["uk", "britain", "great britain", "england"] },
  FR: { name: "France" },
  DE: { name: "Germany" },
  NL: { name: "Netherlands", aka: ["holland"], gateway: "Amsterdam" },
  ES: { name: "Spain" },
  IT: { name: "Italy" },
  AE: { name: "United Arab Emirates", aka: ["uae", "emirates"] },
  QA: { name: "Qatar", gateway: "Doha" },
  TR: { name: "Turkey", aka: ["turkiye"] },
  IN: { name: "India" },
  JP: { name: "Japan" },
  KR: { name: "South Korea", aka: ["korea"] },
  CN: { name: "China" },
  AU: { name: "Australia" },
  BR: { name: "Brazil" },
  AR: { name: "Argentina" },
  CR: { name: "Costa Rica" },
  CA: { name: "Canada" },
};
