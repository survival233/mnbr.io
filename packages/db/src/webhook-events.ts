/**
 * Persistent webhook idempotency (Postgres). Survives restarts and is shared
 * across instances, unlike an in-memory set. Deploy-safe: if DATABASE_URL is
 * unset or the webhook_events table has not been migrated yet, this THROWS so
 * the caller can fall back to its in-memory dedupe — it never silently accepts
 * a duplicate, and a plain duplicate returns false rather than throwing.
 */
import { randomUUID } from "node:crypto";

type Prisma = import("@prisma/client").PrismaClient;

async function getPrisma(): Promise<Prisma> {
  const { prisma } = await import("./client");
  return prisma;
}

function dbConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/**
 * Self-provision the table (CREATE TABLE IF NOT EXISTS) so durable dedupe works
 * on the free tier without a Prisma migration / Shell. Mirrors the migration in
 * prisma/migrations/.../processed_webhooks. Best-effort: if it fails, the create
 * below still throws and the caller falls back to in-memory.
 */
let ensured = false;
async function ensureTable(prisma: Prisma): Promise<void> {
  if (ensured) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "processed_webhooks" (
      "id" TEXT NOT NULL,
      "provider" VARCHAR(32) NOT NULL,
      "event_id" VARCHAR(255) NOT NULL,
      "received_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "processed_webhooks_pkey" PRIMARY KEY ("id")
    )`);
  await prisma.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "processed_webhooks_provider_event" ON "processed_webhooks"("provider", "event_id")`,
  );
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "processed_webhooks_received_at_idx" ON "processed_webhooks"("received_at")`,
  );
  ensured = true;
}

let sincePrune = 0;

/**
 * Record a webhook event. Returns true if it is NEW (process it), false if it is
 * a duplicate. Throws when the store is unavailable (no DATABASE_URL, or the
 * table is missing) so the caller can fall back to in-memory dedupe.
 */
export async function rememberWebhookEvent(provider: string, eventId: string): Promise<boolean> {
  if (!eventId) return true;
  if (!dbConfigured()) throw new Error("webhook idempotency: no DATABASE_URL");
  const prisma = await getPrisma();
  await ensureTable(prisma); // self-provision so no migration/Shell is needed
  try {
    await prisma.processedWebhook.create({ data: { id: randomUUID(), provider, eventId } });
  } catch (e: any) {
    if (e?.code === "P2002") return false; // unique(provider, eventId) → duplicate
    throw e; // unexpected DB error → caller falls back to in-memory
  }
  // Opportunistically bound table growth.
  if (++sincePrune >= 200) {
    sincePrune = 0;
    const cutoff = new Date(Date.now() - 7 * 24 * 3600_000);
    void prisma.processedWebhook.deleteMany({ where: { receivedAt: { lt: cutoff } } }).catch(() => {});
  }
  return true;
}
