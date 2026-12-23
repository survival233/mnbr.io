/** Emails admins once about each reported problem, since the money stays locked until they decide. */
import { createHash } from "node:crypto";
import { DISPUTE_NOTES, kvLoad, kvPutMany, prisma } from "@manebra/db";
import { sendAlertEmail } from "./email.js";

const SENT = "dispute-alerts";
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export async function openDisputes() {
  const rows = await prisma.dispute.findMany({
    where: { status: { in: ["open", "under_review"] } },
    include: { bid: { include: { itemRequest: true, traveler: true } } },
    orderBy: { openedAt: "asc" },
  });
  if (!rows.length) return [];
  const notes = new Map((await kvLoad(DISPUTE_NOTES)).map((r) => [r.key, r.value as { note?: string }]));
  return rows.map((d) => ({
    id: d.id,
    bidId: d.bidId,
    summary: [
      `${d.bid.itemRequest.itemName} (${usd(d.bid.totalCents)})`,
      `Reported by the ${d.openedBy === d.bid.travelerId ? "traveler" : "shopper"}: ${notes.get(d.id)?.note ?? d.reason.replaceAll("_", " ")}`,
      `Order: ${d.bid.deliveredAt ? "delivered" : d.bid.status.replaceAll("_", " ")}. Traveler: ${d.bid.traveler.fullName}`,
    ].join("\n"),
  }));
}

export async function sendDisputeAlerts(): Promise<{ alerted: number }> {
  const open = await openDisputes();
  if (!open.length) return { alerted: 0 };
  const sent = new Set((await kvLoad(SENT)).map((r) => r.key));
  const fresh = open.filter((d) => !sent.has(d.id));
  if (!fresh.length) return { alerted: 0 };
  await sendAlertEmail({
    subject: `[MNBR] ${fresh.length} problem${fresh.length === 1 ? "" : "s"} reported`,
    text:
      `The money stays locked until you decide.\n\n` +
      fresh.map((d) => `${d.summary}\n  Refund the shopper:  npm run disputes -- refund ${d.id}\n  Pay the traveler:    npm run disputes -- pay ${d.id}`).join("\n\n") +
      "\n",
    idempotencyKey: createHash("sha256").update(fresh.map((d) => d.id).join("\n")).digest("hex"),
  });
  // Only after it was accepted: a failed send must be tried again.
  await kvPutMany(SENT, fresh.map((d) => ({ key: d.id, value: { sentAt: new Date().toISOString() } })));
  return { alerted: fresh.length };
}
