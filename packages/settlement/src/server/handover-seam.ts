/**
 * THE SEAM — corrected to the real mnbr/manebra shapes.
 *
 * Your handover router (apps/api/src/server/routers/handover.ts) ALREADY:
 *   - verifies the 6-digit code (HMAC, constant-time, attempt lockout)
 *   - runs the `arrived → delivered` transition via assertTransition
 *   - then calls releaseTravelerPayout (Stripe)
 *
 * This module replaces ONLY that last call. Escrow settlement is final (no
 * chargeback), so instead of paying out immediately we schedule the release
 * for after the 48h dispute window (PRD §: disputes open within 48h of
 * delivery), and the Inngest handler releases only if no dispute is unresolved.
 *
 * In the handover router, change:
 *     await releaseTravelerPayout(bid);            // Stripe path
 * to:
 *     await scheduleEscrowRelease(bid.id);         // escrow path
 *
 * Ledger: every on-chain movement is recorded in payout_ledger (records,
 * never balances — same posture as the Stripe path).
 */
import { prisma, type Prisma } from "@manebra/db";
import { assertTransition, type BidStatus } from "@manebra/shared";
import { bidIdToEscrowId } from "../core/escrow-id";
import { signRelease, signRefund, attestorClient } from "./attestor";
import { OnChainEscrowState } from "../core/escrow-state";
import { escrowContract, transitionEscrow } from "./escrow-tx";
import { settlementRows } from "./settlement-ledger";

/** Wire to the real Inngest client in apps/api (same pattern as existing jobs). */
import { inngest } from "./events";

export const DISPUTE_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * Called from the handover router immediately after the `arrived → delivered`
 * transition commits (code already verified by the router — do NOT re-verify here).
 * Moves no money; opens the dispute window.
 */
export async function scheduleEscrowRelease(bidId: string): Promise<void> {
  await inngest.send({
    name: "settlement/escrow.release.scheduled",
    data: { bidId, notBefore: Date.now() + DISPUTE_WINDOW_MS },
  });
}

/**
 * - `released`: the traveler is paid (by this call or an earlier attempt it finished recording).
 * - `held`: a dispute is unresolved. Nothing moved; ask again once it is resolved.
 * - `not_releasable`: already settled, never funded, or not delivered. Asking again will not help.
 */
export type ReleaseOutcome = "released" | "held" | "not_releasable";

/** Longer than transitionEscrow waits for a confirmation, so the lock outlives the payment. */
const RELEASE_TX = { maxWait: 10_000, timeout: 90_000 };

/**
 * A dispute can be opened before delivery without moving Bid.status, so the rows
 * must be checked too. Only an outcome that lets the payout stand stops blocking it;
 * anything else, including statuses added later, holds the money.
 */
async function hasBlockingDispute(db: Prisma.TransactionClient, bidId: string): Promise<boolean> {
  const dispute = await db.dispute.findFirst({
    where: { bidId, status: { notIn: ["resolved_release", "closed"] } },
    select: { id: true },
  });
  return dispute !== null;
}

/**
 * Inngest handler, fires after the dispute window. Releases only if the bid is
 * still `delivered` with no unresolved dispute. Throws unless the release is
 * confirmed on-chain, so Inngest retries; retries never pay twice.
 *
 * The bid row stays locked from the dispute check until the payment is recorded.
 * Inserting a dispute needs a share lock on that row (its foreign key), so a dispute
 * either commits first and is seen here, or waits until the release is over. The one
 * gap: if confirmation times out the lock is dropped while the payment may still land;
 * reconciliation then records it.
 */
export async function onReleaseScheduled(bidId: string): Promise<ReleaseOutcome> {
  return prisma.$transaction(async (tx): Promise<ReleaseOutcome> => {
    await tx.$queryRaw`SELECT 1 FROM bids WHERE id = ${bidId}::uuid FOR UPDATE`;
    const bid = await tx.bid.findUniqueOrThrow({ where: { id: bidId } });
    if (bid.escrowState !== "funded") return "not_releasable"; // already settled or never escrow-funded
    if (bid.status === "disputed") return "held"; // the admin may still move it back to delivered
    if (bid.status !== "delivered") return "not_releasable";
    if (await hasBlockingDispute(tx, bidId)) return "held";

    const escrowId = bidIdToEscrowId(bidId);
    const { txHash, resumed } = await transitionEscrow(escrowId, OnChainEscrowState.Released, async () => {
      const { deadline, signature } = await signRelease(escrowId);
      return attestorClient.writeContract({
        ...escrowContract,
        functionName: "release",
        args: [escrowId, deadline, signature],
      });
    });

    await tx.bid.update({
      where: { id: bidId },
      data: { escrowState: "released", escrowSettleTxHash: txHash },
    });
    await tx.payoutLedger.createMany({
      data: settlementRows(bid, "released", txHash, resumed ? { resumedEscrow: true } : {}),
    });
    return "released";
  }, RELEASE_TX);
}

/**
 * Dispute resolution → refund (admin console). The bid is `disputed`, or `delivered`
 * with an unresolved dispute; the admin resolution maps it to `refunded`. Full total
 * returns to the shopper; Manebra forgoes commission (contract enforces this).
 * Returns only once the refund is confirmed on-chain and recorded; safe to repeat.
 */
export async function refundEscrowForBid(bidId: string): Promise<void> {
  const bid = await prisma.bid.findUniqueOrThrow({ where: { id: bidId } });
  if (bid.status === "refunded" && bid.escrowState === "refunded") return; // already done
  // Delivered with an unresolved dispute counts as disputed: release is holding the money
  // for that dispute, so the admin must be able to refund it.
  const disputed = bid.status === "delivered" && (await hasBlockingDispute(prisma, bidId));
  assertTransition(disputed ? "disputed" : (bid.status as BidStatus), "refunded", "admin"); // throws → surface as 409
  // "refunded" here means reconciliation healed the mirror but Bid.status is still ours to move.
  if (bid.escrowState !== "funded" && bid.escrowState !== "refunded") {
    throw new Error(`escrow for bid ${bidId} is ${bid.escrowState}, not funded`);
  }

  const escrowId = bidIdToEscrowId(bidId);
  const { txHash, resumed } = await transitionEscrow(escrowId, OnChainEscrowState.Refunded, async () => {
    const { deadline, signature } = await signRefund(escrowId);
    return attestorClient.writeContract({
      ...escrowContract,
      functionName: "refund",
      args: [escrowId, deadline, signature],
    });
  });

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.bid.updateMany({
      where: { id: bidId, status: bid.status },
      data: {
        status: "refunded",
        refundedAt: new Date(),
        escrowState: "refunded",
        ...(txHash ? { escrowSettleTxHash: txHash } : {}), // keep the hash reconciliation found
      },
    });
    if (count !== 1) return; // a concurrent call recorded it
    // Reconciliation may already have written the ledger row.
    if (await tx.payoutLedger.findFirst({ where: { bidId, type: "escrow_refund" } })) return;
    await tx.payoutLedger.createMany({
      data: settlementRows(bid, "refunded", txHash, resumed ? { resumedEscrow: true } : {}),
    });
  });
}
