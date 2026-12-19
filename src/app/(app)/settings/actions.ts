"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { formAction, zBool, zCents, zId, zInt } from "@/lib/actions";
import { setAutomationMode } from "@/server/automation/control";
import { enqueue, retryDeadJob } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/runner";
import { scheduleTick } from "@/server/jobs/schedule";
import { ensureSandboxShop, generateSandboxOrders } from "@/server/demo/generator";
import { deleteCustomerData } from "@/server/maintenance/retention";
import { staleDropshipStockAlerts } from "@/server/inventory/dropship";

export const setModeAction = formAction("automation.manage", z.object({ mode: z.enum(["DEMO", "APPROVAL", "AUTOPILOT"]), confirm: z.string().optional() }), async (i, user) => {
  if (i.mode !== "DEMO" && i.confirm !== "LIVE") throw new Error('Type LIVE to confirm leaving DEMO mode. Real TikTok writes and paid labels become possible (with approvals).');
  await setAutomationMode(user.id, i.mode);
  return `Mode set to ${i.mode}.`;
}, { path: "/settings" });

export const saveLimitsAction = formAction("automation.manage", z.object({
  maxLabelCostPerPackage: zCents, maxDailyLabelSpend: zCents, maxPackagesPerHour: zInt.pipe(z.number().min(0).max(10000)), restockBudget: zCents,
  consolidationEnabled: zBool, finalizeAfterLiveMinutes: zInt.pipe(z.number().min(0).max(1440)), shipDeadlineSafetyHours: zInt.pipe(z.number().min(1).max(96)), supplierAckTimeoutMinutes: zInt.pipe(z.number().min(15).max(2880)),
  estReferralFeeBps: zInt.pipe(z.number().min(0).max(5000)), estTransactionFeeBps: zInt.pipe(z.number().min(0).max(5000)), lowMarginThresholdBps: zInt.pipe(z.number().min(0).max(10000)),
  dropshipMaxStockAgeHours: zInt.pipe(z.number().min(0).max(720)),
  minProfitPerOrder: zCents, estLabelCost: zCents, estFixedFeePerOrder: zCents,
  piiRetentionDays: zInt.pipe(z.number().min(7).max(3650)), labelRetentionDays: zInt.pipe(z.number().min(7).max(3650)), webhookRetentionDays: zInt.pipe(z.number().min(1).max(3650)),
}), async (i, user) => {
  const data = {
    maxLabelCostPerPackageCents: i.maxLabelCostPerPackage, maxDailyLabelSpendCents: i.maxDailyLabelSpend, maxPackagesPerHour: i.maxPackagesPerHour, restockBudgetCents: i.restockBudget,
    consolidationEnabled: i.consolidationEnabled, finalizeAfterLiveMinutes: i.finalizeAfterLiveMinutes, shipDeadlineSafetyHours: i.shipDeadlineSafetyHours, supplierAckTimeoutMinutes: i.supplierAckTimeoutMinutes,
    estReferralFeeBps: i.estReferralFeeBps, estTransactionFeeBps: i.estTransactionFeeBps, lowMarginThresholdBps: i.lowMarginThresholdBps,
    dropshipMaxStockAgeHours: i.dropshipMaxStockAgeHours,
    minProfitPerOrderCents: i.minProfitPerOrder, estLabelCostCents: i.estLabelCost, estFixedFeePerOrderCents: i.estFixedFeePerOrder,
    piiRetentionDays: i.piiRetentionDays, labelRetentionDays: i.labelRetentionDays, webhookRetentionDays: i.webhookRetentionDays,
  };
  const before = await prisma.automationSettings.findUniqueOrThrow({ where: { id: "singleton" } });
  await prisma.automationSettings.update({ where: { id: "singleton" }, data });
  await audit({ actorUserId: user.id, action: "settings.updated", metadata: data });
  if (before.dropshipMaxStockAgeHours !== i.dropshipMaxStockAgeHours) await staleDropshipStockAlerts();
  return "Settings saved.";
}, { path: "/settings" });

