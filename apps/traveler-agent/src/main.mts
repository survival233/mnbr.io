import { fileURLToPath } from "node:url";
import { RelayRoutingState } from "@manebra/shared";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

/** Own .env first; sibling envs for shared secrets (not shopper PORT/Relay). */
const SHARED_FROM_SIBLINGS = new Set([
  "LINQ_API_KEY",
  "LINQ_API_V3_API_KEY",
  "LINQ_FROM_PHONE",
  "LINQ_API_BASE",
  "SERPAPI_API_KEY",
  "DATABASE_URL",
  "DIRECT_URL",
  "FLIGHTS_ALLOW_DEMO",
  "FLIGHT_PAYMENT_METHOD_ID",
  "DUFFEL_ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "AGENTCARD_CLIENT_ID",
  "AGENTCARD_CLIENT_SECRET",
  "AGENTCARD_WEBHOOK_SECRET",
]);

const linqOff =
  process.env.LINQ_DISABLED === "1" || process.env.DEMO_RELAY_POLL === "1";
const skipFromFiles = new Set(["DEMO_TRANSPORT", "LINQ_TO_PHONE", "LINQ_FROM_PHONE", "LINQ_CHAT_ID"]);

function loadEnvFile(rel: string, allowKeys?: Set<string>) {
  try {
    const p = new URL(rel, import.meta.url);
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!m) continue;
      const key = m[1]!;
      if (process.env[key]) continue;
      if (linqOff && skipFromFiles.has(key)) continue;
      if (allowKeys && !allowKeys.has(key)) continue;
      process.env[key] = m[2]!.trim();
    }
  } catch {
    /* missing ok */
  }
}

/** Render port scan needs this bound before any other boot work. */
const PORT = Number(process.env.PORT) || 10000;
const HOST = "0.0.0.0";
const startedAt = Date.now();

function ok(res: ServerResponse, body: unknown = { ok: true }, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, code: number, msg: string) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: msg }));
}

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

let dispatch: RequestHandler = async (req, res) => {
  const url = req.url ?? "/";
  if (req.method === "GET" && (url === "/" || url === "/health")) {
    ok(res, {
      service: "manebra-traveler-agent",
      status: "starting",
      startedAt: new Date(startedAt).toISOString(),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    });
    return;
  }
  fail(res, 503, "starting");
};

