import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents } from "@/lib/money";
import { clock, DAY } from "@/lib/clock";
import { orderProfits } from "@/server/finance/reports";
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
            <Stat label="Revenue (24h)" value={formatCents(dayRows.reduce((a, r) => a + r.profit.netProductRevenue + r.profit.customerShipping, 0))} hint="Excl. sales tax" />
            <Stat label="Est. profit (24h)" value={formatCents(dayRows.reduce((a, r) => a + r.profit.estimatedProfit, 0))} hint="Estimate until settled" />
          </>
        ) : null}
        <Stat label="Shipping exceptions" value={pcount(["EXCEPTION", "DELAYED", "LOST"])} tone={pcount(["EXCEPTION", "DELAYED", "LOST"]) ? "warn" : "mute"} />
        <Stat label="In transit" value={pcount(["IN_TRANSIT"])} hint="Carrier-scanned" />
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card title="Needs attention">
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
        <Card title="Low inventory (owned)">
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
