import type { CustomsPolicy } from "../src/customs";

/** Every country, unless its own file says otherwise. */
export const everywhere: CustomsPolicy = {
  /** The most of one item that still counts as a personal amount. MNBR's choice, not a law. */
  personalLimit: {
    electronics: 2,
    clothing_shoes: 6,
    cosmetics_sealed: 4,
    books_media: 5,
    food_sealed_nonperishable: 6,
    other: 3,
  },
  /** Customs charges on larger amounts, in percent of the price. None: they are declined. */
  commercialRates: null,
};
