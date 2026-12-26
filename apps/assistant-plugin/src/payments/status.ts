/** What the marketplace may ask about a payment. It never reads or writes the payment itself. */
import { prisma, type Prisma } from "@manebra/db";
import { networkFor } from "./networks";

/** Nobody has paid yet, so the deal can still change or be called off. */
export const UNPAID = ["wallets", "traveler", "buyer"];

export type Payment = { state: string; network: string | null };

/** In words an assistant can pass on. */
const WORDS: Record<string, string> = {
  wallets: "Not paid. Both people need to connect their own wallet on the deal page, and share at least one network.",
  traveler: "Not paid. The traveler needs to approve the deal on the deal page.",
  buyer: "Not paid. The shopper needs to pay on the deal page.",
  sending: "The shopper's payment is on its way. Don't buy the item yet.",
  securing: "The shopper's payment arrived, but could still be undone. Don't buy the item until MNBR says the money is locked.",
  funded: "The shopper's money is locked. The traveler can buy and bring the item.",
  claimed: "The traveler says it was delivered. The shopper should confirm or report a problem on the deal page.",
  confirmed: "The shopper confirmed delivery. The traveler is paid after the problem window.",
  disputed: "The shopper reported a problem. The arbitrator is deciding.",
  paying: "The traveler's payment was sent and is being made final.",
  refunding: "The shopper's refund was sent and is being made final.",
  paid: "Finished. The traveler was paid.",
  refunded: "Finished. The shopper was refunded.",
};

export const describePayment = (p?: Payment) => ({
  payment: WORDS[p?.state ?? "wallets"]!,
  ...(p?.network ? { network: `${networkFor(p.network).fullName} (test network)` } : {}),
});

export async function paymentsFor(offerIds: string[]): Promise<Map<string, Payment>> {
  const rows = await prisma.pluginDeal.findMany({ where: { offerId: { in: offerIds } }, select: { offerId: true, state: true, network: true } });
  return new Map(rows.map((r) => [r.offerId, r]));
}

/** Drop a payment nobody has started, so its deal can be called off. False: too late, money is involved. */
export async function dropUnpaid(tx: Prisma.TransactionClient, offerId: string): Promise<boolean> {
  await tx.pluginDeal.deleteMany({ where: { offerId, state: { in: UNPAID } } });
  return (await tx.pluginDeal.count({ where: { offerId } })) === 0;
}