export const confirmE2eAction = formAction("automation.manage", z.object({ statement: z.string(), revoke: zBool }), async (i, user) => {
  if (i.revoke) {
    await prisma.automationSettings.update({ where: { id: "singleton" }, data: { e2eTestsConfirmedAt: null, e2eTestsConfirmedById: null } });
    await prisma.automationSettings.updateMany({ where: { id: "singleton", mode: "AUTOPILOT" }, data: { mode: "APPROVAL" } });
    await audit({ actorUserId: user.id, action: "settings.e2e_revoked" });
    return "End-to-end confirmation revoked.";
  }
  if (i.statement.trim() !== "I completed end-to-end testing with real accounts") throw new Error("Type the confirmation sentence exactly.");
  await prisma.automationSettings.update({ where: { id: "singleton" }, data: { e2eTestsConfirmedAt: clock.now(), e2eTestsConfirmedById: user.id } });
  await audit({ actorUserId: user.id, action: "settings.e2e_confirmed" });
  return "End-to-end testing confirmation recorded.";
}, { path: "/settings" });

export const auctionAccountAction = formAction("auction.confirm", z.object({ confirmAccount: zBool, auctionsEnabled: zBool }), async (i, user) => {
  if (i.auctionsEnabled && !i.confirmAccount) throw new Error("Confirm in TikTok Seller Center that your account is eligible for LIVE auctions before enabling them.");
  await prisma.automationSettings.update({ where: { id: "singleton" }, data: { auctionsEnabled: i.auctionsEnabled, auctionAccountEligibilityConfirmedAt: i.confirmAccount ? clock.now() : null, auctionAccountEligibilityConfirmedById: i.confirmAccount ? user.id : null } });
  await audit({ actorUserId: user.id, action: "settings.auction_account", metadata: i });
  return "Auction settings saved. Each product still needs its own category eligibility confirmation.";
}, { path: "/settings" });

const SHOP_JOBS = { capabilities: "tiktok.capabilities", products: "tiktok.products.sync", warehouses: "tiktok.warehouses.sync", inventory: "tiktok.inventory.push" } as const;
export const shopJobAction = formAction("integrations.manage", z.object({ shopId: zId, job: z.enum(["capabilities", "products", "warehouses", "inventory"]) }), async (i, user) => {
  await prisma.tikTokShop.findUniqueOrThrow({ where: { id: i.shopId } });
  await enqueue(SHOP_JOBS[i.job], { shopId: i.shopId }, { idempotencyKey: `${SHOP_JOBS[i.job]}:${i.shopId}`, priority: 20 });
  await audit({ actorUserId: user.id, action: `tiktok.${i.job}_requested`, entityType: "TikTokShop", entityId: i.shopId });
  await runJobs({ maxJobs: 5, budgetMs: 20_000 }).catch(() => undefined);
  return "Queued. Results appear below once the job finishes.";
}, { path: "/settings" });

export const retryJobAction = formAction("automation.manage", z.object({ id: zId }), async (i, user) => {
  await retryDeadJob(i.id);
  await audit({ actorUserId: user.id, action: "job.retried", entityType: "Job", entityId: i.id });
  return "Job re-queued.";
}, { path: "/settings" });

export const runJobsNowAction = formAction("automation.manage", z.object({}), async () => {
  await scheduleTick();
  const r = await runJobs({ maxJobs: 100, budgetMs: 25_000 });
  return `Processed ${JSON.stringify(r)}`;
}, { path: "/settings" });

export const sandboxShopAction = formAction("integrations.manage", z.object({}), async (_i, user) => {
  await ensureSandboxShop(user.id);
  return "Sandbox shop ready (simulated, never calls TikTok).";
}, { path: "/settings" });

export const sandboxOrdersAction = formAction("integrations.manage", z.object({ count: zInt.pipe(z.number().min(1).max(25)) }), async (i, user) => {
  const n = await generateSandboxOrders(user.id, i.count);
  return `${n} simulated order(s) created in the sandbox and ingested.`;
}, { path: "/settings" });

export const deleteCustomerDataAction = formAction("automation.manage", z.object({ tiktokOrderId: z.string().min(3).max(64) }), async (i, user) => {
  await deleteCustomerData(i.tiktokOrderId, user.id);
  return "Customer personal data for that order was deleted.";
}, { path: "/settings" });
