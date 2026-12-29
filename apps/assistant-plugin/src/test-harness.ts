/**
 * Test helpers: the real app over HTTP on a local throwaway Postgres, a very small browser,
 * and assistants that connect with the same client library real ones use.
 */
import { createServer } from "node:http";
import { expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Chain } from "./payments/chain";

export const testDatabase = process.env.TEST_DATABASE_URL?.trim();
if (testDatabase && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(testDatabase).hostname)) {
  throw new Error("TEST_DATABASE_URL must point at a local throwaway database");
}

export const CALLBACK = "http://localhost:9/callback";
export const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

export const LAPTOP = {
  item: "Laptop, 14 inch, silver", category: "electronics", itemCostUsd: 300, weightKg: 2,
  buyCountry: "US", toCity: "Accra", toCountry: "GH", needBy: inDays(20),
};
export const TRIP = { fromCity: "Newark", fromCountry: "US", toCity: "Tema", toCountry: "GH", departOn: inDays(5), spareKg: 10 };
export const terms = { travelerFeeUsd: 40, deliverBy: inDays(8) };

export async function startHarness(chains?: Chain[], { email = true } = {}) {
  process.env.DATABASE_URL = testDatabase;
  const { prisma } = await import("@manebra/db");
  const { createApp } = await import("./app");
  const codes = new Map<string, string>();
  // The app needs to know its own address, so take a port first.
  const http = createServer();
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const origin = `http://localhost:${(http.address() as { port: number }).port}`;
  // Tests share one address; pretend each request came through a proxy from its own.
  const app = createApp({ publicUrl: new URL(origin), sendCode: email ? async (e, c) => void codes.set(e, c) : null, proxies: 1, chains });
  let n = 0;
  http.on("request", (req, res) => {
    req.headers["x-forwarded-for"] ??= `10.0.${(n >> 8) & 255}.${n++ & 255}`;
    app(req, res);
  });
  const reset = async () => {
    codes.clear();
    await prisma.$executeRawUnsafe(
      `TRUNCATE plugin_users, plugin_clients, plugin_sign_ins, plugin_tokens, plugin_trips, plugin_requests, plugin_offers, plugin_deals`,
    );
  };
  const stop = async () => {
    http.close();
    await prisma.$disconnect();
  };

  // ── a browser, just enough of one ──────────────────────────────────────────
  const post = (path: string, form: Record<string, string>, cookie = "") =>
    fetch(`${origin}/signin/${path}`, { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams(form) });
  async function open(authorizeUrl: URL | string) {
    const res = await fetch(authorizeUrl, { redirect: "manual" });
    const html = await res.text();
    return { res, html, flow: html.match(/name="flow" value="([^"]+)"/)?.[1] ?? "", cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  }
  async function signIn(authorizeUrl: URL | string, email: string, name: string) {
    const { flow, cookie } = await open(authorizeUrl);
    expect((await post("email", { flow, email }, cookie)).status).toBe(200);
    const done = await post("code", { flow, code: codes.get(email.toLowerCase())!, name }, cookie);
    expect(done.status).toBe(303);
    return new URL(done.headers.get("location")!);
  }

  /** An assistant that keeps its sign-in in memory. */
  function assistant(clientName = "Test assistant") {
    const saved: any = {};
    const auth: OAuthClientProvider = {
      redirectUrl: CALLBACK,
      clientMetadata: { client_name: clientName, redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" },
      clientInformation: () => saved.client,
      saveClientInformation: (c) => void (saved.client = c),
      tokens: () => saved.tokens,
      saveTokens: (t) => void (saved.tokens = t),
      redirectToAuthorization: (u) => void (saved.authorizeUrl = u),
      saveCodeVerifier: (v) => void (saved.verifier = v),
      codeVerifier: () => saved.verifier,
    };
    const transport = () => new StreamableHTTPClientTransport(new URL("/mcp", origin), { authProvider: auth });
    return { saved, transport };
  }

  async function connect(email: string, name: string) {
    const a = assistant();
    const first = a.transport();
    await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toThrow();
    const back = await signIn(a.saved.authorizeUrl, email, name);
    await first.finishAuth(back.searchParams.get("code")!);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(a.transport());
    const raw = async (tool: string, args: object = {}) => {
      const r: any = await client.callTool({ name: tool, arguments: args as any });
      return { error: Boolean(r.isError), text: r.content[0].text as string };
    };
    const call = async (tool: string, args: object = {}) => {
      const r = await raw(tool, args);
      if (r.error) throw new Error(r.text);
      return JSON.parse(r.text);
    };
    return { client, call, raw, saved: a.saved };
  }

  async function pair() {
    const [ama, kofi] = [await connect("ama@example.test", "Ama"), await connect("kofi@example.test", "Kofi")];
    const request = await ama.call("add_request", LAPTOP);
    const trip = await kofi.call("add_trip", TRIP);
    return { ama, kofi, ids: { requestId: request.requestId as string, tripId: trip.tripId as string } };
  }

  return { prisma, app, origin, codes, reset, stop, post, open, signIn, assistant, connect, pair };
}
