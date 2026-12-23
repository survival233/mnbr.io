/**
 * Bids router — PRD §6, §7, §10, §12, MERGED with escrow settlement.
 *
 * Server-side money rule unchanged: clients send ONLY travelerFeeCents;
 * commission and total are computed here via @manebra/shared.
 *
 * [MERGE — touchpoint A] `accept` no longer creates a Stripe PaymentIntent.
 * It provisions agent wallets, computes the escrow terms from the SAME
 * computeFees output stored on the bid, and calls escrow.open() on-chain.
 * Funding happens in settlement.fundBid (gasless EIP-3009).
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { idempotent, IdempotencyConflict, IdempotencyInProgress, withOutbox } from "@manebra/db";
import {
  computeFees,
  assertTransition,
  IllegalTransitionError,
  NEW_USER_ITEM_CAP_CENTS,
  NEW_USER_MAX_CONCURRENT,
  NEW_USER_DELIVERY_THRESHOLD,
  HIGH_VALUE_ITEM_CENTS,
  HIGH_VALUE_MIN_TRUST,
  type BidStatus,
} from "@manebra/shared";
import { bidIdToEscrowId, centsToUsdc } from "@manebra/settlement";
import { EscrowNotResumableError, openOrResumeEscrow } from "@manebra/settlement/server";
import { router, verifiedProcedure } from "../trpc.js";
import { getWalletProvider } from "../wallets.js";

const ACTIVE_BID_STATUSES: BidStatus[] = ["funded", "purchased", "in_transit", "arrived"];
const ESCROW_RECLAIM_WINDOW_S = 14 * 24 * 3600; // shopper can reclaim if flow stalls
const PENDING_BID_TTL_S = 72 * 3600;

export const bidsRouter = router({
  /** Traveler places a bid on an open item request. (Original gates, unchanged.) */
  create: verifiedProcedure
    .input(
      z.object({
        itemRequestId: z.string().uuid(),
        tripId: z.string().uuid(),
        travelerFeeCents: z.number().int().min(1).max(1_000_00),
        promisedDeliveryDate: z.coerce.date(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.prisma.itemRequest.findUnique({ where: { id: input.itemRequestId } });
      if (!item || item.status !== "open" || item.reviewStatus === "rejected") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Item is not open for bidding." });
      }
      if (item.shopperId === ctx.user.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You cannot bid on your own item." });
      }
      const trip = await ctx.prisma.travelerTrip.findUnique({ where: { id: input.tripId } });
      if (!trip || trip.travelerId !== ctx.user.id || trip.status !== "upcoming") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Bid must attach to your own upcoming trip." });
      }
      if (trip.direction !== item.direction) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Trip direction does not match the item." });
      }

      // New-user + high-value gates (PRD §12.2)
      const isNew = ctx.user.totalDeliveries < NEW_USER_DELIVERY_THRESHOLD;
      if (isNew && item.itemCostCents > NEW_USER_ITEM_CAP_CENTS) {
        throw new TRPCError({ code: "FORBIDDEN", message: "New travelers cannot take items above the cap." });
      }
      if (isNew) {
        const active = await ctx.prisma.bid.count({
          where: { travelerId: ctx.user.id, status: { in: ACTIVE_BID_STATUSES } },
        });
        if (active >= NEW_USER_MAX_CONCURRENT) {
          throw new TRPCError({ code: "FORBIDDEN", message: "New travelers are limited to two concurrent deliveries." });
        }
      }
      if (item.itemCostCents > HIGH_VALUE_ITEM_CENTS && ctx.user.trustScore < HIGH_VALUE_MIN_TRUST) {
        throw new TRPCError({ code: "FORBIDDEN", message: "High-value items require a higher trust score." });
      }

      const fees = computeFees(item.itemCostCents, input.travelerFeeCents);
      return ctx.prisma.bid.create({
        data: {
          itemRequestId: item.id,
          travelerId: ctx.user.id,
          tripId: trip.id,
          itemCostCentsSnapshot: fees.itemCostCents,
          travelerFeeCents: fees.travelerFeeCents,
          commissionCents: fees.commissionCents,
          totalCents: fees.totalCents,
          currency: fees.currency,
          promisedDeliveryDate: input.promisedDeliveryDate,
          expiresAt: new Date(Date.now() + PENDING_BID_TTL_S * 1000), // pending only
        },
      });
    }),

  /**
   * SHOPPER accepts a bid.
   * [MERGE] was: create Stripe PaymentIntent (client secret never persisted).
   * now: provision agent wallets → open the on-chain escrow with the bid's
   * server-computed amounts → mirror `escrowState: opened`.
   */
  accept: verifiedProcedure
    .input(
      z.object({
        bidId: z.string().uuid(),
        // Opt-in exactly-once: a client (or agent) that retries with the same
        // key gets the stored result instead of opening a second escrow.
        idempotencyKey: z.string().min(1).max(255).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      idempotent({
        actor: ctx.user.id,
        key: input.idempotencyKey,
        payload: { action: "bids.accept", bidId: input.bidId },
        compute: async () => {
          const bid = await ctx.prisma.bid.findUnique({
            where: { id: input.bidId },
            include: { itemRequest: true },
          });
          if (!bid || bid.itemRequest.shopperId !== ctx.user.id) throw new TRPCError({ code: "NOT_FOUND" });

          try {
            assertTransition(bid.status as BidStatus, "accepted", "shopper");
          } catch (e) {
            if (e instanceof IllegalTransitionError) throw new TRPCError({ code: "CONFLICT", message: e.message });
            throw e;
          }

          // Agent wallets for both principals (deterministic per user+role; keys
          // never leave the provider). Persist addresses on first use.
          const provider = getWalletProvider();
          const shopperW = await provider.getOrCreateWallet(ctx.user.id, "shopper_agent");
          const travelerW = await provider.getOrCreateWallet(bid.travelerId, "traveler_agent");
          await ctx.prisma.user.update({ where: { id: ctx.user.id }, data: { walletAddress: shopperW.address } }).catch(() => {});
          await ctx.prisma.user.update({ where: { id: bid.travelerId }, data: { walletAddress: travelerW.address } }).catch(() => {});

          // Open escrow with SERVER-COMPUTED terms frozen on the bid (computeFees output).
          const escrowId = bidIdToEscrowId(bid.id);
          // Resumes an escrow left behind by an earlier attempt that failed to save.
          const { txHash, resumed } = await openOrResumeEscrow(
            {
              escrowId,
              payer: shopperW.address,
              payee: travelerW.address,
              payeeAmount: centsToUsdc(bid.itemCostCentsSnapshot + bid.travelerFeeCents), // subtotal → traveler
              feeAmount: centsToUsdc(bid.commissionCents), // commission → treasury
            },
            {
              windowSeconds: ESCROW_RECLAIM_WINDOW_S,
              // Any retry within the bid's own lifetime still leaves this much.
              minRemainingSeconds: ESCROW_RECLAIM_WINDOW_S - PENDING_BID_TTL_S,
            },
          ).catch((e: unknown) => {
            if (e instanceof EscrowNotResumableError) {
              throw new TRPCError({ code: "CONFLICT", message: e.message, cause: e });
            }
            throw e;
          });

          // Mirror the on-chain open and record the ledger entry, emitting ONE
          // domain event in the SAME transaction (outbox → exactly-once).
          await withOutbox(async ({ emit, tx }) => {
            const db = tx ?? ctx.prisma;
            // Compare-and-set: concurrent accepts can share one escrow, but only
            // one may record it.
            const { count } = await db.bid.updateMany({
              where: { id: bid.id, status: bid.status },
              data: { status: "accepted", escrowId, escrowState: "opened" },
            });
            if (count !== 1) throw new TRPCError({ code: "CONFLICT", message: "Bid was already accepted." });
            await db.payoutLedger.create({
              data: {
                bidId: bid.id,
                type: "escrow_open",
                amountCents: bid.totalCents,
                currency: bid.currency,
                onchainTxHash: txHash,
                status: "succeeded",
                ...(resumed ? { metadata: { resumedEscrow: true } } : {}),
              },
            });
            emit("bid.accepted", {
              bidId: bid.id,
              escrowId,
              shopperId: ctx.user.id,
              travelerId: bid.travelerId,
              totalCents: bid.totalCents,
              currency: bid.currency,
              onchainTxHash: txHash,
            });
          });

          return { status: "accepted" as const, escrowId };
        },
      }).catch((e: unknown) => {
        if (e instanceof IdempotencyConflict || e instanceof IdempotencyInProgress) {
          throw new TRPCError({ code: "CONFLICT", message: e.message, cause: e });
        }
        throw e;
      }),
    ),
});
