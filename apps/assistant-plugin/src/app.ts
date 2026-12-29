/** The web service: sign-in pages, and the address assistants connect to (/mcp). */
import express, { type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { openTextDealLink } from "@manebra/db";
import { assets } from "./assets";
import { createAuth } from "./auth";
import type { SendCode } from "./email";
import { agreements, setDealUrl } from "./market";
import { codePage, dealPage, emailPage, linkPage, messagePage } from "./pages";
import type { Chain } from "./payments/chain";
import { createDeals, type Step } from "./payments/deals";
import { Refused } from "./places";
import { isTextDeal, LOST, withTextDeals } from "./text-deals";
import { buildServer } from "./tools";

export type AppOptions = {
  /** Where people reach this service, e.g. https://plugin.example.com */
  publicUrl: URL;
  /** Null: nobody can sign in by email, so the only way in is a private link to one deal. */
  sendCode: SendCode | null;
  /** How many proxies sit in front, so limits apply to the real caller. */
  proxies?: number;
  /** The networks deals can be paid on. Without any, people can agree deals but not pay. */
  chains?: Chain[];
};

const SESSION = "mnbr_session";
const STEPS: Step[] = ["accept", "pay", "confirm", "report", "claim", "cancel"];
const cookie = (req: Request, name: string) => (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

const cookieName = (flow: string) => `mnbr_${flow}`;

export function createApp({ publicUrl, sendCode, proxies = 0, chains = [] }: AppOptions) {
  const resource = new URL("/mcp", publicUrl);
  const secure = publicUrl.protocol === "https:";
  const deals = chains.length ? createDeals(chains, withTextDeals(agreements)) : null;
  setDealUrl(deals ? (id) => new URL(`/deal/${id}`, publicUrl).href : null);
  const keepSession = (res: Response, session: string) =>
    res.cookie(SESSION, session, { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 12 * 3600_000 });
  /** Only the browser that opened a sign-in can finish it. */
  const remember = (res: Response, flow: string, browser: string) =>
    res.cookie(cookieName(flow), browser, { httpOnly: true, sameSite: "lax", secure, path: "/signin", maxAge: 20 * 60_000 });
  const auth = createAuth({
    resource,
    sendCode: sendCode ?? (async () => { throw new Error("email sign-in is off"); }),
    showStart(res, signIn, client, browser) {
      remember(res, signIn.id, browser);
      emailPage(res, signIn, client);
    },
  });

  const app = createMcpExpressApp({ allowedHosts: [publicUrl.hostname] });
  app.disable("x-powered-by");
  app.set("trust proxy", proxies);

  app.get("/health", (_req, res) => void res.json({ ok: true }));
  if (sendCode) app.use(mcpAuthRouter({ provider: auth.provider, issuerUrl: publicUrl, resourceServerUrl: resource, resourceName: "MNBR" }));

  // ── sign-in pages ──────────────────────────────────────────────────────────
  const pages = express.Router();
  pages.use(rateLimit({
    windowMs: 15 * 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
    handler: (_req, res) => messagePage(res, 429, "Too many tries", "Wait 15 minutes, then try again."),
  }));
  pages.use(express.urlencoded({ extended: false, limit: "10kb" }));

  const field = (req: Request, name: string) => (typeof req.body?.[name] === "string" ? (req.body[name] as string) : "");
  const step = (work: (req: Request, res: Response, s: Awaited<ReturnType<typeof auth.current>> & { browser: string }) => Promise<void>) =>
    async (req: Request, res: Response) => {
      try {
        const flow = field(req, "flow");
        const browser = cookie(req, cookieName(flow));
        await work(req, res, { ...(await auth.current(flow, browser)), browser: browser! });
      } catch (e) {
        if (e instanceof Refused) return messagePage(res, 400, "Sign-in stopped", e.message);
        console.error("[mnbr-plugin] sign-in failed:", e instanceof Error ? e.message : e);
        messagePage(res, 500, "Something went wrong", "Go back to your assistant and try connecting MNBR again.");
      }
    };

  pages.post("/email", step(async (req, res, { signIn, client, browser }) => {
    const email = field(req, "email");
    try {
      codePage(res, signIn, await auth.emailCode(signIn, browser, email));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      emailPage(res, signIn, client, e.message);
    }
  }));
  pages.post("/code", step(async (req, res, { signIn, browser }) => {
    try {
      const { to, session } = await auth.finish(signIn, browser, field(req, "code"), field(req, "name"));
      res.clearCookie(cookieName(signIn.id), { path: "/signin" });
      if (session) keepSession(res, session);
      res.set("cache-control", "no-store").redirect(303, to);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      codePage(res, signIn, signIn.email ?? "your email", e.message);
    }
  }));
  pages.post("/cancel", step(async (_req, res, { signIn }) => {
    res.clearCookie(cookieName(signIn.id), { path: "/signin" });
    res.redirect(303, await auth.deny(signIn));
  }));
  if (sendCode) app.use("/signin", pages);

  // ── the deal page, where people approve in their own wallet ─────────────────
  if (deals) {
    const calls = rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: true, legacyHeaders: false, message: { error: "Too many tries. Wait a minute." } });
    const starts = rateLimit({
      windowMs: 15 * 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
      handler: (_req, res) => messagePage(res, 429, "Too many tries", "Wait 15 minutes, then try again."),
    });
    const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

    app.get("/deal/:id", starts, async (req, res) => {
      const id = String(req.params.id);
      if (!ID.test(id)) return messagePage(res, 404, "Not found", "Check the link your assistant gave you.");
      if (await auth.sessionUser(cookie(req, SESSION))) return dealPage(res);
      if (!sendCode || (await isTextDeal(id))) return linkPage(res, LOST);
      const { signIn, browser } = await auth.startWeb(`/deal/${id}`);
      remember(res, signIn.id, browser);
      emailPage(res, signIn, null);
    });
    // Someone who agreed a deal by text. Their private link is their sign-in, for that deal only.
    app.get("/t/:secret", starts, async (req, res) => {
      const found = await openTextDealLink(String(req.params.secret));
      if (!found) return messagePage(res, 404, "This link doesn't work any more", LOST);
      keepSession(res, await auth.startSession(found.userId));
      res.set({ "cache-control": "no-store", "referrer-policy": "no-referrer" }).redirect(303, `/deal/${found.dealId}`);
    });
    // Someone who typed only the site's address.
    app.get("/", starts, (_req, res) =>
      linkPage(res, "MNBR connects shoppers with travelers who can bring them things. To see your deal, copy the whole private link from your MNBR chat and paste it here.", undefined, 200));
    // The same link, pasted into a browser that isn't signed in yet.
    app.post("/open", starts, express.urlencoded({ extended: false, limit: "10kb" }), (req, res) => {
      const secret = /\/t\/([\w-]{43})(?![\w-])/.exec(typeof req.body?.link === "string" ? req.body.link.slice(0, 500) : "")?.[1];
      if (!secret) return linkPage(res, LOST, "That isn't an MNBR private link. Copy the whole link from your messages and paste it again.");
      res.set({ "cache-control": "no-store", "referrer-policy": "no-referrer" }).redirect(303, `/t/${secret}`);
    });
    app.get("/assets/:name", async (req, res) => {
      const file = (await assets()).get(String(req.params.name));
      if (!file) return void res.sendStatus(404);
      res.set({ "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" }).send(file);
    });

    const api = (work: (user: string, id: string, req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
      res.set("cache-control", "no-store");
      try {
        // Browsers always say where a POST came from; another site can't act for the person.
        if (req.method === "POST" && req.headers.origin !== publicUrl.origin) return void res.status(403).json({ error: "Open the deal page again." });
        const user = await auth.sessionUser(cookie(req, SESSION));
        if (!user) return void res.status(401).json({ error: "Sign in again." });
        const id = String(req.params.id);
        if (!ID.test(id)) throw new Refused("That deal doesn't exist or isn't yours.");
        res.json((await work(user, id, req)) ?? {});
      } catch (e) {
        if (e instanceof Refused) return void res.status(400).json({ error: e.message });
        console.error("[mnbr-plugin] deal step failed:", e instanceof Error ? e.message.split("\n")[0] : e);
        res.status(500).json({ error: "MNBR had a problem. Reload the page to see where the deal stands before trying again." });
      }
    };
    const text = (req: Request, name: string) => (typeof req.body?.[name] === "string" ? (req.body[name] as string) : "");
    const step = (req: Request): Step => {
      const s = STEPS.find((x) => x === text(req, "step"));
      if (!s) throw new Refused("That step doesn't exist.");
      return s;
    };
    app.get("/api/deal/:id", calls, api((u, id) => deals.view(u, id)));
    app.post("/api/deal/:id/wallet", calls, api((u, id, req) => deals.connectWallet(u, id, {
      address: text(req, "address"), networks: Array.isArray(req.body?.networks) ? req.body.networks.slice(0, 20).map(String) : [],
    })));
    app.post("/api/deal/:id/prepare", calls, api((u, id, req) => deals.prepare(u, id, step(req))));
    app.post("/api/deal/:id/submit", calls, api((u, id, req) =>
      deals.submit(u, id, { step: step(req), dealId: text(req, "dealId"), until: text(req, "until"), signature: text(req, "signature") })));
    app.post("/signout", calls, async (req, res) => {
      const session = cookie(req, SESSION);
      if (session && req.headers.origin === publicUrl.origin) await auth.endSession(session);
      res.clearCookie(SESSION, { path: "/" }).json({});
    });
  }

  const finished = () => Object.assign(app, { settleDue: async () => deals?.settleDue() });
  if (!sendCode) return finished();

  // ── the address assistants use ─────────────────────────────────────────────
  const signedIn = requireBearerAuth({ verifier: auth.provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) });
  const perPerson = rateLimit({
    windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => String(req.auth?.extra?.userId),
  });
  app.post("/mcp", signedIn, perPerson, async (req, res) => {
    // A fresh server per call: nothing about one person can leak into another's.
    const server = buildServer(String(req.auth!.extra!.userId));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void server.close());
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("[mnbr-plugin] request failed:", e instanceof Error ? e.message : e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  });
  app.all("/mcp", signedIn, (_req, res) => void res.status(405).set("allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));

  return finished();
}
