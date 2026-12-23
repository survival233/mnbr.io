/**
 * Decide reported problems.
 *   npm run disputes                   list them
 *   npm run disputes -- refund <id>    give the shopper their money back, now
 *   npm run disputes -- pay <id>       let the traveler be paid once the 48 hours are up
 * Reads apps/api/.env if present; real environment variables win.
 */
import { randomUUID } from "node:crypto";

try {
  process.loadEnvFile(new URL("../apps/api/.env", import.meta.url).pathname);
} catch {}

const [action, id] = process.argv.slice(2);
const { prisma } = await import("@manebra/db");
const { openDisputes } = await import("../apps/api/src/alerts/dispute-alerts.js");
const open = await openDisputes();

if (!action) {
  console.log(open.length ? open.map((d) => `${d.id}\n${d.summary}`).join("\n\n") : "No problems reported.");
  process.exit(0);
}
const dispute = open.find((d) => d.id === id);
if ((action !== "refund" && action !== "pay") || !dispute) {
  console.error(dispute ? "Use: refund <id> or pay <id>" : "No open problem with that id. Run it without arguments to list them.");
  process.exit(1);
}

// Whoever runs this already holds the database and the escrow key. Decisions are recorded
// against this user, who is an admin only inside this process.
const operator = await prisma.user.upsert({
  where: { email: "operator@manebra.invalid" },
  create: { id: randomUUID(), email: "operator@manebra.invalid", fullName: "Operator", userRole: "both", isVerified: true },
  update: {},
});
process.env.ADMIN_USER_IDS = operator.id;
const { appRouter } = await import("../apps/api/src/server/routers/_app.js");
const admin = appRouter.createCaller({ prisma, userId: operator.id }).disputes;
const input = { bidId: dispute.bidId, disputeId: dispute.id, notes: "Decided with npm run disputes" };
if (action === "refund") {
  await admin.resolveRefund(input);
  console.log("Refunded to the shopper.");
} else {
  await admin.resolveRelease(input);
  console.log("Decided for the traveler. They are paid once the order is delivered and the 48 hours are up.");
}
process.exit(0);
