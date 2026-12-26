/**
 * Sign-in for people connecting an assistant (OAuth 2.1, as the MCP standard asks for).
 *
 * The assistant opens a page → the person types their email → we email a 6-digit code → they
 * enter it and allow the connection → the assistant gets a token that acts only for them.
 * MNBR keeps no passwords, and stores codes and tokens only as hashes.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import { prisma, type PluginSignIn } from "@manebra/db";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidTargetError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Refused } from "./places";

const MINUTE = 60_000;
const SIGN_IN_TTL = 20 * MINUTE;
const CODE_TTL = 10 * MINUTE;
const GRANT_TTL = 5 * MINUTE;
const ACCESS_TTL = 60 * MINUTE;
/** Signed in on MNBR's own pages, in a browser. */
const SESSION_TTL = 12 * 60 * MINUTE;
const REFRESH_TTL = 60 * 24 * 60 * MINUTE;
/** An assistant may lose our reply and send its refresh token again. */
const REFRESH_RETRY = MINUTE;
const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_SIGN_IN = 3;
const MAX_CODES_PER_EMAIL = 5; // per hour

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ago = (ms: number) => new Date(Date.now() - ms);

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
export const isLoopback = (host: string) => LOOPBACK.includes(host);

/** Marks a sign-in to MNBR's own pages. Assistants get random ids, so none can have this one. */
const WEB = "web";
export const isWebSignIn = (s: PluginSignIn) => s.clientId === WEB;

const clientsStore: OAuthRegisteredClientsStore = {
  async getClient(id) {
    const row = await prisma.pluginClient.findUnique({ where: { id } });
    return row ? (row.info as unknown as OAuthClientInformationFull) : undefined;
  },
  async registerClient(client) {
    const full = client as OAuthClientInformationFull;
    for (const raw of full.redirect_uris) {
      const u = new URL(raw);
      if (u.protocol === "http:" && !isLoopback(u.hostname)) {
        throw new InvalidClientMetadataError("redirect_uris must use https");
      }
    }
    await prisma.pluginClient.create({ data: { id: full.client_id, info: full as object } });
    return full;
  },
};

export type SignInDeps = {
  /** This plug-in's address. Tokens work nowhere else. */
  resource: URL;
  sendCode: (email: string, code: string) => Promise<void>;
  /** Show the first page of the sign-in. `browser` must come back in a cookie. */
  showStart: (res: Response, signIn: PluginSignIn, client: OAuthClientInformationFull, browser: string) => void;
};

