/** The scheduled release run is what pays a traveler after a dispute, so it must outlive the dispute. */
import { beforeEach, expect, it, vi } from "vitest";

const onReleaseScheduled = vi.hoisted(() => vi.fn());
vi.mock("@manebra/settlement/server", () => ({ onReleaseScheduled, reconcileEscrows: vi.fn() }));
vi.mock("@manebra/agents/matching", () => ({}));
vi.mock("../alerts/reclaim-alerts.js", () => ({}));
vi.mock("@manebra/db", () => ({ prisma: {} }));
vi.mock("./client.js", () => ({ inngest: { createFunction: (_config: unknown, handler: unknown) => handler } }));

import { escrowRelease } from "./functions.js";

const step = {
  sleepUntil: vi.fn(async () => {}),
  sleep: vi.fn(async (_id: string, _time: string) => {}),
  run: vi.fn((_id: string, fn: () => unknown) => fn()),
};
const run = () =>
  (escrowRelease as unknown as (ctx: unknown) => Promise<unknown>)({
    event: { data: { bidId: "bid-1", notBefore: 1_000 } },
    step,
  });

beforeEach(() => vi.clearAllMocks());

it.each(["released", "not_releasable"])("stops after one attempt when the bid is %s", async (outcome) => {
  onReleaseScheduled.mockResolvedValueOnce(outcome);
  expect(await run()).toEqual({ outcome });
  expect(step.sleepUntil).toHaveBeenCalledWith("dispute-window", new Date(1_000));
  expect(step.sleep).not.toHaveBeenCalled();
});

it("keeps checking while a dispute holds the payout, then pays", async () => {
  onReleaseScheduled.mockResolvedValueOnce("held").mockResolvedValueOnce("held").mockResolvedValueOnce("released");
  expect(await run()).toEqual({ outcome: "released" });
  expect(onReleaseScheduled.mock.calls).toEqual([["bid-1"], ["bid-1"], ["bid-1"]]);
  expect(step.sleep).toHaveBeenCalledTimes(2);
  // Inngest caches results by step id, so a repeated id could replay the old "held".
  const ids = step.run.mock.calls.map(([id]) => id);
  expect(new Set(ids).size).toBe(ids.length);
});
