import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents } from "@/lib/money";
import { decryptJson } from "@/lib/crypto";
import { audit } from "@/lib/audit";
import { Card, PageHeader, StatusBadge, Table, Td, fmtDate, SimBadge, Flash, Stat, buttonClass } from "@/components/ui";
import { resyncOrderAction } from "./actions";
import type { TtsRecipient } from "@/server/tiktok/types";

export const dynamic = "force-dynamic";

export default async function OrderDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ reveal?: string; ok?: string; error?: string }> }) {
  const user = await requirePage("orders.view");
  const { id } = await params;
  const sp = await searchParams;
  const order = await prisma.order.findUnique({
    where: { id },
    include: { lines: { include: { reservation: true, package: { include: { assignment: true } } } }, settlements: true, afterSaleCases: true, liveSession: true },
  });
  if (!order) notFound();
  const showCosts = can(user.role, "costs.view");
  let recipient: TtsRecipient | null = null;
  if (sp.reveal === "1" && can(user.role, "orders.customer_data")) {
    recipient = decryptJson<TtsRecipient>(order.recipientEnc);
    await audit({ actorUserId: user.id, action: "privacy.recipient_viewed", entityType: "Order", entityId: order.id });
  }
  const history = await prisma.auditLog.findMany({ where: { entityType: "Order", entityId: order.id }, orderBy: { createdAt: "asc" }, take: 50 });
  const pkgs = [...new Map(order.lines.filter((l) => l.package).map((l) => [l.package!.id, l.package!])).values()];

  return (
    <>
      <PageHeader title={`Order ${order.tiktokOrderId}`} subtitle={`${order.saleType.replace("_", " ")} · created ${fmtDate(order.createdAt)}${order.liveSession ? ` · LIVE: ${order.liveSession.title}` : ""}`} actions={
        <form action={resyncOrderAction}><input type="hidden" name="orderId" value={order.id} /><button className={buttonClass.ghost}>Re-sync from TikTok</button></form>
      } />
      <Flash params={sp} />
      <div className="mb-4 flex flex-wrap items-center gap-2"><StatusBadge status={order.internalStatus} /><span className="text-xs text-silver-2">TikTok: {order.tiktokStatus}{order.isOnHold ? " (on hold)" : ""}</span><SimBadge show={order.isSimulated} /></div>
      {order.needsAttentionReason ? <p className="mb-4 rounded-lg border border-bad/50 px-4 py-2 text-sm text-bad">{order.needsAttentionReason}</p> : null}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Products (original)" value={formatCents(order.originalProductCents)} />
        <Stat label="Seller discount" value={formatCents(order.sellerDiscountCents)} />
        <Stat label="Customer shipping" value={formatCents(order.shippingFeeCents)} />
        <Stat label="Sales tax (not revenue)" value={formatCents(order.taxCents)} tone="mute" />
        <Stat label="Buyer paid" value={formatCents(order.totalCents)} />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card title="Items" className="lg:col-span-2">
          <Table head={["SKU", "Product", "Price", ...(showCosts ? ["Unit cost"] : []), "Reservation", "Package"]}>
            {order.lines.map((l) => (
              <tr key={l.id} className={l.status !== "ACTIVE" ? "opacity-50" : ""}>
                <Td className="font-mono text-xs">{l.sku ?? "unmapped"}</Td>
                <Td>{l.productName}{l.status !== "ACTIVE" ? <span className="ml-2 text-xs text-mute">({l.status})</span> : null}</Td>
                <Td className="num">{formatCents(l.originalPriceCents - l.sellerDiscountCents)}</Td>
                {showCosts ? <Td className="num">{formatCents(l.unitCostCents)}</Td> : null}
                <Td>{l.reservation ? <StatusBadge status={l.reservation.status} /> : "—"}</Td>
                <Td>{l.package ? <Link className="underline" href={`/shipping?package=${l.package.id}`}><StatusBadge status={l.package.status} /></Link> : "—"}</Td>
              </tr>
            ))}
          </Table>
        </Card>
        <Card title="Customer">
          <p className="text-xs text-silver-2">Region: {order.recipientRegion ?? "—"} · Ship by {fmtDate(order.shipByDeadline)}</p>
          {can(user.role, "orders.customer_data") ? (
            recipient ? (
              <div className="mt-3 space-y-1 text-sm">
                <div>{recipient.name}</div><div>{recipient.address_line1}</div><div>{recipient.address_line2}</div><div>{recipient.postal_code}</div>
                <p className="pt-2 text-xs text-mute">This view was recorded in the audit log.</p>
              </div>
            ) : order.recipientEnc ? (
              <Link href="?reveal=1" className="mt-3 inline-block text-xs underline">Reveal shipping address (audited)</Link>
            ) : <p className="mt-3 text-xs text-mute">Address purged per retention policy.</p>
          ) : <p className="mt-3 text-xs text-mute">Customer details are restricted to the owner.</p>}
        </Card>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Packages & shipping">
          {pkgs.length === 0 ? <p className="text-sm text-mute">No package yet.</p> : pkgs.map((p) => (
            <div key={p.id} className="mb-3 rounded-lg border hairline p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2"><StatusBadge status={p.status} /><span className="text-xs text-silver-2">label: {p.labelState}</span><SimBadge show={p.isSimulated} /></div>
              <div className="mt-1 text-xs text-silver-2">Tracking {p.trackingNumber ?? "—"} · {p.shippingProvider ?? ""} · supplier {p.assignment?.status ?? "—"}</div>
              {p.exceptionReason ? <div className="mt-1 text-xs text-bad">{p.exceptionReason}</div> : null}
            </div>
          ))}
        </Card>
        <Card title="Settlement & after-sales">
          {order.settlements.length === 0 ? <p className="text-sm text-mute">Not settled by TikTok yet — profit shown elsewhere is an estimate.</p> : (
            <Table head={["Settled", "Revenue", "Fees", "Shipping", "Net"]}>
              {order.settlements.map((s) => (
                <tr key={s.id}><Td>{fmtDate(s.settledAt)}</Td><Td className="num">{formatCents(s.revenueCents)}</Td><Td className="num">{formatCents(s.referralFeeCents + s.transactionFeeCents + s.otherFeeCents)}</Td><Td className="num">{formatCents(s.shippingCostCents)}</Td><Td className="num">{formatCents(s.netSettlementCents)}</Td></tr>
              ))}
            </Table>
          )}
          {order.afterSaleCases.map((c) => (
            <div key={c.id} className="mt-3 rounded-lg border hairline p-3 text-sm">
              <div className="flex gap-2"><StatusBadge status={c.status} /><span>{c.type.replace(/_/g, " ")}</span></div>
              <div className="text-xs text-silver-2">{c.reason} · {formatCents(c.refundAmountCents)}</div>
            </div>
          ))}
        </Card>
      </div>
      <Card title="History" className="mt-4">
        <ol className="space-y-1 text-xs text-silver-2">
          {history.map((h) => <li key={h.id}><span className="text-mute">{fmtDate(h.createdAt)}</span> — {h.action} {h.metadata ? <code className="text-mute">{JSON.stringify(h.metadata)}</code> : null}</li>)}
        </ol>
      </Card>
    </>
  );
}
