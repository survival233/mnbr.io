/** Inngest functions. apps/jobs serves them. */
import { prisma } from "@manebra/db";
import { inngest } from "./client.js";
import { findOverdueReleases, reconcileEscrows, onReleaseScheduled, scheduleEscrowRelease } from "@manebra/settlement/server";
import { proposeMatchesForItem } from "@manebra/agents/matching";
import { sendDisputeAlerts } from "../alerts/dispute-alerts.js";
import { sendReclaimAlerts } from "../alerts/reclaim-alerts.js";

/**
 * 1. Escrow release after the 48h dispute window (final settlement). While a dispute
 * is unresolved, keep checking: this run is the only thing that will pay the traveler
 * if the dispute is later resolved in their favour.
 */
export const escrowRelease = inngest.createFunction(
  { id: "escrow-release", triggers: [{ event: "settlement/escrow.release.scheduled" }] },
  async ({ event, step }) => {
    await step.sleepUntil("dispute-window", new Date(event.data.notBefore as number));
    const release = () => onReleaseScheduled(event.data.bidId as string);
    let outcome = await step.run("release", release);
    for (let n = 1; outcome === "held"; n++) {
      await step.sleep(`dispute-open-${n}`, "12h"); // two steps per check: ~250 days within Inngest's 1000-step limit
      outcome = await step.run(`release-${n}`, release);
    }
    return { outcome };
  },
);

/**
 * Catch up on payouts whose scheduled run was lost. Each gets a run of its own, so one that
 * fails does not hold up the rest; repeats are harmless because release pays once.
 */
export const overdueReleases = inngest.createFunction(
  { id: "overdue-releases", triggers: [{ cron: "45 * * * *" }] },
  async ({ step }) => {
    const bidIds = await step.run("find", () => findOverdueReleases());
    await step.run("schedule", async () => {
      for (const bidId of bidIds) await scheduleEscrowRelease(bidId, Date.now());
    });
    return { bidIds };
  },
);

/** 2. Reconciliation: heal escrow-mirror drift from chain truth; page anomalies. */
export const settlementReconcile = inngest.createFunction(
  { id: "settlement-reconcile", triggers: [{ cron: "*/5 * * * *" }] },
  async ({ step }) => {
    const report = await step.run("reconcile", () => reconcileEscrows());
    if (report.anomalies.length > 0) {
      await step.run("page", () =>
        inngest.send({ name: "settlement/reconcile.anomalies", data: { count: report.anomalies.length, anomalies: report.anomalies } }),
      );
    }
    return report;
  },
);

/** Email admins before an escrow's refund deadline lets the shopper take the money back. */
export const reclaimAlerts = inngest.createFunction(
  { id: "reclaim-alerts", concurrency: 1, triggers: [{ cron: "15 * * * *" }] },
  async ({ step }) => step.run("alert", () => sendReclaimAlerts()),
);

/** Email admins about newly reported problems. */
export const disputeAlerts = inngest.createFunction(
  { id: "dispute-alerts", concurrency: 1, triggers: [{ cron: "*/10 * * * *" }] },
  async ({ step }) => step.run("alert", () => sendDisputeAlerts()),
);

/** 3. Matching agent sweep over open, approved items (advisory proposals). */
export const matchingSweep = inngest.createFunction(
  { id: "matching-sweep", triggers: [{ cron: "0 * * * *" }] },
  async ({ step }) => {
    const items = await prisma.itemRequest.findMany({
      where: { status: "open", reviewStatus: { in: ["approved", "auto_approved"] } },
      select: { id: true },
    });
    let proposed = 0;
    for (const it of items) {
      proposed += await step.run(`match-${it.id}`, () => proposeMatchesForItem(it.id));
    }
    return { items: items.length, proposed };
  },
);

/**
 * Push hook for job alerts. The in-app Notification row is written at proposal
 * time (so local/MCP demos work without Inngest); this step is where APNs/FCM
 * delivery plugs in later.
 */
export const onMatchProposed = inngest.createFunction(
  { id: "on-match-proposed", triggers: [{ event: "agents/match.proposed" }] },
  async ({ event, logger }) => {
    logger.info("match proposed — deliver push when wired", event.data);
  },
);

/** After calendar trips sync, reverse-match open shopper requests (event-driven). */
export const onTripsSynced = inngest.createFunction(
  { id: "on-trips-synced", triggers: [{ event: "trips/calendar.synced" }] },
  async ({ event, step }) => {
    const tripIds = (event.data as { tripIds: string[] }).tripIds ?? [];
    let proposed = 0;
    for (const tripId of tripIds) {
      proposed += await step.run(`match-trip-${tripId}`, () =>
        import("@manebra/agents/matching").then((m) => m.proposeMatchesForTrip(tripId)),
      );
    }
    return { trips: tripIds.length, proposed };
  },
);

export const onNegotiationAgreed = inngest.createFunction(
  { id: "on-negotiation-agreed", triggers: [{ event: "agents/negotiation.agreed" }] },
  async ({ event, logger }) => logger.info("negotiation agreed", event.data),
);

export const functions = [
  escrowRelease,
  overdueReleases,
  settlementReconcile,
  reclaimAlerts,
  disputeAlerts,
  matchingSweep,
  onMatchProposed,
  onTripsSynced,
  onNegotiationAgreed,
];
