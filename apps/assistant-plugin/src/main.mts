/** Start the plug-in: `npm run assistant-plugin`. See ../README.md. */
import { createApp } from "./app";
import { isLoopback } from "./auth";
import { printCode, resendCode } from "./email";
import { createChain, WrongSettings, type Chain } from "./payments/chain";
import { NETWORKS } from "./payments/networks";
import { getAddress, type Hex } from "viem";

const { DATABASE_URL, RESEND_API_KEY, PLUGIN_EMAIL_FROM } = process.env;
const port = Number(process.env.PORT ?? 8790);
const publicUrl = new URL(process.env.PLUGIN_PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? `http://localhost:${port}`);
const local = isLoopback(publicUrl.hostname);

const stop = (why: string): never => {
  console.error(`[mnbr-plugin] ${why}`);
  process.exit(1);
};
if (!DATABASE_URL) stop("DATABASE_URL is not set");
if (!local && publicUrl.protocol !== "https:") stop("PLUGIN_PUBLIC_URL must use https");
const canEmail = Boolean(RESEND_API_KEY && PLUGIN_EMAIL_FROM);
if (!canEmail && (RESEND_API_KEY || PLUGIN_EMAIL_FROM)) stop("RESEND_API_KEY and PLUGIN_EMAIL_FROM must be set together");

/** Payments: people and keys shared by every network, then a connection and a lockbox for each. */
const env = (name: string) => process.env[name]?.trim() || undefined;
const chains: Chain[] = [];
const people = ["PLUGIN_TREASURY", "PLUGIN_ARBITRATOR", "PLUGIN_RELAYER_KEY"];
for (const { key, fullName } of NETWORKS) {
  const names = [`PLUGIN_${key.toUpperCase()}_RPC_URL`, `PLUGIN_${key.toUpperCase()}_LOCKBOX`];
  if (!names.some(env)) continue;
  const missing = [...names, ...people].filter((n) => !env(n));
  if (missing.length) stop(`to take payments on ${fullName}, also set ${missing.join(" and ")}`);
  const [rpcUrl, lockbox, treasury, arbitrator, relayerKey] = [...names, ...people].map((n) => env(n)!) as [string, string, string, string, string];
  // An error could repeat a setting, and one of them is a key.
  const safe = (e: unknown) => String(e instanceof Error ? e.message : e).split("\n")[0]!.replaceAll(relayerKey, "(key)");
  try {
    const chain = createChain({ network: key, rpcUrl, lockbox: getAddress(lockbox), treasury: getAddress(treasury), arbitrator: getAddress(arbitrator), relayerKey: relayerKey as Hex });
    await chain.ready().catch((e) => {
      if (e instanceof WrongSettings) throw e;
      // Only this network is affected, and it is tried again whenever someone needs it.
      console.error(`[mnbr-plugin] ${fullName} can't be reached yet: ${safe(e)}`);
    });
    chains.push(chain);
  } catch (e) {
    stop(`payments could not start on ${fullName}: ${safe(e)}`);
  }
}

const app = createApp({
  publicUrl,
  chains,
  // Codes are never printed online: anyone who can read the logs could sign in as anyone.
  sendCode: canEmail ? resendCode(RESEND_API_KEY!, PLUGIN_EMAIL_FROM!) : local ? printCode : null,
  proxies: Number(process.env.PLUGIN_PROXIES ?? 0),
});
// While local, only this computer can reach it.
app.listen(port, local ? "127.0.0.1" : "0.0.0.0", (error?: Error) => {
  if (error) stop(error.message);
  console.log(`[mnbr-plugin] payments: ${chains.map((c) => c.network.fullName).join(", ") || "off"}`);
  console.log(`[mnbr-plugin] ready: ${canEmail || local ? new URL("/mcp", publicUrl).href : `${publicUrl.origin}, for deals agreed by text only (no email service)`}`);
});

if (chains.length) {
  const tick = async () => {
    await app.settleDue().catch((e) => console.error("[mnbr-plugin] finishing deals failed:", e instanceof Error ? e.message : e));
    setTimeout(tick, 60_000);
  };
  void tick();
}
