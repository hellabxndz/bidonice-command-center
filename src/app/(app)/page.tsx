import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents } from "@/lib/money";
import { clock, DAY } from "@/lib/clock";
import { financialReport, orderProfits } from "@/server/finance/reports";
import { cashPosition } from "@/server/finance/cash";
import { skuPricing, supplierMetrics } from "@/server/finance/profitability";
import { getSettings } from "@/server/automation/settings";
import { autopilotReadiness } from "@/server/automation/readiness";
import { Card, PageHeader, Stat, StatusBadge, Table, Td, Flash, fmtDate, Badge } from "@/components/ui";
import { markNotificationsRead } from "./notifications-action";

export const dynamic = "force-dynamic";

export default async function Overview({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("overview.view");
  const sp = await searchParams;
  const since = new Date(clock.ms() - DAY);
  const realExists = (await prisma.order.count({ where: { isSimulated: false } })) > 0;
  const scope = realExists ? "real" : "simulated";
  const [statusCounts, attention, pkgCounts, notifications, approvals, lowStock] = await Promise.all([
    prisma.order.groupBy({ by: ["internalStatus"], where: { isSimulated: !realExists }, _count: true }),
    prisma.order.findMany({ where: { internalStatus: "NEEDS_ATTENTION" }, take: 8, orderBy: { createdAt: "desc" } }),
    prisma.package.groupBy({ by: ["status"], _count: true }),
    prisma.notification.findMany({ where: { audience: { has: user.role } }, orderBy: { createdAt: "desc" }, take: 15 }),
    user.role === "OWNER" ? prisma.approval.count({ where: { status: "PENDING" } }) : Promise.resolve(0),
    prisma.$queryRaw<{ sku: string; title: string; available: number }[]>`
      SELECT v."sku", v."title", COALESCE(SUM(b."onHand" - b."reserved"), 0)::int AS available
      FROM "ProductVariant" v LEFT JOIN "InventoryBalance" b ON b."variantId" = v."id"
      WHERE v."active" = true GROUP BY v."id" HAVING COALESCE(SUM(b."onHand" - b."reserved"), 0) <= MAX(v."lowStockThreshold") ORDER BY 3 ASC LIMIT 8`,
  ]);
  const showMoney = can(user.role, "finance.view");
  const day = showMoney ? await orderProfits(since, new Date(clock.ms() + 1), scope) : null;
  const dayRows = day?.rows.filter((r) => !["CANCELLED", "NEEDS_ATTENTION", "ON_HOLD"].includes(r.order.internalStatus)) ?? [];
  const settings = await getSettings();
  const month = showMoney ? await financialReport(new Date(clock.ms() - 30 * DAY), new Date(clock.ms() + 1), scope) : null;
  const cash = showMoney ? await cashPosition(scope) : null;
  const [readiness, deadJobs, failedWebhooks, paymentNeeded, pausedStock, syncFailing, suppliers, openAssignments, overdueAcks, problemPkgs] = await Promise.all([
    autopilotReadiness(),
    prisma.job.count({ where: { status: "DEAD" } }),
    prisma.webhookEvent.count({ where: { status: "FAILED" } }),
    prisma.notification.count({ where: { type: "supplier.payment_needed", readAt: null } }),
    prisma.notification.count({ where: { type: "dropship.stock_paused", readAt: null } }),
    prisma.supplier.count({ where: { stockFeedType: { not: null }, lastStockSyncOk: false } }),
    prisma.supplier.findMany({ where: { active: true }, select: { id: true, name: true, integrationStatus: true, stockFeedType: true, lastStockSyncOk: true }, orderBy: { name: "asc" } }),
    prisma.fulfillmentAssignment.groupBy({ by: ["supplierId"], where: { status: { in: ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED"] } }, _count: true }),
    prisma.fulfillmentAssignment.groupBy({ by: ["supplierId"], where: { status: "SENT", ackDueAt: { lt: clock.now() } }, _count: true }),
    prisma.package.groupBy({ by: ["supplierId"], where: { status: { in: ["EXCEPTION", "DELAYED", "LOST"] } }, _count: true }),
  ]);
  const metrics = await supplierMetrics();
  const belowMin = showMoney ? [...(await skuPricing()).values()].filter((p) => !p.startingBidOk || !p.listOk).length : 0;
  const by = (rows: Array<{ supplierId: string; _count: number }>, id: string) => rows.find((r) => r.supplierId === id)?._count ?? 0;
  const count = (s: string) => statusCounts.find((c) => c.internalStatus === s)?._count ?? 0;
  const pcount = (s: string[]) => pkgCounts.filter((c) => s.includes(c.status)).reduce((a, c) => a + c._count, 0);

  return (
    <>
      <PageHeader title="Overview" subtitle={realExists ? "Live business data" : "No real orders yet — showing simulated/demo data"} />
      <Flash params={sp} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Ready to fulfill" value={count("READY_TO_FULFILL")} hint="Paid, reserved, in consolidation window" />
        <Stat label="In fulfillment" value={count("IN_FULFILLMENT")} hint="Label / supplier in progress" />
        <Stat label="Needs attention" value={count("NEEDS_ATTENTION")} tone={count("NEEDS_ATTENTION") ? "bad" : "mute"} />
        <Stat label="Awaiting payment / hold" value={count("AWAITING_PAYMENT") + count("ON_HOLD")} tone="mute" hint="Never fulfilled until TikTok releases" />
        {showMoney ? (
          <>
            <Stat label="Sales (24h)" value={formatCents(dayRows.reduce((a, r) => a + r.profit.netProductRevenue + r.profit.customerShipping, 0))} hint={`${dayRows.length} orders · excl. sales tax`} />
            <Stat label="Est. profit (24h)" value={formatCents(dayRows.reduce((a, r) => a + r.profit.estimatedProfit, 0))} hint="Estimate until TikTok settles" />
            <Stat label="Actual profit (30d)" value={formatCents(month!.totals.realizedProfit)} hint={`${month!.totals.settledOrders} settled orders`} />
            <Stat label="TikTok payouts pending" value={formatCents(cash!.pendingPayoutCents)} hint={`Owed to suppliers ${formatCents(cash!.supplierOutstandingCents)}`} />
          </>
        ) : null}
        <Stat label="Shipping exceptions" value={pcount(["EXCEPTION", "DELAYED", "LOST"])} tone={pcount(["EXCEPTION", "DELAYED", "LOST"]) ? "warn" : "mute"} />
        <Stat label="In transit" value={pcount(["IN_TRANSIT"])} hint="Carrier-scanned" />
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <Card title="Needs your attention" className="lg:col-span-2">
          <ul className="space-y-2 text-sm">
            {[
              approvals > 0 ? { href: "/shipping#approvals", tone: "warn", text: `${approvals} approval(s) waiting for you` } : null,
              count("NEEDS_ATTENTION") > 0 ? { href: "/orders?status=NEEDS_ATTENTION", tone: "bad", text: `${count("NEEDS_ATTENTION")} order(s) cannot be fulfilled automatically` } : null,
              pcount(["EXCEPTION", "DELAYED", "LOST"]) > 0 ? { href: "/shipping?group=problems", tone: "bad", text: `${pcount(["EXCEPTION", "DELAYED", "LOST"])} package(s) with tracking or delivery problems` } : null,
              paymentNeeded > 0 ? { href: "/shipping", tone: "warn", text: `${paymentNeeded} supplier order(s) waiting for your payment` } : null,
              overdueAcks.reduce((t, r) => t + r._count, 0) > 0 ? { href: "/shipping?group=supplier", tone: "warn", text: `${overdueAcks.reduce((t, r) => t + r._count, 0)} supplier assignment(s) not acknowledged in time` } : null,
              pausedStock > 0 ? { href: "/inventory", tone: "warn", text: "Some dropship SKUs paused: supplier stock out of date" } : null,
              syncFailing > 0 ? { href: "/suppliers", tone: "warn", text: `${syncFailing} supplier inventory sync(s) failing` } : null,
              belowMin > 0 ? { href: "/finances", tone: "warn", text: `${belowMin} SKU(s) priced below your minimum profit` } : null,
              deadJobs + failedWebhooks > 0 ? { href: "/settings", tone: "bad", text: `${deadJobs} failed job(s), ${failedWebhooks} failed webhook(s)` } : null,
            ].filter(Boolean).map((x) => <li key={x!.text}><Link className="flex items-center gap-2 hover:underline" href={x!.href}><Badge tone={x!.tone as "warn" | "bad"}>{x!.tone === "bad" ? "Act" : "Check"}</Badge>{x!.text}</Link></li>)}
          </ul>
          {approvals + count("NEEDS_ATTENTION") + pcount(["EXCEPTION", "DELAYED", "LOST"]) + paymentNeeded + overdueAcks.reduce((t, r) => t + r._count, 0) + pausedStock + syncFailing + belowMin + deadJobs + failedWebhooks === 0 ? <p className="text-sm text-ok">Nothing needs you right now.</p> : null}
        </Card>
        <Card title="Automation">
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <dt className="text-silver-2">Mode</dt><dd><StatusBadge status={settings.mode} /></dd>
            <dt className="text-silver-2">Status</dt><dd>{settings.paused ? <Badge tone="bad">Paused</Badge> : <Badge tone="ok">Running</Badge>}</dd>
            <dt className="text-silver-2">Autopilot ready</dt><dd>{readiness.filter((c) => c.ok).length}/{readiness.length} checks</dd>
            <dt className="text-silver-2">Failed jobs</dt><dd className={deadJobs ? "text-bad" : ""}>{deadJobs}</dd>
          </dl>
          <Link href="/settings" className="mt-3 block text-xs underline">Automation settings</Link>
        </Card>
      </div>

      <Card title="Supplier performance" className="mt-6">
        <Table head={["Supplier", "Status", "Open orders", "Late to acknowledge", "Problem packages", "Inventory sync", "Score (90d)"]} empty="No suppliers yet.">
          {suppliers.map((sp2) => (
            <tr key={sp2.id}>
              <Td><Link className="underline" href={`/suppliers/${sp2.id}`}>{sp2.name}</Link></Td>
              <Td><StatusBadge status={sp2.integrationStatus} /></Td>
              <Td>{by(openAssignments, sp2.id)}</Td>
              <Td className={by(overdueAcks, sp2.id) ? "text-bad" : ""}>{by(overdueAcks, sp2.id)}</Td>
              <Td className={by(problemPkgs, sp2.id) ? "text-warn" : ""}>{by(problemPkgs, sp2.id)}</Td>
              <Td className="text-xs">{sp2.stockFeedType ? (sp2.lastStockSyncOk === false ? <span className="text-bad">failing</span> : "ok") : <span className="text-mute">manual</span>}</Td>
              <Td className="text-xs">{metrics.get(sp2.id)?.score ?? <span className="text-mute">no history</span>}</Td>
            </tr>
          ))}
        </Table>
      </Card>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card title="Orders needing attention">
          <Table head={["Order", "Reason", "Created"]} empty="No orders need attention.">
            {attention.map((o) => (
              <tr key={o.id}>
                <Td><Link className="underline" href={`/orders/${o.id}`}>{o.tiktokOrderId}</Link></Td>
                <Td className="text-bad">{o.needsAttentionReason}</Td>
                <Td>{fmtDate(o.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        </Card>
        <Card title="Low stock (owned and supplier)">
          <Table head={["SKU", "Product", "Available"]} empty="All SKUs above threshold.">
            {lowStock.map((l) => (
              <tr key={l.sku}><Td className="font-mono text-xs">{l.sku}</Td><Td>{l.title}</Td><Td className={l.available <= 0 ? "text-bad" : "text-warn"}>{l.available}</Td></tr>
            ))}
          </Table>
        </Card>
      </div>

      <div id="alerts" className="mt-6">
        <Card title="Alerts" actions={
          <div className="flex items-center gap-2">
            {approvals > 0 ? <Link href="/shipping#approvals"><Badge tone="warn">{approvals} pending approvals</Badge></Link> : null}
            <form action={markNotificationsRead}><button className="text-xs text-silver-2 underline">Mark all read</button></form>
          </div>
        }>
          <ul className="divide-y divide-line">
            {notifications.length === 0 ? <li className="py-4 text-sm text-mute">No alerts.</li> : null}
            {notifications.map((n) => (
              <li key={n.id} className={`flex flex-col gap-1 py-3 sm:flex-row sm:items-start sm:gap-3 ${n.readAt ? "opacity-60" : ""}`}>
                <StatusBadge status={n.severity} />
                <div className="min-w-0 flex-1">
                  <div className="text-sm">{n.title}</div>
                  <div className="whitespace-pre-line break-words text-xs text-silver-2">{n.body}</div>
                </div>
                <div className="text-xs text-mute">{fmtDate(n.createdAt)}</div>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}
