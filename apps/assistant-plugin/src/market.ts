/**
 * Trips, requests and offers between people who use MNBR from their own assistant.
 * Nothing here moves money: an agreed offer is only the terms both people accepted.
 *
 * Every function takes the signed-in person's id, and only ever changes what is theirs.
 */
import { prisma, type PluginOffer, type PluginRequest, type PluginTrip, type Prisma } from "@manebra/db";
import { computeFees, formatUsd } from "@manebra/shared";
import type { Agreements } from "./payments/deals";
import { describePayment, dropUnpaid, paymentsFor, type Payment } from "./payments/status";
import { addDays, earliestToday, fromDay, Refused, toCountry, toDay, toPlace } from "./places";

type Tx = Prisma.TransactionClient;

/** Where people approve and pay for a deal, once payments are set up. */
let dealUrl: ((offerId: string) => string) | null = null;
export const setDealUrl = (url: typeof dealUrl) => void (dealUrl = url);

export const CATEGORIES = [
  "electronics", "clothing_shoes", "cosmetics_sealed", "books_media", "food_sealed", "textiles", "crafts", "household", "toys",
] as const;

/** The live test lockbox accepts at most $500 per deal. */
const DEAL_LIMIT_CENTS = 50_000;
const MAX_OPEN = 20;
/** The lockbox can't hold a deal longer than 180 days; leave room for agreeing and paying. */
const MAX_DAYS_AHEAD = 170;
const OFFER_TTL_MS = 72 * 3600_000;

const cents = (usd: number, label: string) => {
  const c = Math.round(usd * 100);
  if (Math.abs(usd * 100 - c) > 1e-6) throw new Refused(`${label} can't have more than two decimals.`);
  return c;
};

const notFound = (what: string) => new Refused(`That ${what} doesn't exist or isn't yours.`);
const lockUser = (tx: Tx, userId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;

/** Lock order is always request, then trip, so two answers can't deadlock. */
async function lockPair(tx: Tx, requestId: string, tripId: string) {
  await tx.$queryRaw`SELECT 1 FROM plugin_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT 1 FROM plugin_trips WHERE id = ${tripId}::uuid FOR UPDATE`;
  const [request, trip] = await Promise.all([
    tx.pluginRequest.findUnique({ where: { id: requestId } }),
    tx.pluginTrip.findUnique({ where: { id: tripId } }),
  ]);
  return { request, trip };
}

function dateAhead(raw: string, label: string): Date {
  const d = toDay(raw, label);
  if (d < earliestToday()) throw new Refused(`${label} is in the past.`);
  if (d > addDays(new Date(), MAX_DAYS_AHEAD)) throw new Refused(`${label} can be at most ${MAX_DAYS_AHEAD} days away.`);
  return d;
}

// ── trips and requests ───────────────────────────────────────────────────────

export type TripInput = {
  fromCity: string; fromCountry: string; toCity: string; toCountry: string; departOn: string; spareKg: number;
};

export async function addTrip(userId: string, a: TripInput) {
  const from = toPlace(a.fromCity, a.fromCountry);
  const to = toPlace(a.toCity, a.toCountry);
  if (from.metro === to.metro) throw new Refused("The trip must be between two different cities.");
  const data = {
    userId, fromCity: from.city, fromCountry: from.country, fromMetro: from.metro,
    toCity: to.city, toCountry: to.country, toMetro: to.metro,
    departOn: dateAhead(a.departOn, "The departure date"), spareKg: a.spareKg,
  };
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    // Assistants repeat a call when an answer is slow; that must not list the trip twice.
    const same = await tx.pluginTrip.findFirst({ where: { ...data, status: "open" } });
    if (same) return tripView(same);
    if ((await tx.pluginTrip.count({ where: { userId, status: "open", departOn: { gte: earliestToday() } } })) >= MAX_OPEN) {
      throw new Refused(`You can have ${MAX_OPEN} open trips. Cancel one first.`);
    }
    return tripView(await tx.pluginTrip.create({ data }));
  });
}

