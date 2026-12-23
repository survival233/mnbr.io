/**
 * Chat orders after payment. The bid row is the record: both agents read the stage from
 * here, so an order survives restarts of either one. Moves no money and needs no keys.
 */
import {
  assertTransition,
  DISPUTE_WINDOW_MS,
  HANDOVER_MAX_ATTEMPTS,
  verifyHandoverCode,
  type BidStatus,
} from "@manebra/shared";
import type { DisputeReason, Prisma } from "@prisma/client";
import { kvLoad, kvPut } from "./agent-kv";
import { prisma } from "./client";

export type Party = "shopper" | "traveler";
export type OrderStage = "funded" | "purchased" | "arrived" | "delivered" | "reported" | "refunded" | "released";

export interface ChatOrder {
  offerId: string;
  bidId: string;
  item: string;
  city: string;
  shopperKey: string;
  shopperChatId: string | null;
  travelerId: string;
  travelerName: string;
  totalCents: number;
  /** What the traveler is paid: the item, tax and duty they covered, plus their fee. */
  payoutCents: number;
  stage: OrderStage;
  /** Changes each party should hear about: decided disputes, then the current stage. */
  events: Array<{ key: string; kind: OrderStage | "decided" }>;
}

/** An offer that has a real bid. Demo and card offers carry their own id there. */
export const isChatOrder = (offer: { id: string; bidId: string }) => Boolean(offer.bidId) && offer.bidId !== offer.id;

const OPEN_DISPUTE = ["open", "under_review"];

function stageOf(bid: { status: string; escrowState: string }, reported: boolean): OrderStage {
  if (bid.status === "refunded" || bid.escrowState === "refunded") return "refunded";
  if (bid.escrowState === "released") return "released";
  if (reported || bid.status === "disputed") return "reported";
  if (bid.status === "in_transit") return "purchased";
  return bid.status as OrderStage;
}

/** Paid orders that are not finished, oldest first. */
export async function listChatOrders(who: { shopperKey?: string; travelerId?: string } = {}): Promise<ChatOrder[]> {
  const offers = (await prisma.marketplaceOffer.findMany({ where: { ...who, status: "funded" }, orderBy: { createdAt: "asc" } })).filter(isChatOrder);
  if (!offers.length) return [];
  const bids = await prisma.bid.findMany({
    where: { id: { in: offers.map((o) => o.bidId) } },
    include: { disputes: { orderBy: { openedAt: "asc" } } },
  });
  return offers.flatMap((o) => {
    const bid = bids.find((b) => b.id === o.bidId);
    if (!bid) return [];
    const open = bid.disputes.filter((d) => OPEN_DISPUTE.includes(d.status));
    const stage = stageOf(bid, open.length > 0);
    return {
      offerId: o.id, bidId: bid.id, item: o.item, city: o.destinationCity ?? "your city",
      shopperKey: o.shopperKey ?? "", shopperChatId: o.shopperChatId, travelerId: o.travelerId, travelerName: o.travelerName,
      totalCents: bid.totalCents, payoutCents: bid.itemCostCentsSnapshot + bid.travelerFeeCents, stage,
      events: [
        ...bid.disputes.filter((d) => d.status === "resolved_release").map((d) => ({ key: `${bid.id}:decided:${d.id}`, kind: "decided" as const })),
        { key: `${bid.id}:${stage}${stage === "reported" ? `:${open.at(-1)?.id ?? ""}` : ""}`, kind: stage },
      ],
    };
  });
}

const NOTICES = "chat-order-notices";
const noticeKey = (party: Party, key: string) => `${party}:${key}`;

/**
 * Tell one party what changed on their orders, once each. An event counts as told only
 * after `tell` succeeds, so a failed send is tried again. `tell` returns false if there is
 * no way to reach them yet. Finished orders close once both parties know.
 */
export function notifyChatOrders(party: Party, tell: Tell): Promise<void> {
  const run = (queue[party] ?? Promise.resolve()).then(() => notify(party, tell));
  queue[party] = run.catch(() => {});
  return run;
}

type Tell = (o: ChatOrder, kind: ChatOrder["events"][number]["kind"]) => Promise<boolean>;
/** One pass at a time per party, or two could both send the same notice. */
const queue: Partial<Record<Party, Promise<void>>> = {};

async function notify(party: Party, tell: Tell): Promise<void> {
  const list = await listChatOrders();
  if (!list.length) return;
  const told = new Set((await kvLoad(NOTICES)).map((r) => r.key));
  for (const o of list) {
    try {
      for (const e of o.events) {
        const key = noticeKey(party, e.key);
        if (told.has(key)) continue;
        if (!(await tell(o, e.kind))) break;
        await kvPut(NOTICES, key, { at: new Date().toISOString() });
        told.add(key);
      }
      if (o.stage !== "released" && o.stage !== "refunded") continue;
      if ((["shopper", "traveler"] as const).every((p) => told.has(noticeKey(p, o.events.at(-1)!.key)))) {
        await prisma.marketplaceOffer.updateMany({
          where: { id: o.offerId, status: "funded" },
          data: { status: o.stage === "released" ? "released" : "cancelled" },
        });
      }
    } catch (e: any) {
      console.warn(`[orders] could not tell the ${party} about ${o.bidId}: ${e?.message ?? e}`);
    }
  }
}