export function createAuth({ resource, sendCode, showStart }: SignInDeps) {
  const checkResource = (asked?: URL) => {
    if (asked && asked.href.replace(/\/$/, "") !== resource.href.replace(/\/$/, "")) {
      throw new InvalidTargetError("This server only issues tokens for itself");
    }
  };

  async function issue(signIn: { id: string; userId: string; clientId: string }): Promise<OAuthTokens> {
    const access = secret();
    const refresh = secret();
    const base = { signInId: signIn.id, userId: signIn.userId, clientId: signIn.clientId };
    await prisma.pluginToken.createMany({
      data: [
        { ...base, hash: hash(access), kind: "access", expiresAt: ago(-ACCESS_TTL) },
        { ...base, hash: hash(refresh), kind: "refresh", expiresAt: ago(-REFRESH_TTL) },
      ],
    });
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: ACCESS_TTL / 1000 };
  }

  const disconnect = (signInId: string) => prisma.pluginToken.deleteMany({ where: { signInId } });

  const provider: OAuthServerProvider = {
    clientsStore,

    async authorize(client, params: AuthorizationParams, res) {
      checkResource(params.resource);
      await prune();
      const browser = secret();
      const signIn = await prisma.pluginSignIn.create({
        data: {
          clientId: client.client_id, redirectUri: params.redirectUri, state: params.state ?? null,
          codeChallenge: params.codeChallenge, browserHash: hash(browser),
        },
      });
      showStart(res, signIn, client, browser);
    },

    async challengeForAuthorizationCode(client, code) {
      const row = await prisma.pluginSignIn.findUnique({ where: { grantHash: hash(code) } });
      if (!row || row.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
      return row.codeChallenge;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, asked) {
      checkResource(asked);
      const row = await prisma.pluginSignIn.findUnique({ where: { grantHash: hash(code) } });
      if (!row?.userId || row.clientId !== client.client_id || (redirectUri !== undefined && redirectUri !== row.redirectUri)) {
        throw new InvalidGrantError("Invalid authorization code");
      }
      const { count } = await prisma.pluginSignIn.updateMany({
        where: { id: row.id, redeemedAt: null, grantedAt: { gt: ago(GRANT_TTL) } }, data: { redeemedAt: new Date() },
      });
      if (count !== 1) {
        // Used twice: someone else may hold it, so end the connection it created.
        if (row.redeemedAt) await disconnect(row.id);
        throw new InvalidGrantError("Authorization code was already used or has expired");
      }
      return issue({ id: row.id, userId: row.userId, clientId: row.clientId });
    },

    async exchangeRefreshToken(client, token, _scopes, asked) {
      checkResource(asked);
      const row = await prisma.pluginToken.findUnique({ where: { hash: hash(token) } });
      if (!row || row.kind !== "refresh" || row.clientId !== client.client_id || row.expiresAt <= new Date()) {
        throw new InvalidGrantError("Invalid refresh token");
      }
      const { count } = await prisma.pluginToken.updateMany({ where: { hash: row.hash, usedAt: null }, data: { usedAt: new Date() } });
      if (count !== 1) {
        const used = await prisma.pluginToken.findUnique({ where: { hash: row.hash } });
        if (!used?.usedAt || used.usedAt < ago(REFRESH_RETRY)) {
          await disconnect(row.signInId);
          throw new InvalidGrantError("Refresh token was already used");
        }
      }
      return issue({ id: row.signInId, userId: row.userId, clientId: row.clientId });
    },

    async verifyAccessToken(token) {
      const row = await prisma.pluginToken.findUnique({ where: { hash: hash(token) } });
      if (!row || row.kind !== "access" || row.expiresAt <= new Date()) throw new InvalidTokenError("Invalid or expired token");
      return {
        token, clientId: row.clientId, scopes: [], expiresAt: Math.floor(row.expiresAt.getTime() / 1000), resource,
        extra: { userId: row.userId },
      };
    },

    async revokeToken(client, { token }) {
      const row = await prisma.pluginToken.findUnique({ where: { hash: hash(token) } });
      if (row?.clientId === client.client_id) await disconnect(row.signInId);
    },
  };

  /** The sign-in this browser started, if it is still running. */
  async function current(id: string, browser: string | undefined) {
    const row = /^[0-9a-f-]{36}$/.test(id) ? await prisma.pluginSignIn.findUnique({ where: { id } }) : null;
    if (!row || !browser || !same(hash(browser), row.browserHash) || row.grantHash || row.createdAt < ago(SIGN_IN_TTL)) {
      throw new Refused("This sign-in has expired. Go back to your assistant and connect MNBR again.");
    }
    const client = isWebSignIn(row) ? null : await clientsStore.getClient(row.clientId);
    if (client === undefined) throw new Refused("This sign-in has expired. Go back to your assistant and connect MNBR again.");
    return { signIn: row, client };
  }

  async function emailCode(signIn: PluginSignIn, browser: string, rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@<>",;:]+@[^\s@<>",;:]+\.[^\s@<>",;:.]+$/.test(email)) throw new Refused("Enter a valid email address.");
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${email}, 1))`;
      const sent = await tx.pluginSignIn.aggregate({ _sum: { codesSent: true }, where: { email, codeSentAt: { gt: ago(60 * MINUTE) } } });
      if ((sent._sum.codesSent ?? 0) >= MAX_CODES_PER_EMAIL) throw new Refused("Too many codes were sent to that address. Try again in an hour.");
      const { count } = await tx.pluginSignIn.updateMany({
        where: { id: signIn.id, grantHash: null, codesSent: { lt: MAX_CODES_PER_SIGN_IN } },
        data: { email, codeHash: hash(`${browser}:${code}`), codeSentAt: new Date(), codesSent: { increment: 1 }, attempts: 0 },
      });
      if (count !== 1) throw new Refused("Too many codes were sent. Go back to your assistant and connect MNBR again.");
    });
    await sendCode(email, code);
    return email;
  }

  /** Right code → where to send the browser, and for MNBR's own pages the session to keep. */
  async function finish(signIn: PluginSignIn, browser: string, code: string, rawName: string): Promise<{ to: string; session?: string }> {
    const web = isWebSignIn(signIn);
    const name = rawName.trim().replace(/\s+/g, " ");
    if (!web && !/^[\p{L}\p{M}][\p{L}\p{M} .'’-]{0,39}$/u.test(name)) throw new Refused("Enter your first name, using letters only.");
    // Count the try before checking it, so parallel guesses can't get extra tries.
    const { count } = await prisma.pluginSignIn.updateMany({
      where: { id: signIn.id, grantHash: null, codeSentAt: { gt: ago(CODE_TTL) }, attempts: { lt: MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    if (count !== 1) throw new Refused("That code has expired. Ask for a new one.");
    const row = await prisma.pluginSignIn.findUniqueOrThrow({ where: { id: signIn.id } });
    if (!row.email || !row.codeHash || !same(hash(`${browser}:${code.replace(/\s/g, "")}`), row.codeHash)) {
      throw new Refused("That code isn't right. Check the email and try again.");
    }
    const grant = secret();
    const { email, codeHash } = row;
    await prisma.$transaction(async (tx) => {
      const user = web
        ? await tx.pluginUser.findUnique({ where: { email } })
        : await tx.pluginUser.upsert({ where: { email }, create: { email, name }, update: { name } });
      if (!user) throw new Refused("Nobody uses MNBR with that email. Use the one you connected your assistant with.");
      // Same code hash: a newer code or another address must not slip in between.
      const done = await tx.pluginSignIn.updateMany({
        where: { id: row.id, grantHash: null, codeHash, email },
        data: { userId: user.id, grantHash: hash(grant), grantedAt: new Date(), codeHash: null },
      });
      if (done.count !== 1) throw new Refused("This sign-in has expired. Go back to your assistant and connect MNBR again.");
      if (web) {
        await tx.pluginToken.create({
          data: { hash: hash(grant), kind: "web", signInId: row.id, userId: user.id, clientId: WEB, expiresAt: ago(-SESSION_TTL) },
        });
      }
    });
    if (web) return { to: row.redirectUri, session: grant };
    return { to: withParams(row.redirectUri, { code: grant, state: row.state }) };
  }

  /** Start a sign-in to one of MNBR's own pages. `path` is ours, never taken from the person. */
  async function startWeb(path: string) {
    await prune();
    const browser = secret();
    const signIn = await prisma.pluginSignIn.create({ data: { clientId: WEB, redirectUri: path, codeChallenge: "", browserHash: hash(browser) } });
    return { signIn, browser };
  }

  /** For someone who already showed who they are, by opening their own private link. */
  async function startSession(userId: string): Promise<string> {
    const session = secret();
    await prisma.pluginToken.create({
      data: { hash: hash(session), kind: "web", signInId: randomUUID(), userId, clientId: WEB, expiresAt: ago(-SESSION_TTL) },
    });
    return session;
  }

  async function sessionUser(session: string | undefined): Promise<string | null> {
    if (!session) return null;
    const row = await prisma.pluginToken.findUnique({ where: { hash: hash(session) } });
    return row?.kind === "web" && row.expiresAt > new Date() ? row.userId : null;
  }

  const endSession = (session: string) => prisma.pluginToken.deleteMany({ where: { hash: hash(session), kind: "web" } });

  async function deny(signIn: PluginSignIn): Promise<string> {
    await prisma.pluginSignIn.deleteMany({ where: { id: signIn.id, grantHash: null } });
    if (isWebSignIn(signIn)) return signIn.redirectUri;
    return withParams(signIn.redirectUri, { error: "access_denied", state: signIn.state });
  }

  return { provider, current, emailCode, finish, deny, startWeb, startSession, sessionUser, endSession };
}

function withParams(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.href;
}

/** Forget sign-ins after a day, and tokens once they expire. */
let lastPrune = 0;
async function prune() {
  if (Date.now() - lastPrune < 60 * MINUTE) return;
  lastPrune = Date.now();
  await prisma.pluginToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.pluginSignIn.deleteMany({ where: { createdAt: { lt: ago(24 * 60 * MINUTE) } } });
}