export type RequestInput = {
  item: string; itemUrl?: string; category: (typeof CATEGORIES)[number]; itemCostUsd: number; weightKg: number;
  buyCity?: string; buyCountry: string; toCity: string; toCountry: string; needBy: string;
};

export async function addRequest(userId: string, a: RequestInput) {
  const buy = a.buyCity ? toPlace(a.buyCity, a.buyCountry) : null;
  const to = toPlace(a.toCity, a.toCountry);
  if (buy?.metro === to.metro) throw new Refused("The item must be bought in a different city from where it is delivered.");
  const itemCostCents = cents(a.itemCostUsd, "The price");
  if (itemCostCents < 1 || computeFees(itemCostCents, 0).totalCents > DEAL_LIMIT_CENTS) {
    throw new Refused(`One deal can be at most ${formatUsd(DEAL_LIMIT_CENTS)} including all fees.`);
  }
  if (a.itemUrl && !/^https:\/\/[^\s]+$/i.test(a.itemUrl)) throw new Refused("The product link must start with https://.");
  const data = {
    userId, item: a.item, itemUrl: a.itemUrl ?? null, category: a.category, itemCostCents, weightKg: Math.ceil(a.weightKg),
    buyCity: buy?.city ?? null, buyCountry: toCountry(a.buyCountry), buyMetro: buy?.metro ?? null,
    toCity: to.city, toCountry: to.country, toMetro: to.metro, needBy: dateAhead(a.needBy, "The needed-by date"),
  };
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const same = await tx.pluginRequest.findFirst({ where: { ...data, status: "open" } });
    if (same) return requestView(same);
    if ((await tx.pluginRequest.count({ where: { userId, status: "open", needBy: { gte: earliestToday() } } })) >= MAX_OPEN) {
      throw new Refused(`You can have ${MAX_OPEN} open requests. Cancel one first.`);
    }
    return requestView(await tx.pluginRequest.create({ data }));
  });
}

// ── matching ─────────────────────────────────────────────────────────────────

/** Why this trip can't carry this request, or null if it can. */
function mismatch(r: PluginRequest, t: PluginTrip): string | null {
  if (r.userId === t.userId) return "You can't deal with yourself.";
  if (r.status !== "open") return "That request is no longer open.";
  if (t.status !== "open") return "That trip is no longer open.";
  if (t.departOn < earliestToday()) return "That trip has already left.";
  if (t.toMetro !== r.toMetro) return "That trip goes to a different city.";
  if (t.fromCountry !== r.buyCountry) return "That trip doesn't start in the country where the item is sold.";
  if (t.departOn > r.needBy) return "That trip leaves after the item is needed.";
  if (t.spareKg < r.weightKg) return "That trip doesn't have enough space.";
  return null;
}

export async function findMatches(userId: string, a: { requestId?: string; tripId?: string }) {
  if (!a.requestId === !a.tripId) throw new Refused("Give either a request or a trip.");
  if (a.requestId) {
    const r = await prisma.pluginRequest.findFirst({ where: { id: a.requestId, userId } });
    if (!r) throw notFound("request");
    if (r.status !== "open") throw new Refused("That request is no longer open.");
    const trips = await prisma.pluginTrip.findMany({
      where: {
        status: "open", userId: { not: userId }, toMetro: r.toMetro, fromCountry: r.buyCountry,
        departOn: { gte: earliestToday(), lte: r.needBy }, spareKg: { gte: r.weightKg },
      },
      orderBy: [{ departOn: "asc" }, { id: "asc" }], take: 100,
    });
    const names = await namesOf(trips.map((t) => t.userId));
    // Leaving from the very city where the item is sold comes first.
    const near = (t: PluginTrip) => (r.buyMetro && t.fromMetro === r.buyMetro ? 0 : 1);
    return {
      request: requestView(r),
      travelers: trips.sort((x, y) => near(x) - near(y)).slice(0, 10).map((t) => ({ traveler: names.get(t.userId), ...tripView(t) })),
    };
  }
  const t = await prisma.pluginTrip.findFirst({ where: { id: a.tripId, userId } });
  if (!t) throw notFound("trip");
  if (t.status !== "open" || t.departOn < earliestToday()) throw new Refused("That trip is no longer open.");
  const requests = await prisma.pluginRequest.findMany({
    where: {
      status: "open", userId: { not: userId }, toMetro: t.toMetro, buyCountry: t.fromCountry,
      needBy: { gte: t.departOn }, weightKg: { lte: t.spareKg },
    },
    orderBy: [{ needBy: "asc" }, { id: "asc" }], take: 100,
  });
  const names = await namesOf(requests.map((r) => r.userId));
  const near = (r: PluginRequest) => (r.buyMetro === t.fromMetro ? 0 : r.buyMetro ? 2 : 1);
  return {
    trip: tripView(t),
    requests: requests.sort((x, y) => near(x) - near(y)).slice(0, 10).map((r) => ({ shopper: names.get(r.userId), ...requestView(r) })),
  };
}

