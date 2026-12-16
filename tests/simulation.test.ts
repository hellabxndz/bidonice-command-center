import { beforeAll, describe, expect, it } from "vitest";
import { runLiveSimulation, type SimReport } from "@/server/simulation/live-sim";
import { resetDb } from "./helpers";

/** SIMULATION against the sandbox gateway — not a live production test. */
describe("SIMULATED 12-hour LIVE with 240 sales", () => {
  let report: SimReport;
  beforeAll(async () => {
    await resetDb();
    report = await runLiveSimulation({ seed: 24012 });
  }, 600_000);

  it("processes 240 sales from many buyers", () => {
    expect(report.sales).toBe(240);
    expect(report.orders).toBeGreaterThan(150);
    expect(report.simulated).toBe(true);
  });

  it("injected the required failure scenarios", () => {
    expect(report.injected.UNPAID_NEVER_PAID).toBeGreaterThan(0);
    expect(report.injected.BUYER_CANCEL).toBeGreaterThan(0);
    expect(report.injected.duplicateWebhooks).toBeGreaterThan(0);
    expect(report.injected.stalledShipments + report.injected.neverPickedUp).toBeGreaterThan(0);
    expect(report.outcomes.NEEDS_ATTENTION ?? 0).toBeGreaterThan(0);
  });

  it("passes every invariant", () => {
    const failed = report.checks.filter((c) => !c.pass);
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
  });

  it("consolidates repeat buyers into multi-item packages", () => {
    expect(report.outcomes.consolidatedMultiItemPackages).toBeGreaterThan(5);
    expect(report.outcomes.labelsPurchased).toBeLessThan(report.orders);
  });
});
