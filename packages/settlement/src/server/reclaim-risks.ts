/**
 * Escrows close to their on-chain refund deadline. After it anyone may call reclaim(),
 * which returns everything to the shopper, so a traveler who is owed money loses it.
 * Read-only: people decide what to do.
 */
import { prisma } from "@manebra/db";
import type { Hex } from "viem";
import { OnChainEscrowState } from "../core/escrow-state";
import { settlementPublicClient } from "./attestor";
import { escrowContract } from "./escrow-tx";
import { DISPUTE_WINDOW_MS, UNRESOLVED_DISPUTE } from "./handover-seam";

const HOUR_MS = 60 * 60 * 1000;
/** A release due this soon before the deadline is not safely on time. */
const RELEASE_MARGIN_MS = HOUR_MS;

/** How urgent it is. `reclaimed`: the money went back without the bid being refunded by us. */
export type ReclaimStage = "72h" | "24h" | "passed" | "reclaimed";
export type ReclaimReason = "disputed" | "undelivered" | "in_window" | "payout_overdue" | "reclaimed";

export interface ReclaimRisk {
  bidId: string;
  totalCents: number;
  stage: ReclaimStage;
  reason: ReclaimReason;
  /** Null once reclaimed. */
  deadline: Date | null;
}

interface BidTiming {
  status: string;
  deliveredAt: Date | null;
  disputed: boolean;
}

/** Null when nothing needs attention: plenty of time, or the payout is due safely before the deadline. */
export function classifyReclaimRisk(
  bid: BidTiming,
  deadlineMs: number,
  now: number,
): Pick<ReclaimRisk, "stage" | "reason"> | null {
  const left = deadlineMs - now;
  if (left > 72 * HOUR_MS) return null;
  const stage = left <= 0 ? "passed" : left <= 24 * HOUR_MS ? "24h" : "72h";
  if (bid.disputed || bid.status === "disputed") return { stage, reason: "disputed" };
  if (bid.status !== "delivered" || !bid.deliveredAt) return { stage, reason: "undelivered" };
  const payoutLate = bid.deliveredAt.getTime() + DISPUTE_WINDOW_MS + RELEASE_MARGIN_MS;
  if (now > payoutLate) return { stage, reason: "payout_overdue" };
  return payoutLate < deadlineMs ? null : { stage, reason: "in_window" };
}

/** `unreadable` lists bids whose escrow could not be read, so a gap is never silent. */
export async function findReclaimRisks(now = Date.now()): Promise<{ risks: ReclaimRisk[]; unreadable: string[] }> {
  const bids = await prisma.bid.findMany({
    where: {
      escrowId: { not: null },
      // Reconciliation mirrors a reclaim into escrowState but never moves Bid.status.
      OR: [{ escrowState: "funded" }, { escrowState: "refunded", status: { not: "refunded" } }],
    },
    select: {
      id: true, status: true, deliveredAt: true, totalCents: true, escrowId: true, escrowState: true,
      disputes: { where: UNRESOLVED_DISPUTE, select: { id: true }, take: 1 },
    },
  });

  const risks: ReclaimRisk[] = [];
  const unreadable: string[] = [];
  const check = async (bid: (typeof bids)[number]) => {
    const base = { bidId: bid.id, totalCents: bid.totalCents };
    if (bid.escrowState === "refunded") {
      risks.push({ ...base, stage: "reclaimed", reason: "reclaimed", deadline: null });
      return;
    }
    try {
      const [, , , , refundDeadline, state] = await settlementPublicClient.readContract({
        ...escrowContract,
        functionName: "escrows",
        args: [bid.escrowId as Hex],
      });
      if (state !== OnChainEscrowState.Funded) return; // settled; reconciliation will catch the mirror up
      const deadlineMs = Number(refundDeadline) * 1000;
      const risk = classifyReclaimRisk({ ...bid, disputed: bid.disputes.length > 0 }, deadlineMs, now);
      if (risk) risks.push({ ...base, ...risk, deadline: new Date(deadlineMs) });
    } catch {
      unreadable.push(bid.id);
    }
  };
  const BATCH = 20;
  for (let i = 0; i < bids.length; i += BATCH) await Promise.all(bids.slice(i, i + BATCH).map(check));

  // Stable order, most urgent first.
  risks.sort((a, b) => (a.deadline?.getTime() ?? 0) - (b.deadline?.getTime() ?? 0) || a.bidId.localeCompare(b.bidId));
  return { risks, unreadable };
}