// ── offers ───────────────────────────────────────────────────────────────────

/** Either side can make the first offer. A new offer for the same pair replaces the last one. */
export async function makeOffer(
  userId: string,
  a: { requestId: string; tripId: string; travelerFeeUsd: number; deliverBy: string },
) {
  const travelerFeeCents = cents(a.travelerFeeUsd, "The traveler's fee");
  const deliverBy = dateAhead(a.deliverBy, "The delivery date");
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const { request, trip } = await lockPair(tx, a.requestId, a.tripId);
    if (!request || !trip) throw new Refused("That request or trip doesn't exist.");
    if (request.userId !== userId && trip.userId !== userId) {
      throw new Refused("Make an offer with your own request or your own trip.");
    }
    const why = mismatch(request, trip);
    if (why) throw new Refused(why);
    await assertRoom(tx, request, trip);
    if (deliverBy < trip.departOn) throw new Refused("Delivery can't be before the trip departs.");
    if (deliverBy > request.needBy) throw new Refused(`Delivery must be by ${fromDay(request.needBy)}, when the item is needed.`);
    const fees = computeFees(request.itemCostCents, travelerFeeCents);
    if (fees.totalCents > DEAL_LIMIT_CENTS) {
      throw new Refused(`That comes to ${formatUsd(fees.totalCents)}. One deal can be at most ${formatUsd(DEAL_LIMIT_CENTS)} including all fees.`);
    }
    const pair = { requestId: request.id, tripId: trip.id, status: "pending" };
    const last = await tx.pluginOffer.findFirst({ where: { ...pair, expiresAt: { gt: new Date() } } });
    if (last?.proposedBy === userId && last.travelerFeeCents === travelerFeeCents && +last.deliverBy === +deliverBy) {
      return offerView(last, userId, request, trip, await namesOf([request.userId, trip.userId], tx));
    }
    const today = await tx.pluginOffer.count({ where: { proposedBy: userId, createdAt: { gt: addDays(new Date(), -1) } } });
    if (today >= 50) throw new Refused("You've made too many offers today. Try again tomorrow.");
    await tx.pluginOffer.updateMany({ where: pair, data: { status: "replaced" } });
    const offer = await tx.pluginOffer.create({
      data: {
        ...pair, shopperId: request.userId, travelerId: trip.userId, proposedBy: userId,
        itemCostCents: fees.itemCostCents, travelerFeeCents: fees.travelerFeeCents,
        mnbrFeeCents: fees.commissionCents, totalCents: fees.totalCents,
        deliverBy, expiresAt: new Date(Date.now() + OFFER_TTL_MS),
      },
    });
    return offerView(offer, userId, request, trip, await namesOf([request.userId, trip.userId], tx));
  });
}

