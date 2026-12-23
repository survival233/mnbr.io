/**
 * Runs the scheduled jobs in apps/api/src/inngest/functions.ts: paying travelers after the
 * 48h dispute window, reconciliation, deadline alerts and matching. Inngest keeps the
 * schedule and calls this service. It holds the key that releases escrow, so it is kept
 * apart from the chat agents and serves nothing else. See README.md.
 */
import { createServer, type RequestListener, type ServerResponse } from "node:http";

try {
  process.loadEnvFile(new URL("../../api/.env", import.meta.url).pathname);
} catch {
  /* hosted: settings come from the environment */
}
const env = process.env;
const PORT = Number(env.PORT) || 10000;
const INNGEST_PATH = "/api/inngest";

/** Signatures are what stop a stranger from calling a job, and a job can release escrow. */
function checkInngestAuth() {
  const dev = env.INNGEST_DEV && !["0", "false"].includes(env.INNGEST_DEV);
  if (dev && (env.RENDER || env.NODE_ENV === "production")) {
    throw new Error("INNGEST_DEV turns off request signatures; remove it from this service");
  }
  if (!dev && !env.INNGEST_SIGNING_KEY) throw new Error("INNGEST_SIGNING_KEY is required (or INNGEST_DEV=1 locally)");
  if (!dev && !env.INNGEST_EVENT_KEY) throw new Error("INNGEST_EVENT_KEY is required (or INNGEST_DEV=1 locally)");
  return dev ? "127.0.0.1" : "0.0.0.0"; // unsigned mode stays on this machine
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

let inngest: RequestListener | undefined;
const server = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  // 503 until the jobs are loaded, so a deploy with bad settings never goes live.
  if (path === "/health") return json(res, inngest ? 200 : 503, { service: "manebra-jobs", status: inngest ? "ok" : "starting" });
  if (path !== INNGEST_PATH) return json(res, 404, { error: "not found" });
  if (!inngest) return json(res, 503, { error: "starting" });
  return inngest(req, res);
});

try {
  const host = checkInngestAuth();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, host, resolve);
  });
  // Settlement settings are validated while these load.
  const [{ serve }, { inngest: client }, { functions }] = await Promise.all([
    import("inngest/node"),
    import("../../api/src/inngest/client.js"),
    import("../../api/src/inngest/functions.js"),
  ]);
  inngest = serve({ client, functions, servePath: INNGEST_PATH });
  console.log(`[jobs] ${functions.length} jobs ready on ${host}:${PORT}${INNGEST_PATH}`);
} catch (e: any) {
  console.error(`[jobs] cannot start: ${e?.message ?? e}`);
  process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  // Finish requests in progress: one may be waiting for a payment to confirm.
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
