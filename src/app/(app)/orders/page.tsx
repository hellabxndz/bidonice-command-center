import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { formatCents } from "@/lib/money";
import { Card, PageHeader, StatusBadge, Table, Td, fmtDate, SimBadge, Flash, buttonClass } from "@/components/ui";
import type { OrderInternalStatus } from "@/generated/prisma/enums";

export const dynamic = "force-dynamic";
const STATUSES: OrderInternalStatus[] = ["READY_TO_FULFILL", "IN_FULFILLMENT", "SHIPPED", "DELIVERED", "COMPLETED", "NEEDS_ATTENTION", "AWAITING_PAYMENT", "ON_HOLD", "CANCELLED"];

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ status?: string; q?: string; page?: string; ok?: string; error?: string }> }) {
  await requirePage("orders.view");
  const sp = await searchParams;
  const status = STATUSES.includes(sp.status as OrderInternalStatus) ? (sp.status as OrderInternalStatus) : undefined;
  const q = sp.q?.trim().slice(0, 64);
  const page = Math.max(1, Number(sp.page) || 1);
  const where = { ...(status ? { internalStatus: status } : {}), ...(q ? { OR: [{ tiktokOrderId: { contains: q } }, { lines: { some: { sku: { contains: q, mode: "insensitive" as const } } } }] } : {}) };
  const [orders, total, counts] = await Promise.all([
    prisma.order.findMany({ where, orderBy: { createdAt: "desc" }, take: 50, skip: (page - 1) * 50, include: { lines: { select: { sku: true, quantity: true, status: true } }, liveSession: { select: { title: true } } } }),
    prisma.order.count({ where }),
    prisma.order.groupBy({ by: ["internalStatus"], _count: true }),
  ]);
  return (
    <>
      <PageHeader title="Orders" subtitle="Every TikTok order, from the authoritative API. Fulfillment only starts when TikTok marks an order eligible." />
      <Flash params={sp} />
      <Card>
        <form className="mb-4 flex flex-wrap gap-2">
          <input name="q" defaultValue={q} placeholder="Order ID or SKU" className="min-w-0 flex-1 rounded-lg border hairline bg-ink px-3 py-2 text-sm" />
          <select name="status" defaultValue={status ?? ""} className="rounded-lg border hairline bg-ink px-3 py-2 text-sm">
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")} ({counts.find((c) => c.internalStatus === s)?._count ?? 0})</option>)}
          </select>
          <button className={buttonClass.ghost}>Filter</button>
        </form>
        <Table head={["Order", "Status", "TikTok", "Items", "Total paid", "LIVE", "Ship by", "Created"]} empty="No orders match.">
          {orders.map((o) => (
            <tr key={o.id}>
              <Td><Link href={`/orders/${o.id}`} className="font-mono text-xs underline">{o.tiktokOrderId}</Link> <SimBadge show={o.isSimulated} /></Td>
              <Td><StatusBadge status={o.internalStatus} />{o.needsAttentionReason ? <div className="mt-1 max-w-xs text-xs text-bad">{o.needsAttentionReason}</div> : null}</Td>
              <Td className="text-xs text-silver-2">{o.tiktokStatus}{o.isOnHold ? " · hold" : ""}</Td>
              <Td className="text-xs">{o.lines.filter((l) => l.status === "ACTIVE").map((l) => l.sku).join(", ") || "—"}</Td>
              <Td className="num">{formatCents(o.totalCents)}</Td>
              <Td className="text-xs">{o.liveSession?.title ?? "—"}</Td>
              <Td className="text-xs">{fmtDate(o.shipByDeadline)}</Td>
              <Td className="text-xs">{fmtDate(o.createdAt)}</Td>
            </tr>
          ))}
        </Table>
        <div className="mt-4 flex items-center justify-between text-xs text-silver-2">
          <span>{total} orders</span>
          <div className="flex gap-2">
            {page > 1 ? <Link className="underline" href={`?${new URLSearchParams({ ...(status ? { status } : {}), ...(q ? { q } : {}), page: String(page - 1) })}`}>Previous</Link> : null}
            {page * 50 < total ? <Link className="underline" href={`?${new URLSearchParams({ ...(status ? { status } : {}), ...(q ? { q } : {}), page: String(page + 1) })}`}>Next</Link> : null}
          </div>
        </div>
      </Card>
    </>
  );
}
