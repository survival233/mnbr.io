/**
 * Transactional event outbox (Postgres) for exactly-once state propagation.
 *
 * The guarantee: events emitted inside `transact(work)` are persisted in the
 * SAME database transaction as the state change `work` performs — all-or-nothing.
 * If `work` throws, the transaction rolls back and NO events are recorded; if it
 * commits, every emitted event is recorded exactly once. A separate publisher
 * later drains unpublished rows (`fetchUnpublished` / `markPublished`).
 *
 * Deploy-safe for the free tier: the table is self-provisioned on first use
 * (CREATE TABLE IF NOT EXISTS — no Prisma migration / Shell needed). When
 * DATABASE_URL is unset, callers get an in-memory store so dev + tests still see
 * events (single-process, atomic with the in-memory state change).
 */
import { randomUUID } from "node:crypto";
import { provisioner } from "./provision";

type Prisma = import("@prisma/client").PrismaClient;
type TxClient = import("@prisma/client").Prisma.TransactionClient;

export type OutboxEmit = (topic: string, payload: unknown) => void;

export interface OutboxContext {
  /** Queue an event to be committed atomically with this unit of work. */
  emit: OutboxEmit;
  /**
   * The Prisma transaction client (Postgres path) or undefined (in-memory
   * fallback). State-change SQL run on this client commits atomically with the
   * emitted events.
   */
  tx: TxClient | undefined;
}

export interface StoredEvent {
  id: string;
  topic: string;
  payload: unknown;
  createdAt: Date;
}

export interface OutboxStore {
  /** Run `work`, persisting the events it emits atomically with its state change. */
  transact<T>(work: (ctx: OutboxContext) => Promise<T>): Promise<T>;
  /** Oldest unpublished events, up to `limit`, for a publisher to process. */
  fetchUnpublished(limit: number): Promise<StoredEvent[]>;
  /** Mark events published so they are not re-delivered. */
  markPublished(ids: string[]): Promise<void>;
}

export function outboxConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

async function getPrisma(): Promise<Prisma> {
  const { prisma } = await import("./client");
  return prisma;
}

const ensure = provisioner([
  `CREATE TABLE IF NOT EXISTS "event_outbox" (
      "id" TEXT NOT NULL,
      "topic" VARCHAR(128) NOT NULL,
      "payload" JSONB NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "published_at" TIMESTAMPTZ,
      CONSTRAINT "event_outbox_pkey" PRIMARY KEY ("id")
    )`,
  // Partial index: the publisher only ever scans the unpublished tail.
  `CREATE INDEX IF NOT EXISTS "event_outbox_unpublished_idx" ON "event_outbox"("created_at") WHERE "published_at" IS NULL`,
]);

/** Postgres-backed outbox. Requires DATABASE_URL. */
export function pgOutboxStore(): OutboxStore {
  return {
    async transact<T>(work: (ctx: OutboxContext) => Promise<T>): Promise<T> {
      if (!outboxConfigured()) throw new Error("outbox: no DATABASE_URL");
      const prisma = await getPrisma();
      await ensure(prisma); // DDL must run outside the transaction
      return prisma.$transaction(async (tx) => {
        const pending: Array<{ id: string; topic: string; payload: unknown }> = [];
        const emit: OutboxEmit = (topic, payload) =>
          pending.push({ id: randomUUID(), topic, payload });
        const result = await work({ emit, tx });
        for (const e of pending) {
          // clock_timestamp(), not CURRENT_TIMESTAMP: the latter is fixed for the
          // whole transaction, which would leave sibling events unordered.
          await tx.$executeRawUnsafe(
            `INSERT INTO "event_outbox" ("id", "topic", "payload", "created_at") VALUES ($1, $2, $3::jsonb, clock_timestamp())`,
            e.id,
            e.topic,
            JSON.stringify(e.payload ?? null),
          );
        }
        return result;
      });
    },
    async fetchUnpublished(limit: number): Promise<StoredEvent[]> {
      if (!outboxConfigured()) throw new Error("outbox: no DATABASE_URL");
      const prisma = await getPrisma();
      await ensure(prisma);
      const rows = await prisma.$queryRawUnsafe<
        Array<{ id: string; topic: string; payload: unknown; created_at: Date }>
      >(
        `SELECT "id", "topic", "payload", "created_at"
           FROM "event_outbox"
          WHERE "published_at" IS NULL
          ORDER BY "created_at" ASC
          LIMIT ${Math.max(1, Math.floor(limit))}`,
      );
      return (rows ?? []).map((r) => ({
        id: r.id,
        topic: r.topic,
        payload: r.payload,
        createdAt: r.created_at,
      }));
    },
    async markPublished(ids: string[]): Promise<void> {
      if (!ids.length) return;
      if (!outboxConfigured()) throw new Error("outbox: no DATABASE_URL");
      const prisma = await getPrisma();
      await ensure(prisma);
      await prisma.$executeRawUnsafe(
        `UPDATE "event_outbox" SET "published_at" = CURRENT_TIMESTAMP WHERE "id" = ANY($1::text[])`,
        ids,
      );
    },
  };
}