const server = createServer((req, res) => {
  void dispatch(req, res).catch((e: any) => {
    console.error(`[traveler-agent] request error: ${e?.message ?? e}`);
    if (!res.headersSent) fail(res, 500, "internal error");
  });
});
server.on("error", (e: NodeJS.ErrnoException) => {
  console.error(`[traveler-agent] listen error: ${e.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`[traveler-agent] listening on ${HOST}:${port}`);
  setImmediate(() => {
    void boot().catch((e: any) => {
      console.error(`[traveler-agent] boot failed: ${e?.message ?? e}`);
    });
  });
});

async function boot() {
loadEnvFile("./../.env");
loadEnvFile("./../../shopper-agent/.env", SHARED_FROM_SIBLINGS);
loadEnvFile("./../../agent-cli/.env", SHARED_FROM_SIBLINGS);

const { extractChatId, extractInboundText, extractSender, verifyWebhookSignature, sendText: linqSendText } = await import(
  "./linq-client.mts"
);
const {
  debugProbeRelayAuth,
  ensureCloudWebhook,
  extractRelayInbound,
  pollEvents,
  relayConfigured,
  relayTokenKeyNames,
  relayWebhookSecrets,
  verifyRelayWebhookSignature,
  sendText: relaySendText,
} = await import("./relay-client.mts");
const { makeCognitiveLlm, llmUnderstandingEnabled, logLlmClient } = await import("@manebra/llm");
const { handleInbound, syncTravelerMarketplace, attachWebhookCardToWaitingTravelers, deliverCalendarOAuthToChat } = await import("./traveler-flow.mts");

logLlmClient("traveler-cognition", makeCognitiveLlm());

/** Last-resort reply so a thrown turn never leaves the user in silence. */
async function sendTurnFallback(args: { phone: string; chatId: string | null; channel?: "linq" | "relay" }): Promise<void> {
  const text = "Sorry — I hit a snag on my end. Could you send that again?";
  try {
    if (args.channel === "relay" && args.chatId) {
      await relaySendText({ conversationId: args.chatId, text, idempotencyKey: `fallback:${args.phone}:${Date.now()}` });
    } else if (args.phone) {
      await linqSendText({ toPhone: args.phone, chatId: args.chatId, text });
    }
  } catch (e: any) {
    console.error(`[traveler-agent] fallback send failed for ${args.phone}: ${e?.message ?? e}`);
  }
}

/** Wrap handleInbound so a thrown turn logs AND replies, instead of going mute. */
async function handleInboundSafe(args: Parameters<typeof handleInbound>[0]): Promise<void> {
  try {
    await handleInbound(args);
  } catch (e: any) {
    console.error(`[traveler-agent] turn failed for ${args.phone}: ${e?.message ?? e}`);
    await sendTurnFallback({ phone: args.phone, chatId: args.chatId, channel: args.channel });
  }
}
const { completeGoogleOAuth, googleOAuthConfigured, setCalendarStore } = await import("./calendar-connect.mts");
const { resilientCalendarStore } = await import("./calendar-store.mts");
setCalendarStore(resilientCalendarStore());
const { handleAgentCardWebhook, isAgentCardRequest } = await import("@manebra/webhooks/agentcard");
const { agentcardConfigured, mintPlatformToken } = await import("@repo/agentcard");
const { dealPageUrl } = await import("@manebra/db");
dealPageUrl(); // a bad DEAL_PAGE_URL should show up now
const { commerceEnabled, commerceConfigured, commerceClient, startCommerceListener } = await import(
  "@repo/agentcard/commerce"
);
/** off | enabled_no_creds | active — what the funded-buy step will actually do. */
function commerceHealth(): string {
  if (!commerceEnabled()) return "off";
  return commerceConfigured() ? "active" : "enabled_no_creds";
}
const { initSessionStoreAsync, sessionKey, sessionStats, persistSessionsNow } = await import(
  "./session.mts"
);

// Prefer Postgres so in-progress trips survive the free tier's spin-down/redeploy.
await initSessionStoreAsync();

const seen = new Set<string>();
let lastInboundAt: number | null = null;
let inboundCount = 0;
let lastChannel: string | null = null;

const identityQueues = new Map<string, Promise<void>>();

function enqueueForIdentity(identity: string, job: () => Promise<void>) {
  const key = sessionKey(identity);
  const prev = identityQueues.get(key) ?? Promise.resolve();
  const next = prev
    .then(job)
    .catch((e: any) => {
      console.error(`[traveler-agent] handler error for ${identity}: ${e?.message ?? e}`);
    });
  identityQueues.set(
    key,
    next.finally(() => {
      if (identityQueues.get(key) === next) identityQueues.delete(key);
    }),
  );
  return next;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function rememberEvent(eventId: string | undefined): boolean {
  if (!eventId) return true;
  if (seen.has(eventId)) return false;
  seen.add(eventId);
  if (seen.size > 5000) {
    const first = seen.values().next().value;
    if (first) seen.delete(first);
  }
  return true;
}

const { kvConfigured, kvLoad, kvPut, rememberWebhookEvent } = await import("@manebra/db");

const routingPath = process.env.TRAVELER_RELAY_ROUTING_PATH ?? fileURLToPath(new URL("../.relay-routing.json", import.meta.url));
const ROUTING_NS = "traveler_routing";
const ROUTING_KEY = "roles";

/** Routing roles — Postgres when configured (survives spin-down), else file. */
async function loadRoutingSnapshot(): Promise<Record<string, any>> {
  if (kvConfigured()) {
    try {
      const row = (await kvLoad(ROUTING_NS)).find((r) => r.key === ROUTING_KEY);
      if (row?.value && typeof row.value === "object") return row.value as Record<string, any>;
      return {};
    } catch (e: any) {
      console.warn("[traveler-agent] DB routing load failed, using file:", e?.message ?? e);
    }
  }
  try { return JSON.parse(readFileSync(routingPath, "utf8")); }
  catch (e: any) {
    if (e?.code !== "ENOENT") console.warn("[traveler-agent] routing state unreadable:", e.message);
    return {};
  }
}

function saveRoutingSnapshot(roles: Record<string, any>): void {
  if (kvConfigured()) {
    void kvPut(ROUTING_NS, ROUTING_KEY, roles).catch((e: any) =>
      console.warn("[traveler-agent] DB routing save failed:", e?.message ?? e));
    return;
  }
  try {
    const temporary = routingPath + ".tmp";
    writeFileSync(temporary, JSON.stringify(roles), { mode: 0o600 });
    renameSync(temporary, routingPath);
  } catch (e: any) { console.warn("[traveler-agent] routing state could not be saved:", e.message); }
}

const routingSnapshot = await loadRoutingSnapshot();
const relayRoutes = new RelayRoutingState({
  load: () => routingSnapshot,
  save: (roles) => saveRoutingSnapshot(roles),
});

/** Durable webhook dedupe (Postgres) with in-memory fallback when the DB/table is unavailable. */
async function isNewRelayEvent(eventId: string | undefined): Promise<boolean> {
  if (!eventId) return true;
  try {
    return await rememberWebhookEvent("relay", eventId);
  } catch {
    return rememberEvent(eventId);
  }
}

async function ingestRelayEvent(event: any): Promise<void> {
  if ((event.event_type ?? event.type) !== "message.received") return;
  if (!(await isNewRelayEvent(event.event_id ?? event.id))) return;

  const inbound = extractRelayInbound(event);
  if (!inbound) {
    console.warn("[traveler-agent] relay event dropped: missing inbound fields");
    return;
  }

  const route = relayRoutes.route(event, inbound.text, inbound.conversationId, inbound.userId, "traveler", (process.env.RELAY_SHARED_CHAT_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  if (!route) return;
  if (route.role !== "traveler") return;
  inbound.text = route.text;

  lastInboundAt = Date.now();
  inboundCount += 1;
  lastChannel = "relay";
  console.log(`[traveler-agent] ← relay ${inbound.userId}: ${inbound.text.slice(0, 120)}`);
  enqueueForIdentity(inbound.userId, () =>
    handleInboundSafe({
      phone: inbound.userId,
      chatId: inbound.conversationId,
      text: inbound.text,
      channel: "relay",
      relayEventId: inbound.eventId,
      relayMessageId: inbound.messageId,
    }),
  );
}

async function startRelayLongPoll() {
  if (process.env.DEMO_RELAY_POLL !== "1") return;
  if (!relayConfigured()) {
    console.log(
      "[traveler-agent] DEMO_RELAY_POLL=1 but RELAY_AGENT_TOKEN missing — set it in apps/traveler-agent/.env",
    );
    return;
  }
  let cursor = 0;
  try {
    while (true) {
      const page = await pollEvents({ cursor, timeout: 0, limit: 100 });
      cursor = page.next_cursor ?? cursor;
      if (!page.events?.length || page.events.length < 100) break;
    }
    console.log(`[traveler-agent] Relay long-poll starting (cursor ${cursor})`);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/409/.test(msg)) {
      console.error(
        "[traveler-agent] Relay long-poll 409 — disable the webhook on this agent or use a local-only token",
      );
      return;
    }
    console.warn(`[traveler-agent] Relay backlog drain: ${msg}`);
  }
  const loop = async () => {
    while (true) {
      try {
        const page = await pollEvents({ cursor, timeout: 25, limit: 100 });
        for (const event of page.events ?? []) await ingestRelayEvent(event);
        cursor = page.next_cursor ?? cursor;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (/409/.test(msg)) {
          console.error(
            "[traveler-agent] Relay long-poll 409 — disable the webhook on this agent or use a local-only token",
          );
          return;
        }
        console.warn(`[traveler-agent] Relay long-poll: ${msg}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  void loop();
}

dispatch = async (req, res) => {
  const url = req.url ?? "/";
  const hdrs = req.headers as Record<string, string | string[] | undefined>;

  if (
    req.method === "POST" &&
    (isAgentCardRequest(hdrs) || url.startsWith("/webhooks/agentcard"))
  ) {
    const raw = await readBody(req);
    const result = await handleAgentCardWebhook(raw, hdrs);
    if (result.ok) {
      ok(res, { received: true }, result.status);
      if (result.type === "connected_card.updated") {
        void attachWebhookCardToWaitingTravelers(result.identity).then(() => syncTravelerMarketplace());
      } else {
        void syncTravelerMarketplace();
      }
    } else fail(res, result.status, result.status === 401 ? "invalid signature" : "webhook error");
    return;
  }

  if (req.method === "GET" && (url === "/" || url === "/health")) {
    const stats = sessionStats();
    ok(res, {
      service: "manebra-traveler-agent",
      status: "ok",
      startedAt: new Date(startedAt).toISOString(),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      lastInboundAt: lastInboundAt ? new Date(lastInboundAt).toISOString() : null,
      lastActivityAt: stats.lastActivityAt ? new Date(stats.lastActivityAt).toISOString() : null,
      lastChannel,
      sessions: stats.count,
      inboundCount,
      linq: process.env.LINQ_API_KEY || process.env.LINQ_API_V3_API_KEY ? "configured" : "off",
      relay: relayConfigured() ? "configured" : "off",
      agentcard: agentcardConfigured() ? "configured" : "off",
      commerce: commerceHealth(),
      flights: process.env.SERPAPI_API_KEY
        ? "serpapi"
        : process.env.FLIGHTS_ALLOW_DEMO !== "0"
          ? "demo"
          : "off",
      llm: (() => {
        const cfg = makeCognitiveLlm();
        return cfg
          ? { provider: cfg.provider, model: cfg.model, understanding: llmUnderstandingEnabled() }
          : "off";
      })(),
      db: process.env.DATABASE_URL ? "configured" : "off",
      calendar: googleOAuthConfigured() ? "google" : "off",
    });
    return;
  }

  if (!linqOff && req.method === "POST" && url.startsWith("/webhooks/linq")) {
    const raw = await readBody(req);
    const secret = process.env.LINQ_WEBHOOK_SECRET;
    if (secret) {
      const headers: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = v;
      if (!verifyWebhookSignature(secret, raw, headers)) {
        fail(res, 401, "invalid signature");
        return;
      }
    }

    ok(res, { received: true });

    try {
      const event = JSON.parse(raw);
      const type = event.event_type ?? event.type;
      if (type !== "message.received") return;
      if (!rememberEvent(event.event_id ?? event.id)) return;

      const data = event.data ?? event;
      if (data.direction && data.direction !== "inbound") return;

      const phone = extractSender(data);
      const text = extractInboundText(data);
      const chatId = extractChatId(data);
      if (!phone || !text) return;

      lastInboundAt = Date.now();
      inboundCount += 1;
      lastChannel = "linq";
      console.log(`[traveler-agent] ← linq ${phone}: ${text.slice(0, 120)}`);
      enqueueForIdentity(phone, () => handleInboundSafe({ phone, chatId, text, channel: "linq" }));
    } catch (e: any) {
      console.error(`[traveler-agent] linq handler error: ${e.message}`);
    }
    return;
  }

  if (req.method === "GET" && url.startsWith("/oauth/google/callback")) {
    const query = new URL(url, "http://localhost").searchParams;
    const result = await completeGoogleOAuth({
      code: query.get("code"),
      state: query.get("state"),
      error: query.get("error"),
    });
    const page = result.ok
      ? "Calendar connected. You can return to Traveler."
      : "Calendar connect didn’t finish. Return to Traveler and choose Set up later.";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Traveler</title><p>${page}</p>`);
    if (result.ok || result.travelerId) {
      void deliverCalendarOAuthToChat(result).catch((e: any) => {
        console.warn(`[traveler-agent] calendar oauth chat: ${e?.message ?? e}`);
      });
    }
    return;
  }

  if (req.method === "POST" && url.startsWith("/webhooks/relay")) {
    const raw = await readBody(req);
    console.log(`[traveler-agent] relay POST bytes=${raw.length}`);
    const secrets = relayWebhookSecrets();
    if (secrets.length) {
      const headers: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = v;
      if (!secrets.some((secret) => verifyRelayWebhookSignature(secret, raw, headers))) {
        const signed = ["webhook-id", "webhook-timestamp", "webhook-signature"].filter(
          (k) => headers[k] ?? headers[k.toLowerCase()],
        );
        console.warn(`[traveler-agent] relay webhook signature miss headers=${signed.join(",") || "none"}`);
        void ensureCloudWebhook();
        fail(res, 503, "webhook secret rotating");
        return;
      }
    } else if (relayConfigured()) {
      void ensureCloudWebhook();
      fail(res, 503, "webhook secret not ready");
      return;
    }

    ok(res, { received: true }, 202);

    try {
      const parsed = JSON.parse(raw);
      void ingestRelayEvent(parsed).catch((e: any) =>
        console.error(`[traveler-agent] relay ingest error: ${e?.message ?? e}`));
    } catch (e: any) {
      console.error(`[traveler-agent] relay handler error: ${e.message}`);
    }
    return;
  }

  fail(res, 404, "not found");
};

function gracefulExit(code = 0) {
  try {
    persistSessionsNow();
  } catch (e: any) {
    console.warn(`[traveler-agent] persist on exit: ${e?.message ?? e}`);
  }
  process.exit(code);
}

if (!linqOff) console.log(`[traveler-agent] webhook POST /webhooks/linq?version=2026-02-03`);
console.log(`[traveler-agent] webhook POST /webhooks/relay (optional)`);
console.log(
  `[traveler-agent] linq=${linqOff ? "off" : process.env.LINQ_API_KEY || process.env.LINQ_API_V3_API_KEY ? "set" : "MISSING"} relay=${relayConfigured() ? "set" : "off"} keys=${relayTokenKeyNames().join(",") || "none"}`,
);
void debugProbeRelayAuth().catch((e: any) => {
  console.warn(`[relay] debug probe: ${e?.message ?? e}`);
});
void ensureCloudWebhook();
if (agentcardConfigured()) {
  void mintPlatformToken()
    .then((okMint) => {
      console.log(`[traveler-agent] AgentCard platform token ${okMint ? "minted" : "skipped"}`);
    })
    .catch((e: any) => {
      console.warn(`[traveler-agent] AgentCard token mint failed: ${e?.message ?? e}`);
    });
}
// Commerce SDK listener (Vector C): one long-running connection so inter-turn
// messages (card saved, order placed, on its way) and order events reach us even
// when the traveler isn't chatting. Inert unless COMMERCE_SDK_ENABLED + creds.
{
  const { postCommerceMessageToTraveler } = await import("./traveler-flow.mts");
  if (commerceEnabled() && commerceConfigured()) {
    startCommerceListener(commerceClient(), {
      onMessage: (actorId, text) => enqueueForIdentity(actorId, () => postCommerceMessageToTraveler(actorId, text)),
      onOrderEvent: (type, data) => {
        // TODO(settlement): reconcile order.confirmed total vs held escrow via
        // @repo/agentcard/commerce handleConfirmedOrder + VectorCPorts, then
        // advance the handover/release milestone. Logged only for now.
        console.log(`[traveler-agent] commerce ${type} order=${String((data as any)?.order?.order_id ?? (data as any)?.order_id ?? "?")}`);
      },
    });
    console.log("[traveler-agent] Commerce SDK listener started");
  }
}
void startRelayLongPoll();
const pollMarketplace =
  Boolean(process.env.DATABASE_URL?.trim()) ||
  process.env.PAYMENT_MODE === "demo" ||
  process.env.DEMO_LOCAL_CHAIN === "1" ||
  process.env.DEMO_LOCAL_CHAIN === "true";
if (pollMarketplace) {
  void import("@manebra/db")
    .then(({ expireStaleMarketplaceOffers }) => expireStaleMarketplaceOffers())
    .then((n) => {
      if (n) console.log(`[traveler-agent] expired ${n} stale marketplace offer(s)`);
    })
    .catch((e: any) => {
      console.warn(`[traveler-agent] expire stale offers: ${e?.message ?? e}`);
    });
  setInterval(() => {
    void syncTravelerMarketplace().catch((e: any) => {
      console.warn(`[traveler-agent] marketplace sync: ${e?.message ?? e}`);
    });
  }, 2000);
}

process.on("SIGINT", () => {
  console.log("[traveler-agent] shutting down…");
  gracefulExit(0);
});
process.on("SIGTERM", () => gracefulExit(0));
}
