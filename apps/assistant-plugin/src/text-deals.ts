/** Deals agreed with MNBR's text agents, paid on the same deal page as everyone else's. */
import { prisma } from "@manebra/db";
import { Refused } from "./common";
import type { Agreements } from "./payments/deals";

export const LOST = "Open this deal with the newest link in your texts from MNBR. To get a new one, text DEAL.";

export const isTextDeal = async (id: string) => (await prisma.textDeal.count({ where: { id } })) === 1;

const textAgreements: Agreements = {
  async hold(userId, id, work) {
    return prisma.$transaction(async (tx) => {
      // The same lock the agents take to call a deal off, so it can't happen in the middle of a payment.
      await tx.$queryRaw`SELECT 1 FROM text_deals WHERE id = ${id}::uuid FOR UPDATE`;
      const d = await tx.textDeal.findUnique({ where: { id } });
      if (!d || (d.buyerId !== userId && d.travelerId !== userId)) throw new Refused(LOST);
      if (d.status === "canceled") throw new Refused("This deal was called off. No money moved.");
      return work(tx, {
        id, buyer: { id: d.buyerId, name: "your shopper" }, traveler: { id: d.travelerId, name: d.travelerName }, open: d.status === "agreed",
        item: d.item, link: d.itemUrl, from: d.fromCity, to: d.toCity, departs: d.departs, deliverTo: d.toCity, deliverBy: d.deliverBy,
        itemCostCents: d.itemCostCents, travelerFeeCents: d.travelerFeeCents, mnbrFeeCents: d.mnbrFeeCents, totalCents: d.totalCents,
      });
    });
  },
  async finished(tx, id, outcome) {
    const deal = await tx.textDeal.update({ where: { id }, data: { status: outcome === "paid" ? "completed" : "refunded" } });
    await tx.marketplaceOffer.updateMany({
      where: { id: deal.marketplaceOfferId, status: { in: ["accepted", "funded"] } }, data: { status: outcome === "paid" ? "released" : "cancelled" },
    });
  },
};

/** Each deal belongs to one of the two; payments don't need to know which. */
export function withTextDeals(own: Agreements): Agreements {
  const of = async (id: string) => ((await isTextDeal(id)) ? textAgreements : own);
  return {
    hold: async (userId, id, work) => (await of(id)).hold(userId, id, work),
    finished: async (tx, id, outcome) => (await of(id)).finished(tx, id, outcome),
  };
}
