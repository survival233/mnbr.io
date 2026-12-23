import { describe, expect, it, vi } from "vitest";

vi.mock("@manebra/db", () => ({ prisma: {} }));
vi.mock("./attestor", () => ({}));
vi.mock("./escrow-tx", () => ({}));
vi.mock("./handover-seam", () => ({ DISPUTE_WINDOW_MS: 48 * 3600_000, UNRESOLVED_DISPUTE: {} }));

import { classifyReclaimRisk } from "./reclaim-risks.js";

const HOUR = 3600_000;
const now = Date.UTC(2027, 0, 10);
const inHours = (h: number) => now + h * HOUR;
const risk = (hoursLeft: number, bid: Partial<Parameters<typeof classifyReclaimRisk>[0]> = {}) =>
  classifyReclaimRisk({ status: "in_transit", deliveredAt: null, disputed: false, ...bid }, inHours(hoursLeft), now);
const delivered = (hoursAgo: number) => ({ status: "delivered", deliveredAt: new Date(inHours(-hoursAgo)) });

describe("classifyReclaimRisk", () => {
  it.each([[73, null], [72, "72h"], [25, "72h"], [24, "24h"], [1, "24h"], [0, "passed"], [-5, "passed"]])(
    "%i hours left -> %s",
    (hours, stage) => expect(risk(hours)?.stage ?? null).toBe(stage),
  );
  it("puts a dispute first, whether on the bid or as a row", () => {
    expect(risk(50, { ...delivered(100), disputed: true })?.reason).toBe("disputed");
    expect(risk(50, { status: "disputed", deliveredAt: new Date(now) })?.reason).toBe("disputed");
  });
  it("stays quiet when the payout is due safely before the deadline", () => {
    expect(risk(60, delivered(10))).toBeNull(); // due in 38h
  });
  it("warns when the dispute window ends after the deadline, or within an hour of it", () => {
    expect(risk(30, delivered(10))?.reason).toBe("in_window"); // due in 38h
    expect(risk(38.5, delivered(10))?.reason).toBe("in_window");
  });
  it("warns when the payout should already have happened", () => {
    expect(risk(60, delivered(50))?.reason).toBe("payout_overdue");
    expect(risk(60, delivered(48.5))).toBeNull(); // give the release job its hour
  });
});
