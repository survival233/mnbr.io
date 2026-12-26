import type { CustomsPolicy } from "../src/customs";

/** Going into Ghana. Rough, deliberately high estimates of duty, VAT and levies together. */
export const ghana: Partial<CustomsPolicy> = {
  commercialRates: {
    electronics: 30,
    clothing_shoes: 25,
    cosmetics_sealed: 35,
    books_media: 5,
    food_sealed_nonperishable: 25,
    other: 30,
  },
};
