/** What the marketplace may ask about a payment. It never reads or writes the payment itself. */
import { prisma } from "@manebra/db";
import { networkFor } from "./networks";

export { dropUnpaid, UNPAID } from "@manebra/db";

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