/** Space left after what the traveler already agreed to carry on this trip. */
async function assertRoom(tx: Tx, request: PluginRequest, trip: PluginTrip) {
  const agreed = await tx.pluginOffer.findMany({ where: { tripId: trip.id, status: "agreed" }, select: { requestId: true } });
  const used = await tx.pluginRequest.aggregate({ _sum: { weightKg: true }, where: { id: { in: agreed.map((o) => o.requestId) } } });
  if ((used._sum.weightKg ?? 0) + request.weightKg > trip.spareKg) throw new Refused("That trip doesn't have enough space left.");
}

/** Accepting needs the total the person was shown, so a mixed-up offer can't be accepted. */
export async function answerOffer(userId: string, a: { offerId: string; answer: "accept" | "decline"; totalUsd?: number }) {
  const found = await prisma.pluginOffer.findFirst({
    where: { id: a.offerId, OR: [{ shopperId: userId }, { travelerId: userId }] },
  });
  if (!found) throw notFound("offer");
  return prisma.$transaction(async (tx) => {
    const { request, trip } = await lockPair(tx, found.requestId, found.tripId);
    const offer = await tx.pluginOffer.findUniqueOrThrow({ where: { id: found.id } });
    if (!request || !trip) throw notFound("offer");
    const view = async (o: PluginOffer) => offerView(o, userId, request, trip, await namesOf([o.shopperId, o.travelerId], tx));
    if (offer.proposedBy === userId) throw new Refused("This is your own offer. The other person has to answer it.");
    const wanted = a.answer === "accept" ? "agreed" : "declined";
    if (offer.status === wanted) return view(offer); // the same answer sent twice
    if (offer.status !== "pending") throw new Refused(`That offer was already ${offer.status}.`);
    if (a.answer === "decline") {
      return view(await tx.pluginOffer.update({ where: { id: offer.id }, data: { status: "declined" } }));
    }
    if (offer.expiresAt <= new Date()) throw new Refused("That offer has expired. Make a new one.");
    if (offer.deliverBy < earliestToday()) throw new Refused("That offer's delivery date has passed. Make a new one.");
    if (a.totalUsd === undefined || cents(a.totalUsd, "The total") !== offer.totalCents) {
      throw new Refused(`This offer's total is ${formatUsd(offer.totalCents)}. Show it to the person, then accept with that total.`);
    }
    const why = mismatch(request, trip);
    if (why) throw new Refused(why);
    await assertRoom(tx, request, trip);
    await tx.pluginRequest.update({ where: { id: request.id }, data: { status: "agreed" } });
    await tx.pluginOffer.updateMany({
      where: { requestId: request.id, status: "pending", id: { not: offer.id } }, data: { status: "replaced" },
    });
    return view(await tx.pluginOffer.update({ where: { id: offer.id }, data: { status: "agreed", agreedAt: new Date() } }));
  });
}

