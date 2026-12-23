/**
 * Request idempotency (Postgres) for exactly-once API mutations.
 *
 * `runIdempotent(store, { actor, key, digest, compute })`:
 *   - first call with a given (actor, key): runs `compute`, stores its response,
 *     returns it;
 *   - repeat with the same key AND the same request digest: returns the stored
 *     response WITHOUT running `compute` again;
 *   - repeat with the same key but a DIFFERENT digest: throws IdempotencyConflict
 *     (the key was reused for a different request);
 *   - repeat while the first call is still running: throws IdempotencyInProgress.
 * If `compute` throws, the claim is released so a later retry can proceed.
 *
 * Deploy-safe for the free tier: the Postgres table is self-provisioned on first
 * use. When DATABASE_URL is unset, callers get an in-memory store (dev + tests).
 */
import { createHash } from "node:crypto";
import { provisioner } from "./provision";

type Prisma = import("@prisma/client").PrismaClient;

export type IdemStatus = "pending" | "done";
export interface IdemRecord {
  digest: string;
  status: IdemStatus;
  response?: unknown;
}
export type ClaimResult = { claimed: true } | { claimed: false; record: IdemRecord };

export interface IdemStore {
  /** Reserve (actor, key). Returns {claimed:true} if we won, else the existing record. */
  claim(actor: string, key: string, digest: string): Promise<ClaimResult>;
  /** Store the computed response and mark the claim done. */
  complete(actor: string, key: string, response: unknown): Promise<void>;
  /** Drop a claim whose compute failed, so a retry can re-claim. */
  release(actor: string, key: string): Promise<void>;
}

export class IdempotencyConflict extends Error {
  readonly code = "IDEMPOTENCY_CONFLICT";
  constructor(message = "idempotency key reused with a different request payload") {
    super(message);
    this.name = "IdempotencyConflict";
  }
}

export class IdempotencyInProgress extends Error {
  readonly code = "IDEMPOTENCY_IN_PROGRESS";
  constructor(message = "a request with this idempotency key is still in progress") {
    super(message);
    this.name = "IdempotencyInProgress";
  }
}

/** Stable (key-sorted) SHA-256 digest of a request payload. */
export function requestDigest(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}
function sortKeys(value: any): any {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc: Record<string, unknown>, k) => {
        acc[k] = sortKeys(value[k]);
        return acc;
      }, {});
  }
  return value;
}

export async function runIdempotent<T>(
  store: IdemStore,
  args: { actor: string; key: string; digest: string; compute: () => Promise<T> },
): Promise<T> {
  const { actor, key, digest, compute } = args;
  const claim = await store.claim(actor, key, digest);
  if (!claim.claimed) {
    if (claim.record.digest !== digest) throw new IdempotencyConflict();
    if (claim.record.status === "done") return claim.record.response as T;
    throw new IdempotencyInProgress();
  }
  try {
    const response = await compute();
    await store.complete(actor, key, response);
    return response;
  } catch (e) {
    await store.release(actor, key);
    throw e;
  }
}

export function idempotencyConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

async function getPrisma(): Promise<Prisma> {
  const { prisma } = await import("./client");
  return prisma;
}

const ensure = provisioner([
  `CREATE TABLE IF NOT EXISTS "idempotency_keys" (
      "actor" VARCHAR(255) NOT NULL,
      "key" VARCHAR(255) NOT NULL,
      "digest" VARCHAR(64) NOT NULL,
      "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
      "response" JSONB,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("actor", "key")
    )`,
  `CREATE INDEX IF NOT EXISTS "idempotency_keys_created_at_idx" ON "idempotency_keys"("created_at")`,
]);