/** The traveler has the item. False if the order is past that, or not paid. */
export async function markPurchased(bidId: string): Promise<boolean> {
  assertTransition("funded", "purchased", "traveler");
  const { count } = await prisma.bid.updateMany({
    where: { id: bidId, status: "funded" },
    data: { status: "purchased", purchasedAt: new Date() },
  });
  return count === 1;
}

/** The traveler is in the delivery city. Chat has no separate "departed" step. */
export async function markArrived(bidId: string): Promise<boolean> {
  assertTransition("purchased", "in_transit", "traveler");
  assertTransition("in_transit", "arrived", "traveler");
  const now = new Date();
  const { count } = await prisma.bid.updateMany({
    where: { id: bidId, status: { in: ["purchased", "in_transit"] } },
    data: { status: "arrived", inTransitAt: now, arrivedAt: now },
  });
  return count === 1;
}

/** Longer than a release or refund can hold the bid row while it waits for the chain. */
const LOCK_TX = { maxWait: 10_000, timeout: 90_000 };
const lockBid = (tx: Prisma.TransactionClient, id: string) => tx.$queryRaw`SELECT 1 FROM bids WHERE id = ${id}::uuid FOR UPDATE`;

export type CodeOutcome = { result: "delivered"; bidId: string } | { result: "no_code" | "locked" } | { result: "wrong"; left: number };

/**
 * The traveler enters the shopper's code; the matching order becomes `delivered`. With
 * several orders waiting, a code that fits none of them counts against each.
 */
export async function confirmHandover(bidIds: string[], code: string, secret: string): Promise<CodeOutcome> {
  return prisma.$transaction(async (tx): Promise<CodeOutcome> => {
    for (const id of [...bidIds].sort()) await lockBid(tx, id); // same order everywhere, so no deadlock
    const active = await tx.handoverCode.findMany({
      where: { bidId: { in: bidIds }, active: true, expiresAt: { gt: new Date() }, bid: { status: "arrived" } },
    });
    if (!active.length) return { result: "no_code" };
    const usable = active.filter((c) => c.attempts < HANDOVER_MAX_ATTEMPTS);
    if (!usable.length) return { result: "locked" };
    const match = usable.find((c) => verifyHandoverCode(code, c.bidId, c.codeHash, secret));
    if (!match) {
      await tx.handoverCode.updateMany({ where: { id: { in: usable.map((c) => c.id) } }, data: { attempts: { increment: 1 } } });
      return { result: "wrong", left: HANDOVER_MAX_ATTEMPTS - 1 - Math.min(...usable.map((c) => c.attempts)) };
    }
    assertTransition("arrived", "delivered", "system");
    await tx.handoverCode.update({ where: { id: match.id }, data: { active: false, confirmedAt: new Date() } });
    await tx.bid.update({ where: { id: match.bidId }, data: { status: "delivered", deliveredAt: new Date() } });
    return { result: "delivered", bidId: match.bidId };
  }, LOCK_TX);
}

export const DISPUTE_NOTES = "dispute-notes";

/**
 * Report a problem, which holds the money until an admin decides. Allowed from payment
 * until 48h after delivery. Waits for a payout in progress, so it never slips in behind one.
 */
export async function openDispute(
  bidId: string,
  by: Party,
  reason: DisputeReason,
  note: string,
): Promise<"opened" | "already" | "too_late" | "settled"> {
  const { outcome, id } = await prisma.$transaction(async (tx) => {
    await lockBid(tx, bidId);
    const bid = await tx.bid.findUniqueOrThrow({ where: { id: bidId }, include: { itemRequest: true, disputes: true } });
    if (bid.escrowState !== "funded" || bid.status === "refunded") return { outcome: "settled" as const };
    if (bid.disputes.some((d) => OPEN_DISPUTE.includes(d.status))) return { outcome: "already" as const };
    if (bid.status === "delivered") {
      if (Date.now() > bid.deliveredAt!.getTime() + DISPUTE_WINDOW_MS) return { outcome: "too_late" as const };
      assertTransition(bid.status as BidStatus, "disputed", by);
      await tx.bid.update({ where: { id: bidId }, data: { status: "disputed" } });
    }
    const dispute = await tx.dispute.create({
      data: { bidId, reason, openedBy: by === "shopper" ? bid.itemRequest.shopperId : bid.travelerId },
    });
    return { outcome: "opened" as const, id: dispute.id };
  }, LOCK_TX);
  if (id) await kvPut(DISPUTE_NOTES, id, { by, note });
  return outcome;
}