/** Take back an offer, or call off a deal. No money is locked yet, so either person may. */
export async function cancel(userId: string, a: { what: "trip" | "request" | "offer"; id: string }) {
  if (a.what === "offer") {
    const found = await prisma.pluginOffer.findFirst({ where: { id: a.id, OR: [{ shopperId: userId }, { travelerId: userId }] } });
    if (!found) throw notFound("offer");
    return prisma.$transaction(async (tx) => {
      await lockPair(tx, found.requestId, found.tripId);
      const offer = await tx.pluginOffer.findUniqueOrThrow({ where: { id: found.id } });
      if (offer.status === "withdrawn" || offer.status === "canceled") return { canceled: "offer", id: offer.id };
      if (offer.status === "pending") {
        if (offer.proposedBy !== userId) throw new Refused("You can decline this offer, but only the person who made it can take it back.");
        await tx.pluginOffer.update({ where: { id: offer.id }, data: { status: "withdrawn" } });
      } else if (offer.status === "agreed") {
        // The money's state decides. Once it is locked, only the lockbox's own steps can end the deal.
        if (!(await dropUnpaid(tx, offer.id))) {
          throw new Refused("The money for this deal is already locked or on its way. Use the deal page: the traveler can cancel there, which refunds the shopper.");
        }
        await tx.pluginOffer.update({ where: { id: offer.id }, data: { status: "canceled" } });
        await tx.pluginRequest.updateMany({ where: { id: offer.requestId, status: "agreed" }, data: { status: "open" } });
      } else {
        throw new Refused(`That offer was already ${offer.status}.`);
      }
      return { canceled: "offer", id: offer.id };
    });
  }
  return prisma.$transaction(async (tx) => {
    const isTrip = a.what === "trip";
    // The row lock makes this wait for, or block, anyone accepting an offer on it.
    const own = isTrip
      ? await tx.$queryRaw<unknown[]>`SELECT 1 FROM plugin_trips WHERE id = ${a.id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`
      : await tx.$queryRaw<unknown[]>`SELECT 1 FROM plugin_requests WHERE id = ${a.id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
    if (!own.length) throw notFound(a.what);
    const mine = isTrip ? { tripId: a.id } : { requestId: a.id };
    if (await tx.pluginOffer.count({ where: { ...mine, status: "agreed" } })) {
      throw new Refused(`This ${a.what} has an agreed deal. Cancel that deal first.`);
    }
    await tx.pluginOffer.updateMany({ where: { ...mine, status: "pending" }, data: { status: "withdrawn" } });
    if (isTrip) await tx.pluginTrip.update({ where: { id: a.id }, data: { status: "closed" } });
    else await tx.pluginRequest.update({ where: { id: a.id }, data: { status: "closed" } });
    return { canceled: a.what, id: a.id };
  });
}

// ── what the person sees ─────────────────────────────────────────────────────

export async function overview(userId: string) {
  const today = earliestToday();
  const [me, trips, requests, offers] = await Promise.all([
    prisma.pluginUser.findUniqueOrThrow({ where: { id: userId } }),
    prisma.pluginTrip.findMany({ where: { userId, status: "open", departOn: { gte: today } }, orderBy: { departOn: "asc" } }),
    prisma.pluginRequest.findMany({ where: { userId, status: "open", needBy: { gte: today } }, orderBy: { needBy: "asc" } }),
    prisma.pluginOffer.findMany({
      where: { AND: [{ OR: [{ shopperId: userId }, { travelerId: userId }] }, { OR: [
        { status: { in: ["agreed", "completed", "refunded"] } }, { status: "pending", expiresAt: { gt: new Date() } },
        { status: { in: ["declined", "canceled"] }, createdAt: { gt: addDays(new Date(), -7) } },
      ] }] },
      orderBy: { createdAt: "desc" }, take: 60,
    }),
  ]);
  const [reqs, trs, names, payments] = await Promise.all([
    prisma.pluginRequest.findMany({ where: { id: { in: offers.map((o) => o.requestId) } } }),
    prisma.pluginTrip.findMany({ where: { id: { in: offers.map((o) => o.tripId) } } }),
    namesOf(offers.flatMap((o) => [o.shopperId, o.travelerId])),
    paymentsFor(offers.map((o) => o.id)),
  ]);
  const view = (o: PluginOffer) =>
    offerView(o, userId, reqs.find((r) => r.id === o.requestId)!, trs.find((t) => t.id === o.tripId)!, names, payments.get(o.id));
  const pending = offers.filter((o) => o.status === "pending");
  return {
    name: me.name,
    needsYourAnswer: pending.filter((o) => o.proposedBy !== userId).map(view),
    waitingForThem: pending.filter((o) => o.proposedBy === userId).map(view),
    agreedDeals: offers.filter((o) => o.status === "agreed").map(view),
    finishedDeals: offers.filter((o) => o.status === "completed" || o.status === "refunded").map(view),
    recentlyEnded: offers.filter((o) => o.status === "declined" || o.status === "canceled").map(view),
    openTrips: trips.map(tripView),
    openRequests: requests.map(requestView),
  };
}

async function namesOf(ids: string[], db: Tx = prisma) {
  const users = await db.pluginUser.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

const tripView = (t: PluginTrip) => ({
  tripId: t.id, from: `${t.fromCity}, ${t.fromCountry}`, to: `${t.toCity}, ${t.toCountry}`, departs: fromDay(t.departOn), spareKg: t.spareKg,
});

const requestView = (r: PluginRequest) => ({
  requestId: r.id, item: r.item, link: r.itemUrl, category: r.category, price: formatUsd(r.itemCostCents), weightKg: r.weightKg,
  buyIn: r.buyCity ? `${r.buyCity}, ${r.buyCountry}` : r.buyCountry, deliverTo: `${r.toCity}, ${r.toCountry}`, neededBy: fromDay(r.needBy),
});

function offerView(o: PluginOffer, me: string, r: PluginRequest, t: PluginTrip, names: Map<string, string>, paid?: Payment) {
  const shopping = o.shopperId === me;
  return {
    offerId: o.id, status: o.status, yourRole: shopping ? "shopper" : "traveler",
    [shopping ? "traveler" : "shopper"]: names.get(shopping ? o.travelerId : o.shopperId),
    madeBy: o.proposedBy === me ? "you" : "them",
    item: r.item, link: r.itemUrl, deliverTo: `${r.toCity}, ${r.toCountry}`, tripDeparts: fromDay(t.departOn), deliverBy: fromDay(o.deliverBy),
    shopperPays: {
      itemPrice: formatUsd(o.itemCostCents), travelerFee: formatUsd(o.travelerFeeCents), mnbrFee: formatUsd(o.mnbrFeeCents), total: formatUsd(o.totalCents),
    },
    travelerReceives: formatUsd(o.itemCostCents + o.travelerFeeCents),
    ...(o.status === "pending" ? { answerBefore: o.expiresAt.toISOString() } : {}),
    ...(["agreed", "completed", "refunded"].includes(o.status) ? payment(o, paid) : {}),
  };
}

function payment(o: PluginOffer, paid?: Payment) {
  if (!dealUrl) return { payment: "No money has moved. Paying through MNBR isn't available yet: don't buy the item or send money." };
  return { ...describePayment(paid), dealPage: dealUrl(o.id) };
}

/** The only way payments reach the marketplace: the agreed terms, held still, and word of the end. */
export const agreements: Agreements = {
  async hold(userId, id, work) {
    const found = await prisma.pluginOffer.findFirst({ where: { id, OR: [{ shopperId: userId }, { travelerId: userId }] } });
    if (!found) throw new Refused("That deal doesn't exist or isn't yours.");
    return prisma.$transaction(async (tx) => {
      // The same lock cancel() takes, so a deal can't be called off in the middle of a payment.
      await tx.$queryRaw`SELECT 1 FROM plugin_requests WHERE id = ${found.requestId}::uuid FOR UPDATE`;
      const [o, r, t, names] = await Promise.all([
        tx.pluginOffer.findUniqueOrThrow({ where: { id } }),
        tx.pluginRequest.findUniqueOrThrow({ where: { id: found.requestId } }),
        tx.pluginTrip.findUniqueOrThrow({ where: { id: found.tripId } }),
        namesOf([found.shopperId, found.travelerId], tx),
      ]);
      if (!["agreed", "completed", "refunded"].includes(o.status)) throw new Refused("This deal isn't agreed, so there is nothing to pay.");
      const person = (who: string) => ({ id: who, name: names.get(who)! });
      return work(tx, {
        id, buyer: person(o.shopperId), traveler: person(o.travelerId), open: o.status === "agreed",
        item: r.item, link: r.itemUrl, from: `${t.fromCity}, ${t.fromCountry}`, to: `${t.toCity}, ${t.toCountry}`, departs: t.departOn,
        deliverTo: `${r.toCity}, ${r.toCountry}`, deliverBy: o.deliverBy,
        itemCostCents: o.itemCostCents, travelerFeeCents: o.travelerFeeCents, mnbrFeeCents: o.mnbrFeeCents, totalCents: o.totalCents,
      });
    });
  },
  async finished(tx, id, outcome) {
    await tx.pluginOffer.updateMany({ where: { id, status: "agreed" }, data: { status: outcome === "paid" ? "completed" : "refunded" } });
  },
};
