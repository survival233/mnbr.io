/**
 * Emails admins about escrows nearing their refund deadline. Each bid is reported once per
 * stage and reason, so an hourly run stays quiet unless something changed.
 */
import { createHash } from "node:crypto";
import { kvLoad, kvPutMany } from "@manebra/db";
import { findReclaimRisks, type ReclaimReason, type ReclaimRisk } from "@manebra/settlement/server";
import { sendAlertEmail } from "./email.js";

const SENT = "reclaim-alerts";
const keyOf = (r: ReclaimRisk) => `${r.bidId}:${r.stage}:${r.reason}`;

const ACTION: Record<ReclaimReason, string> = {
  disputed: "A dispute is unresolved. Decide it before the deadline, or the shopper can take the money back.",
  undelivered: "Not delivered yet. If it arrives late, the traveler may not be paid.",
  in_window: "Delivered, but the 48h dispute window ends too close to the deadline or after it. Release it as soon as the window ends.",
  payout_overdue: "Delivered and undisputed, but the traveler has not been paid. Check that the release job is running.",
  reclaimed: "The money went back to the shopper on-chain, but the bid is not marked refunded. Check whether the traveler was owed it.",
};

/** The text depends only on the risks, so a retry sends the identical message. */
export function reclaimEmail(risks: ReclaimRisk[]) {
  const lines = risks.map((r) =>
    [
      `Bid ${r.bidId} ($${(r.totalCents / 100).toFixed(2)})`,
      r.deadline
        ? `${r.stage === "passed" ? "DEADLINE PASSED" : "Deadline"}: ${r.deadline.toISOString().slice(0, 16).replace("T", " ")} UTC`
        : "ALREADY RETURNED TO SHOPPER",
      ACTION[r.reason],
    ].join("\n"),
  );
  return {
    subject: `[MNBR] ${risks.length} escrow${risks.length === 1 ? "" : "s"} need${risks.length === 1 ? "s" : ""} attention`,
    text: `After the deadline anyone can return the escrow to the shopper.\n\n${lines.join("\n\n")}\n`,
    idempotencyKey: createHash("sha256").update(risks.map(keyOf).join("\n")).digest("hex"),
  };
}

export async function sendReclaimAlerts(now = Date.now()): Promise<{ alerted: number }> {
  const { risks, unreadable } = await findReclaimRisks(now);
  const sent = new Set((await kvLoad(SENT)).map((row) => row.key));
  const fresh = risks.filter((r) => !sent.has(keyOf(r)));
  if (fresh.length) {
    await sendAlertEmail(reclaimEmail(fresh));
    // Only after it was accepted: a failed send must be tried again.
    await kvPutMany(SENT, fresh.map((r) => ({ key: keyOf(r), value: { sentAt: new Date(now).toISOString() } })));
  }
  // Last, so that readable bids are still reported; throwing makes the run show up as failed.
  if (unreadable.length) throw new Error(`could not read the escrow of ${unreadable.length} bid(s): ${unreadable.join(", ")}`);
  return { alerted: fresh.length };
}
