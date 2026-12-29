/**
 * Self-provisioning key/value store (Postgres) for agent runtime state that must
 * survive restarts: conversation sessions and Relay routing. Keyed by
 * (namespace, key) with a JSONB value.
 *
 * Deploy-safe for the free tier: the table is created on first use with
 * CREATE TABLE IF NOT EXISTS (no Prisma migration / Shell needed). When
 * DATABASE_URL is unset the helpers throw/short-circuit so callers fall back to
 * their local-file store (dev + tests).
 */
type Prisma = import("@prisma/client").PrismaClient;

async function getPrisma(): Promise<Prisma> {
  const { prisma } = await import("./client");
  return prisma;
}

export function kvConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/** Postgres refuses a zero byte or half an emoji (text cut in the middle), which would lose the whole save. */
const toJson = (value: unknown) =>
  JSON.stringify(value ?? null, (_, v) => (typeof v === "string" ? v.replace(/\0/g, "").replace(/\p{Surrogate}/gu, "\ufffd") : v));

let ensured = false;
async function kvEnsure(): Promise<void> {
  if (ensured) return;
  const prisma = await getPrisma();
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "agent_kv" (
      "namespace" VARCHAR(64) NOT NULL,
      "key" VARCHAR(255) NOT NULL,
      "value" JSONB NOT NULL,
      "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "agent_kv_pkey" PRIMARY KEY ("namespace", "key")
    )`);
  ensured = true;
}

/** All (key, value) pairs in a namespace. Throws if DATABASE_URL is unset. */
export async function kvLoad(namespace: string): Promise<Array<{ key: string; value: any }>> {
  if (!kvConfigured()) throw new Error("agent-kv: no DATABASE_URL");
  await kvEnsure();
  const prisma = await getPrisma();
  const rows = await prisma.$queryRawUnsafe<Array<{ key: string; value: any }>>(
    `SELECT "key", "value" FROM "agent_kv" WHERE "namespace" = $1`,
    namespace,
  );
  return rows ?? [];
}

/** Upsert one key. Throws if DATABASE_URL is unset. */
export async function kvPut(namespace: string, key: string, value: unknown): Promise<void> {
  if (!kvConfigured()) throw new Error("agent-kv: no DATABASE_URL");
  await kvEnsure();
  const prisma = await getPrisma();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "agent_kv" ("namespace", "key", "value", "updated_at")
     VALUES ($1, $2, $3::jsonb, CURRENT_TIMESTAMP)
     ON CONFLICT ("namespace", "key")
     DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = CURRENT_TIMESTAMP`,
    namespace,
    key,
    toJson(value),
  );
}

/** Upsert many keys in one transaction. No-op on an empty list. */
export async function kvPutMany(
  namespace: string,
  entries: Array<{ key: string; value: unknown }>,
): Promise<void> {
  if (!entries.length) return;
  if (!kvConfigured()) throw new Error("agent-kv: no DATABASE_URL");
  await kvEnsure();
  const prisma = await getPrisma();
  await prisma.$transaction(
    entries.map((e) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO "agent_kv" ("namespace", "key", "value", "updated_at")
         VALUES ($1, $2, $3::jsonb, CURRENT_TIMESTAMP)
         ON CONFLICT ("namespace", "key")
         DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = CURRENT_TIMESTAMP`,
        namespace,
        e.key,
        toJson(e.value),
      ),
    ),
  );
}

/** Delete one key. Throws if DATABASE_URL is unset. */
export async function kvDelete(namespace: string, key: string): Promise<void> {
  if (!kvConfigured()) throw new Error("agent-kv: no DATABASE_URL");
  await kvEnsure();
  const prisma = await getPrisma();
  await prisma.$executeRawUnsafe(
    `DELETE FROM "agent_kv" WHERE "namespace" = $1 AND "key" = $2`,
    namespace,
    key,
  );
}
