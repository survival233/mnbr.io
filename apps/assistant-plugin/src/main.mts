/** Start the plug-in: `npm run assistant-plugin`. See ../README.md. */
import { createApp } from "./app";
import { isLoopback } from "./auth";
import { connectChain, type Chain } from "./chain";
import { printCode, resendCode } from "./email";
import { getAddress, type Hex } from "viem";

const { DATABASE_URL, RESEND_API_KEY, PLUGIN_EMAIL_FROM } = process.env;
const port = Number(process.env.PORT ?? 8790);
const publicUrl = new URL(process.env.PLUGIN_PUBLIC_URL ?? `http://localhost:${port}`);
const local = isLoopback(publicUrl.hostname);

const stop = (why: string): never => {
  console.error(`[mnbr-plugin] ${why}`);
  process.exit(1);
};
if (!DATABASE_URL) stop("DATABASE_URL is not set");
if (!local && publicUrl.protocol !== "https:") stop("PLUGIN_PUBLIC_URL must use https");
const canEmail = Boolean(RESEND_API_KEY && PLUGIN_EMAIL_FROM);
// Printed codes would let anyone who can read the logs sign in as anyone.
if (!local && !canEmail) stop("set RESEND_API_KEY and PLUGIN_EMAIL_FROM before putting this online");

const { PLUGIN_RPC_URL: rpcUrl, PLUGIN_LOCKBOX: lockbox, PLUGIN_TREASURY: treasury, PLUGIN_ARBITRATOR: arbitrator, PLUGIN_RELAYER_KEY: relayerKey } = process.env;
const payment = [rpcUrl, lockbox, treasury, arbitrator, relayerKey];
if (payment.some(Boolean) && !payment.every(Boolean)) stop("set all of PLUGIN_RPC_URL, PLUGIN_LOCKBOX, PLUGIN_TREASURY, PLUGIN_ARBITRATOR and PLUGIN_RELAYER_KEY, or none");
const chain: Chain | undefined = payment.every(Boolean)
  ? await connectChain({ rpcUrl: rpcUrl!, lockbox: getAddress(lockbox!), treasury: getAddress(treasury!), arbitrator: getAddress(arbitrator!), relayerKey: relayerKey as Hex })
      // The message could repeat a setting, and one of them is a key.
      .catch((e) => stop(`payments could not start: ${String(e?.message ?? e).split("\n")[0]!.replaceAll(relayerKey!, "(key)")}`))
  : undefined;

const app = createApp({
  publicUrl,
  chain,
  sendCode: canEmail ? resendCode(RESEND_API_KEY!, PLUGIN_EMAIL_FROM!) : printCode,
  proxies: Number(process.env.PLUGIN_PROXIES ?? 0),
});
// While local, only this computer can reach it.
app.listen(port, local ? "127.0.0.1" : "0.0.0.0", (error?: Error) => {
  if (error) stop(error.message);
  console.log(`[mnbr-plugin] payments: ${chain ? chain.networkName : "off"}`);
  console.log(`[mnbr-plugin] ready: ${new URL("/mcp", publicUrl).href}`);
});

if (chain) {
  const tick = async () => {
    await app.settleDue().catch((e) => console.error("[mnbr-plugin] finishing deals failed:", e instanceof Error ? e.message : e));
    setTimeout(tick, 60_000);
  };
  void tick();
}
