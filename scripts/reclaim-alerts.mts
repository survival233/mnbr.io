/**
 * Email admins about escrows nearing their refund deadline. Safe to run as often as you like.
 *   npm run alerts:reclaim             check and send (needs the settlement env)
 *   npm run alerts:reclaim -- --test   only send a test email
 * Reads apps/api/.env if present; real environment variables win.
 */
try {
  process.loadEnvFile(new URL("../apps/api/.env", import.meta.url).pathname);
} catch {}

if (process.argv.includes("--test")) {
  const { sendAlertEmail } = await import("../apps/api/src/alerts/email.js");
  await sendAlertEmail({ subject: "[MNBR] Test alert", text: "Escrow deadline alerts can reach this address.\n" });
  console.log("test email accepted");
} else {
  const { sendReclaimAlerts } = await import("../apps/api/src/alerts/reclaim-alerts.js");
  console.log(`${(await sendReclaimAlerts()).alerted} new alert(s) sent`);
}
process.exit(0);
