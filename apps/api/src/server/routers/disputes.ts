/**
 * Disputes (admin resolution slice) — [MERGE — touchpoint C]
 * resolve-as-refund now settles via the escrow refund attestation;
 * resolve-as-release only unblocks the scheduled escrow release.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  DISPUTE_WINDOW_MS,
  isRefundedOnChain,
  refundEscrowForBid,
  scheduleEscrowRelease,
} from "@manebra/settlement/server";
import { assertTransition } from "@manebra/shared";
import { rethrowEscrowError } from "../escrow-errors.js";
import { adminProcedure, router } from "../trpc.js";

const resolution = z.object({ bidId: z.string().uuid(), disputeId: z.string().uuid(), notes: z.string().max(2000) });

export const disputesRouter = router({
  /** ADMIN resolves a dispute as refund: full total back to shopper on-chain. */
  resolveRefund: adminProcedure
    .input(resolution)
    .mutation(async ({ ctx, input }) => {
      const dispute = await ctx.prisma.dispute.findUnique({ where: { id: input.disputeId } });
      if (!dispute || dispute.bidId !== input.bidId || dispute.status !== "open") {
        throw new TRPCError({ code: "CONFLICT", message: "Dispute is not open." });
      }
      // asserts <status> → refunded as "admin", moves USDC, writes ledger + bid mirror
      await refundEscrowForBid(input.bidId, dispute.id).catch(rethrowEscrowError);
      await ctx.prisma.dispute.update({
        where: { id: dispute.id },
        data: {
          status: "resolved_refund",
          resolutionNotes: input.notes,
          resolvedBy: ctx.user.id,
          resolvedAt: new Date(),
        },
      });
      return { resolved: "refund" as const };
    }),

  /**
   * ADMIN resolves a dispute for the traveler. Moves no money itself: the scheduled
   * release pays once the bid is delivered, the 48h window is over and no other
   * dispute is unresolved. A bid still on its way simply carries on.
   */
  resolveRelease: adminProcedure.input(resolution).mutation(async ({ ctx, input }) => {
    const bid = await ctx.prisma.$transaction(
      async (tx) => {
        // Same lock as release and refund, so none of them acts on a half-made decision.
        await tx.$queryRaw`SELECT 1 FROM bids WHERE id = ${input.bidId}::uuid FOR UPDATE`;
        const dispute = await tx.dispute.findUnique({ where: { id: input.disputeId }, include: { bid: true } });
        if (!dispute || dispute.bidId !== input.bidId || dispute.status !== "open") {
          throw new TRPCError({ code: "CONFLICT", message: "Dispute is not open." });
        }
        const { bid } = dispute;
        if (bid.status === "refunded" || bid.escrowState === "refunded") {
          throw new TRPCError({ code: "CONFLICT", message: "The shopper already has the money back." });
        }
        if (bid.escrowState === "funded" && (await isRefundedOnChain(bid.id))) {
          throw new TRPCError({ code: "CONFLICT", message: "The money is already on its way back to the shopper." });
        }
        if (bid.status === "disputed") {
          // `delivered` is what lets the payout through, so never grant it to a bid that was not.
          if (!bid.deliveredAt) {
            throw new TRPCError({ code: "CONFLICT", message: "Bid was never delivered; it cannot be released." });
          }
          assertTransition(bid.status, "delivered", "admin");
          await tx.bid.update({ where: { id: bid.id }, data: { status: "delivered" } }); // deliveredAt stays
        }
        await tx.dispute.update({
          where: { id: dispute.id },
          data: {
            status: "resolved_release",
            resolutionNotes: input.notes,
            resolvedBy: ctx.user.id,
            resolvedAt: new Date(),
          },
        });
        return bid;
      },
      { timeout: 90_000 }, // a refund in progress holds the lock until it is confirmed on-chain
    );

    // Pay now rather than at the original run's next 12h check. Extra runs are harmless:
    // release rechecks everything and pays once. If sending fails, that check still pays.
    if (bid.deliveredAt && bid.escrowState === "funded") {
      const notBefore = Math.max(Date.now(), bid.deliveredAt.getTime() + DISPUTE_WINDOW_MS);
      await scheduleEscrowRelease(bid.id, notBefore).catch((e: unknown) =>
        console.error(`could not schedule early release for bid ${bid.id}`, e),
      );
    }
    return { resolved: "release" as const };
  }),
});
