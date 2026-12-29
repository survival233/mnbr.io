import type { CustomsPolicy } from "../src/customs";
import { ghana } from "./ghana";

export { everywhere } from "./everywhere";

/** Countries with their own rules, by the country the item is going to. */
export const countries: Readonly<Record<string, Partial<CustomsPolicy>>> = {
  GH: ghana,
};

/** Goods move between these countries without customs. */
export const customsUnions: readonly (readonly string[])[] = [
  // The European Union
  ["AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK"],
];
