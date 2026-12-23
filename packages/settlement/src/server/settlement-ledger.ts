/** Ledger rows for a settled escrow. One definition, shared by the normal path and reconciliation. */
import type { Hex } from "viem";

interface SettledBid {
  id: string;
  itemCostCentsSnapshot: number;
  travelerFeeCents: number;
  commissionCents: number;
  totalCents: number;
  currency: string;
}

export function settlementRows(
  bid: SettledBid,
  to: "released" | "refunded",
  onchainTxHash: Hex | null,
  metadata: Record<string, string | boolean> = {},
) {
  const row = (amountCents: number, extra: Record<string, string | boolean> = {}) => {
    const meta = { ...metadata, ...extra };
    return {
      bidId: bid.id,
      type: to === "released" ? ("escrow_release" as const) : ("escrow_refund" as const),
      amountCents,
      currency: bid.currency,
      onchainTxHash,
      status: "succeeded" as const,
      ...(Object.keys(meta).length ? { metadata: meta } : {}),
    };
  };
  // Refund: the full total returns to the shopper and commission is forgone.
  if (to === "refunded") return [row(bid.totalCents)];
  // Release: subtotal → traveler, commission → treasury, in the same transaction.
  return [
    row(bid.itemCostCentsSnapshot + bid.travelerFeeCents),
    row(bid.commissionCents, { leg: "commission" }),
  ];
}
