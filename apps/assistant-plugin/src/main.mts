/** Start the plug-in: `npm run assistant-plugin`. See ../README.md. */
import { createApp } from "./app";
import { isLoopback } from "./auth";
import { printCode, resendCode } from "./email";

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

const app = createApp({
  publicUrl,
  sendCode: canEmail ? resendCode(RESEND_API_KEY!, PLUGIN_EMAIL_FROM!) : printCode,
  proxies: Number(process.env.PLUGIN_PROXIES ?? 0),
});
// While local, only this computer can reach it.
app.listen(port, local ? "127.0.0.1" : "0.0.0.0", (error?: Error) => {
  if (error) stop(error.message);
  console.log(`[mnbr-plugin] ready: ${new URL("/mcp", publicUrl).href}`);
});
