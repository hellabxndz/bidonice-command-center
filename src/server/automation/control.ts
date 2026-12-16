import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { autopilotReadiness } from "./readiness";
import { getSettings } from "./settings";
import { notify } from "../notifications/notify";
import type { AutomationMode } from "@/generated/prisma/enums";

export async function emergencyPause(userId: string | null, reason: string) {
  await getSettings();
  await prisma.automationSettings.update({
    where: { id: "singleton" },
    data: { paused: true, pausedAt: clock.now(), pausedById: userId, pauseReason: reason.slice(0, 300) || "Emergency pause" },
  });
  await audit({ actorUserId: userId, action: "automation.paused", metadata: { reason } });
  await notify({ type: "automation.paused", severity: "CRITICAL", title: "Automation paused", body: `New label purchases and supplier dispatches are stopped. Pending orders are kept. Reason: ${reason}`, audience: ["OWNER", "MANAGER"] });
}

export async function resumeAutomation(userId: string) {
  await prisma.automationSettings.update({ where: { id: "singleton" }, data: { paused: false, pausedAt: null, pausedById: null, pauseReason: null } });
  // Parked jobs are retried promptly.
  await prisma.job.updateMany({ where: { status: "PENDING", lastError: { startsWith: "PARKED: Automation paused" } }, data: { runAt: clock.now() } });
  await audit({ actorUserId: userId, action: "automation.resumed" });
}

export async function setAutomationMode(userId: string, mode: AutomationMode) {
  if (mode === "AUTOPILOT") {
    const checks = await autopilotReadiness();
    const failing = checks.filter((c) => !c.ok);
    if (failing.length) throw new Error(`Autopilot prerequisites not met: ${failing.map((f) => f.label).join("; ")}`);
  }
  const before = await getSettings();
  await prisma.automationSettings.update({ where: { id: "singleton" }, data: { mode } });
  await audit({ actorUserId: userId, action: "automation.mode_changed", metadata: { from: before.mode, to: mode } });
}
