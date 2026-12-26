/** Small helpers shared by the marketplace and payments, so neither needs the other's. */

/** The caller did something that isn't allowed. The message is shown to them. */
export class Refused extends Error {}

export const DAY = 24 * 3600_000;
export const fromDay = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
