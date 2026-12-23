/** Deadline alerts against real Postgres and the real contract. Email is faked. See integration-harness.ts to run. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { integrationEnabled, setupIntegration, usdcAbi, WALLET_SEED } from "../server/routers/integration-harness.js";

const HOUR = 3600_000;

describe.skipIf(!integrationEnabled)("reclaim deadline alerts", () => {
  let env: Awaited<ReturnType<typeof setupIntegration>>;
  let sendReclaimAlerts: (now?: number) => Promise<{ alerted: number }>;
  let bidId: string;
  let deadline: number;
  const mail = vi.fn(async (_url: string, _init: any) => new Response("{}", { status: 200 }));
  const emails = () => mail.mock.calls.map(([, init]) => JSON.parse(init.body));

  beforeAll(async () => {
    env = await setupIntegration();
    ({ sendReclaimAlerts } = await import("./reclaim-alerts.js"));
  });
  beforeEach(async () => {
    const { db, server } = env;
    // Only this test's bid may be in play: other files leave escrows from older contracts behind.
    await db.prisma.bid.updateMany({ where: { escrowState: { in: ["funded", "refunded"] } }, data: { escrowState: "none" } });
    const ctx = { prisma: db.prisma, userId: env.shopperId };
    bidId = await env.newBid();
    await (await import("../server/routers/bids.js")).bidsRouter.createCaller(ctx).accept({ bidId });
    const shopper = (await server.localWalletProvider(WALLET_SEED).getOrCreateWallet(env.shopperId, "shopper_agent")).address;
    const hash = await server.operatorClient.writeContract({
      address: env.usdc, abi: usdcAbi, functionName: "mint", args: [shopper, 132_000_000n],
    });
    await server.settlementPublicClient.waitForTransactionReceipt({ hash });
    await (await import("../server/routers/settlement.js")).settlementRouter.createCaller(ctx).fundBid({ bidId });
    const { risks } = await server.findReclaimRisks(Date.now() + 365 * 24 * HOUR);
    deadline = risks.find((r) => r.bidId === bidId)!.deadline!.getTime();
    vi.stubGlobal("fetch", ((url: any, init: any) =>
      String(url).includes("api.resend.com") ? mail(url, init) : realFetch(url, init)) as typeof fetch);
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubEnv("ALERT_EMAIL_FROM", "alerts@example.test");
    vi.stubEnv("ALERT_EMAIL_TO", "a@example.test, b@example.test");
    mail.mockClear();
  });
  const realFetch = globalThis.fetch;
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(() => env.db.prisma.$disconnect());

  it("reads the 14-day deadline from the contract", () => {
    expect(Math.abs(deadline - Date.now() - 14 * 24 * HOUR)).toBeLessThan(HOUR);
  });

  it("is quiet early, then emails once per stage", async () => {
    expect(await sendReclaimAlerts(deadline - 73 * HOUR)).toEqual({ alerted: 0 });
    expect(mail).not.toHaveBeenCalled();
    expect(await sendReclaimAlerts(deadline - 71 * HOUR)).toEqual({ alerted: 1 });
    expect(await sendReclaimAlerts(deadline - 70 * HOUR)).toEqual({ alerted: 0 });
    expect(await sendReclaimAlerts(deadline - 23 * HOUR)).toEqual({ alerted: 1 });
    expect(await sendReclaimAlerts(deadline + HOUR)).toEqual({ alerted: 1 });
    expect(await sendReclaimAlerts(deadline + 2 * HOUR)).toEqual({ alerted: 0 });
    expect(emails()).toHaveLength(3);
    expect(emails()[0]).toMatchObject({ from: "alerts@example.test", to: ["a@example.test", "b@example.test"] });
    expect(emails()[0].text).toContain(bidId);
    expect(emails()[2].text).toContain("DEADLINE PASSED");
  });

  it("reports a dispute opened before delivery, and again if that is new since the last email", async () => {
    await sendReclaimAlerts(deadline - 71 * HOUR);
    await env.db.prisma.dispute.create({ data: { bidId, openedBy: env.shopperId, reason: "no_show" } });
    expect(await sendReclaimAlerts(deadline - 70 * HOUR)).toEqual({ alerted: 1 });
    expect(emails()[1].text).toContain("dispute is unresolved");
  });

  it("tries again after a failed send, with the same key and text", async () => {
    mail.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(sendReclaimAlerts(deadline - 71 * HOUR)).rejects.toThrow(/not accepted \(503\)/);
    expect(await sendReclaimAlerts(deadline - 70 * HOUR)).toEqual({ alerted: 1 });
    const [first, second] = mail.mock.calls.map(([, init]) => init);
    expect(second.body).toBe(first.body);
    expect(second.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
  });

  it("fails loudly when there is something to report but email is not set up", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(sendReclaimAlerts(deadline - 71 * HOUR)).rejects.toThrow(/not configured/);
  });

  it("reports an escrow that was returned without our refund", async () => {
    await env.db.prisma.bid.update({ where: { id: bidId }, data: { escrowState: "refunded" } });
    expect(await sendReclaimAlerts()).toEqual({ alerted: 1 });
    expect(emails()[0].text).toContain("ALREADY RETURNED TO SHOPPER");
  });

  it("says so when an escrow cannot be read, and still reports the others", async () => {
    const other = await env.newBid();
    await env.db.prisma.bid.update({ where: { id: other }, data: { escrowState: "funded", escrowId: `0x${other.replace(/-/g, "")}` } });
    await expect(sendReclaimAlerts(deadline - 71 * HOUR)).rejects.toThrow(other); // malformed id: the read fails
    expect(emails()).toHaveLength(1);
    expect(emails()[0].text).toContain(bidId);
  });
});
