/** The web service: sign-in pages, and the address assistants connect to (/mcp). */
import express, { type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createAuth } from "./auth";
import type { SendCode } from "./email";
import { codePage, emailPage, messagePage } from "./pages";
import { Refused } from "./places";
import { buildServer } from "./tools";

export type AppOptions = {
  /** Where people reach this service, e.g. https://plugin.example.com */
  publicUrl: URL;
  sendCode: SendCode;
  /** How many proxies sit in front, so limits apply to the real caller. */
  proxies?: number;
};

const cookieName = (flow: string) => `mnbr_${flow}`;

export function createApp({ publicUrl, sendCode, proxies = 0 }: AppOptions) {
  const resource = new URL("/mcp", publicUrl);
  const secure = publicUrl.protocol === "https:";
  const auth = createAuth({
    resource,
    sendCode,
    showStart(res, signIn, client, browser) {
      // Only the browser that opened this sign-in can finish it.
      res.cookie(cookieName(signIn.id), browser, { httpOnly: true, sameSite: "lax", secure, path: "/signin", maxAge: 20 * 60_000 });
      emailPage(res, signIn, client);
    },
  });

  const app = createMcpExpressApp({ allowedHosts: [publicUrl.hostname] });
  app.disable("x-powered-by");
  app.set("trust proxy", proxies);

  app.get("/health", (_req, res) => void res.json({ ok: true }));
  app.use(mcpAuthRouter({ provider: auth.provider, issuerUrl: publicUrl, resourceServerUrl: resource, resourceName: "MNBR" }));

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
        const browser = (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith(`${cookieName(flow)}=`))?.slice(cookieName(flow).length + 1);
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
      const back = await auth.finish(signIn, browser, field(req, "code"), field(req, "name"));
      res.clearCookie(cookieName(signIn.id), { path: "/signin" });
      res.set("cache-control", "no-store").redirect(303, back);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      codePage(res, signIn, signIn.email ?? "your email", e.message);
    }
  }));
  pages.post("/cancel", step(async (_req, res, { signIn }) => {
    res.clearCookie(cookieName(signIn.id), { path: "/signin" });
    res.redirect(303, await auth.deny(signIn));
  }));
  app.use("/signin", pages);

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

  return app;
}