/** In-memory outbox for dev + tests (single process). Atomic with in-memory state. */
export class InMemoryOutboxStore implements OutboxStore {
  private queue: StoredEvent[] = [];

  async transact<T>(work: (ctx: OutboxContext) => Promise<T>): Promise<T> {
    const pending: StoredEvent[] = [];
    const emit: OutboxEmit = (topic, payload) =>
      pending.push({ id: randomUUID(), topic, payload, createdAt: new Date() });
    // If work throws, `pending` is discarded before it reaches the queue.
    const result = await work({ emit, tx: undefined });
    this.queue.push(...pending);
    return result;
  }

  async fetchUnpublished(limit: number): Promise<StoredEvent[]> {
    return this.queue.slice(0, Math.max(0, Math.floor(limit)));
  }

  async markPublished(ids: string[]): Promise<void> {
    const drop = new Set(ids);
    this.queue = this.queue.filter((e) => !drop.has(e.id));
  }
}

let memStore: InMemoryOutboxStore | undefined;

/** The active outbox: Postgres when configured, else a process-global in-memory store. */
export function outboxStore(): OutboxStore {
  if (outboxConfigured()) return pgOutboxStore();
  return (memStore ??= new InMemoryOutboxStore());
}

/** Convenience: run a unit of work with the active outbox. */
export function withOutbox<T>(work: (ctx: OutboxContext) => Promise<T>): Promise<T> {
  return outboxStore().transact(work);
}

export interface DrainResult {
  /** Events fetched this pass. */
  processed: number;
  /** Events whose handler succeeded and were marked published. */
  published: number;
  /** Events whose handler threw; left unpublished for the next pass. */
  failed: number;
}

/**
 * Drain one batch of unpublished events through `handler`, then mark only the
 * ones that succeeded as published. A handler that throws leaves its event
 * unpublished so the next pass retries it — delivery is therefore AT-LEAST-ONCE,
 * so handlers must be idempotent. Events are processed oldest-first; a single
 * failure does not block the rest of the batch.
 */
export async function drainOutbox(
  handler: (event: StoredEvent) => Promise<void>,
  opts?: { store?: OutboxStore; batchSize?: number },
): Promise<DrainResult> {
  const store = opts?.store ?? outboxStore();
  const batchSize = opts?.batchSize ?? 100;
  const events = await store.fetchUnpublished(batchSize);
  const published: string[] = [];
  let failed = 0;
  for (const event of events) {
    try {
      await handler(event);
      published.push(event.id);
    } catch {
      failed++; // leave unpublished → retried on the next drain
    }
  }
  if (published.length) await store.markPublished(published);
  return { processed: events.length, published: published.length, failed };
}

/**
 * Run `drainOutbox` on an interval until stopped. The next pass is scheduled only
 * after the current one settles, so passes never overlap. Returns `stop()`.
 */
export function startOutboxDrain(
  handler: (event: StoredEvent) => Promise<void>,
  opts?: {
    store?: OutboxStore;
    batchSize?: number;
    intervalMs?: number;
    onError?: (error: unknown) => void;
  },
): { stop: () => void } {
  const intervalMs = opts?.intervalMs ?? 2000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    if (stopped) return;
    try {
      await drainOutbox(handler, opts);
    } catch (error) {
      opts?.onError?.(error);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
