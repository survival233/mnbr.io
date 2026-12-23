/**
 * Race-safe self-provisioning for tables created on first use.
 *
 * `CREATE TABLE IF NOT EXISTS` is NOT safe when run concurrently: two sessions
 * can both see the table as missing, and the loser fails with a unique violation
 * (23505). A transaction-scoped advisory lock serialises the DDL across
 * processes; the shared promise avoids repeating it within one process.
 */
type Prisma = import("@prisma/client").PrismaClient;

const PROVISION_LOCK = 7_236_101; // arbitrary, shared by every provisioner

export function provisioner(statements: string[]): (prisma: Prisma) => Promise<void> {
  let ready: Promise<void> | undefined;
  return (prisma) =>
    (ready ??= prisma
      .$transaction([
        prisma.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${PROVISION_LOCK})`),
        ...statements.map((sql) => prisma.$executeRawUnsafe(sql)),
      ])
      .then(
        () => undefined,
        (error) => {
          ready = undefined; // let the next caller retry
          throw error;
        },
      ));
}