/** Postgres-backed idempotency store. Requires DATABASE_URL. */
export function pgIdemStore(): IdemStore {
  return {
    async claim(actor, key, digest): Promise<ClaimResult> {
      if (!idempotencyConfigured()) throw new Error("idempotency: no DATABASE_URL");
      const prisma = await getPrisma();
      await ensure(prisma);
      for (let attempt = 0; attempt < 5; attempt++) {
        // Atomic claim: ON CONFLICT DO NOTHING returns 1 only if WE inserted.
        const inserted = await prisma.$executeRawUnsafe(
          `INSERT INTO "idempotency_keys" ("actor", "key", "digest", "status")
           VALUES ($1, $2, $3, 'pending')
           ON CONFLICT ("actor", "key") DO NOTHING`,
          actor,
          key,
          digest,
        );
        if (inserted === 1) return { claimed: true };
        const rows = await prisma.$queryRawUnsafe<
          Array<{ digest: string; status: IdemStatus; response: unknown }>
        >(
          `SELECT "digest", "status", "response" FROM "idempotency_keys" WHERE "actor" = $1 AND "key" = $2`,
          actor,
          key,
        );
        const row = rows?.[0];
        if (row) {
          return {
            claimed: false,
            record: { digest: row.digest, status: row.status, response: row.response ?? undefined },
          };
        }
        // Released between INSERT and SELECT. We hold no row, so compete for it
        // again; assuming we won would let two callers run compute.
      }
      throw new IdempotencyInProgress();
    },
    async complete(actor, key, response): Promise<void> {
      if (!idempotencyConfigured()) throw new Error("idempotency: no DATABASE_URL");
      const prisma = await getPrisma();
      await ensure(prisma);
      await prisma.$executeRawUnsafe(
        `UPDATE "idempotency_keys" SET "status" = 'done', "response" = $3::jsonb WHERE "actor" = $1 AND "key" = $2`,
        actor,
        key,
        JSON.stringify(response ?? null),
      );
    },
    async release(actor, key): Promise<void> {
      if (!idempotencyConfigured()) throw new Error("idempotency: no DATABASE_URL");
      const prisma = await getPrisma();
      await ensure(prisma);
      await prisma.$executeRawUnsafe(
        `DELETE FROM "idempotency_keys" WHERE "actor" = $1 AND "key" = $2 AND "status" = 'pending'`,
        actor,
        key,
      );
    },
  };
}

/** In-memory idempotency store for dev + tests (single process). */
export class InMemoryIdemStore implements IdemStore {
  private records = new Map<string, IdemRecord>();
  private id(actor: string, key: string): string {
    return `${actor}\u0000${key}`;
  }
  async claim(actor: string, key: string, digest: string): Promise<ClaimResult> {
    const id = this.id(actor, key);
    const existing = this.records.get(id);
    if (existing) return { claimed: false, record: existing };
    this.records.set(id, { digest, status: "pending" });
    return { claimed: true };
  }
  async complete(actor: string, key: string, response: unknown): Promise<void> {
    const rec = this.records.get(this.id(actor, key));
    if (rec) {
      rec.status = "done";
      rec.response = response;
    }
  }
  async release(actor: string, key: string): Promise<void> {
    const id = this.id(actor, key);
    const rec = this.records.get(id);
    if (rec && rec.status === "pending") this.records.delete(id);
  }
}

let memStore: InMemoryIdemStore | undefined;

/** The active idempotency store: Postgres when configured, else process-global in-memory. */
export function idemStore(): IdemStore {
  if (idempotencyConfigured()) return pgIdemStore();
  return (memStore ??= new InMemoryIdemStore());
}

/**
 * Convenience wrapper over the active store. When no idempotency `key` is given,
 * `compute` runs directly (no dedupe) — a key is opt-in per request.
 */
export async function idempotent<T>(args: {
  actor: string;
  key: string | undefined | null;
  payload: unknown;
  compute: () => Promise<T>;
}): Promise<T> {
  if (!args.key) return args.compute();
  return runIdempotent(idemStore(), {
    actor: args.actor,
    key: args.key,
    digest: requestDigest(args.payload),
    compute: args.compute,
  });
}
