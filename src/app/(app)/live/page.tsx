import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents, marginBps, formatBps } from "@/lib/money";
import { getSettings } from "@/server/automation/settings";
import { liveMetrics } from "@/server/live/sessions";
import { canAuction } from "@/server/products/auction-policy";
import { Card, PageHeader, Stat, Table, Td, Flash, Input, Select, Button, Badge, StatusBadge, Unavailable, SimBadge, fmtDate } from "@/components/ui";
import { ConfirmButton } from "@/components/confirm-button";
import { TimeClock } from "@/components/time-clock";
import { endLiveAction, recordActivityAction, startLiveAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function LivePage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string; q?: string; session?: string }> }) {
  const user = await requirePage("live.view");
  const sp = await searchParams;
  const settings = await getSettings();
  const showMargin = can(user.role, "margin.view");
  const manage = can(user.role, "live.manage");
  const current = sp.session
    ? await prisma.liveSession.findUnique({ where: { id: sp.session } })
    : (await prisma.liveSession.findFirst({ where: { status: "LIVE" } })) ?? (await prisma.liveSession.findFirst({ orderBy: { startedAt: "desc" }, where: { startedAt: { not: null } } }));
  const metrics = current ? await liveMetrics(current.id) : null;
  const recentSessions = await prisma.liveSession.findMany({ orderBy: { createdAt: "desc" }, take: 8, select: { id: true, title: true, status: true, startedAt: true, isSimulated: true } });
  const hosts = manage ? await prisma.user.findMany({ where: { active: true, role: { in: ["OWNER", "MANAGER", "LIVE_HOST"] } }, select: { id: true, name: true } }) : [];
  const activity = current ? await prisma.liveActivity.findMany({ where: { liveSessionId: current.id }, orderBy: { createdAt: "desc" }, take: 30 }) : [];
  const recentOrders = current ? await prisma.order.findMany({ where: { liveSessionId: current.id }, orderBy: { createdAt: "desc" }, take: 15, include: { lines: { select: { sku: true, productName: true, quantity: true } } } }) : [];

  const q = sp.q?.trim().slice(0, 64);
  const results = q
    ? await prisma.productVariant.findMany({
        where: { active: true, OR: [{ sku: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }, { product: { name: { contains: q, mode: "insensitive" } } }] },
        include: { product: { include: { variants: { select: { stoneType: true } } } }, balances: true },
        take: 12,
      })
    : [];

  return (
    <>
      <PageHeader title="LIVE Command Center" subtitle="Real figures from orders TikTok reports through the official API. Anything without an authorized source is shown as unavailable." actions={can(user.role, "time.clock") ? <TimeClock userId={user.id} back="/live" /> : null} />
      <Flash params={sp} />

      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        <Card title={current ? current.title : "No session"} className="lg:col-span-2" actions={current ? <div className="flex items-center gap-2"><StatusBadge status={current.status} /><SimBadge show={current.isSimulated} /></div> : null}>
          {metrics ? (
            <>
              <p className="mb-3 text-xs text-mute">Host: {metrics.session.host?.name ?? "—"} · Started {fmtDate(metrics.session.startedAt)}{metrics.session.endedAt ? ` · Ended ${fmtDate(metrics.session.endedAt)}` : ""}</p>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Stat label="Paid sales" value={formatCents(metrics.totalSalesCents)} hint="before tax, after seller discounts" />
                <Stat label="Units sold" value={metrics.unitsSold} />
                <Stat label="Orders" value={metrics.orders} hint={`${metrics.unpaid} unpaid · ${metrics.cancelled} cancelled`} />
                <Stat label="Avg selling price" value={formatCents(metrics.avgSellingPriceCents)} />
                {showMargin && can(user.role, "finance.view") ? <Stat label="Gross margin (product)" value={formatCents(metrics.grossMarginCents)} hint="before fees & shipping" /> : null}
                <Stat label="Awaiting fulfillment" value={metrics.awaitingFulfillment} />
                <Stat label="Consolidated packages" value={metrics.consolidation.multiItemPackages} hint={`${metrics.consolidation.openPackages} open`} />
                <Stat label="Fulfillment issues" value={metrics.fulfillmentErrors + metrics.needsAttention} tone={metrics.fulfillmentErrors + metrics.needsAttention ? "bad" : "ok"} />
              </div>
              <div className="mt-4 grid gap-2 sm:grid-cols-3">
                {metrics.unavailable.map((u) => <Unavailable key={u} label={u} reason="No authorized data source connected" />)}
              </div>
              {manage && current?.status === "LIVE" ? (
                <form action={endLiveAction} className="mt-4">
                  <input type="hidden" name="id" value={current.id} />
                  <ConfirmButton message="End this LIVE session? Packages will finalize after the consolidation window." variant="danger">End LIVE session</ConfirmButton>
                </form>
              ) : null}
            </>
          ) : <p className="text-sm text-silver-2">No LIVE session yet.</p>}
        </Card>
        <Card title="Sessions">
          {manage && current?.status !== "LIVE" ? (
            <form action={startLiveAction} className="mb-4 space-y-2">
              <Input name="title" label="Session title" required placeholder="Friday Night Ice" />
              <Select name="hostUserId" label="Host" options={hosts.map((h) => ({ value: h.id, label: h.name }))} defaultValue={user.id} />
              <Button>Start LIVE session</Button>
            </form>
          ) : null}
          <ul className="space-y-1 text-sm">
            {recentSessions.map((s) => <li key={s.id}><a className={`underline-offset-2 hover:underline ${s.id === current?.id ? "text-paper" : "text-silver-2"}`} href={`/live?session=${s.id}`}>{s.title}</a> <span className="text-xs text-mute">{s.status} {fmtDate(s.startedAt)}</span> {s.isSimulated ? <SimBadge show /> : null}</li>)}
          </ul>
        </Card>
      </div>

      <Card title="Product lookup">
        <form className="mb-4 flex gap-2"><input name="q" defaultValue={q} placeholder="SKU, product or variant name" autoFocus className="w-full rounded-lg border hairline bg-ink px-3 py-2 text-sm" />{current ? <input type="hidden" name="session" value={current.id} /> : null}<Button variant="ghost">Search</Button></form>
        <div className="grid gap-3 md:grid-cols-2">
          {results.map((v) => {
            const avail = v.balances.reduce((a, b) => a + b.onHand - b.reserved, 0);
            const landed = v.wholesaleCostCents + v.importCostCents + v.packagingCostCents;
            const m = marginBps(v.listPriceCents - landed - Math.round((v.listPriceCents * settings.estReferralFeeBps) / 10000), v.listPriceCents);
            const gate = canAuction(v.product, settings);
            const img = v.imageUrl ?? v.product.imageUrl;
            return (
              <div key={v.id} className="flex gap-3 rounded-xl border hairline p-3">
                {img ? <img src={img} alt="" className="h-24 w-24 flex-none rounded-lg object-cover" /> : <div className="flex h-24 w-24 flex-none items-center justify-center rounded-lg bg-ink-3 text-[10px] text-mute">no image</div>}
                <div className="min-w-0 flex-1 text-sm">
                  <div className="font-mono text-xs text-silver-2">{v.sku}</div>
                  <div className="font-medium">{v.product.name} — {v.title}</div>
                  <div className="text-xs text-silver-2">{[v.widthMm ? `${v.widthMm}mm` : null, v.lengthIn ? `${v.lengthIn}in` : null, v.finish, v.material ?? v.product.material, v.stoneType ?? v.product.stoneType].filter(Boolean).join(" · ")}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    <Badge tone={avail > v.lowStockThreshold ? "ok" : avail > 0 ? "warn" : "bad"}>{avail} available</Badge>
                    <Badge>Min {formatCents(v.minSellPriceCents)}</Badge>
                    <Badge tone="mute">List {formatCents(v.listPriceCents)}</Badge>
                    {showMargin ? <Badge tone={m !== null && m < settings.lowMarginThresholdBps ? "warn" : "ok"}>Est. margin {formatBps(m)}</Badge> : null}
                    <Badge tone="ok">Fixed-price OK</Badge>
                    {gate.allowed ? <Badge tone="ok">Auction eligible</Badge> : <Badge tone="mute">No auction</Badge>}
                  </div>
                  {v.product.description ? <p className="mt-1 text-xs text-silver-2">{v.product.description}</p> : null}
                  {v.product.sellingInstructions ? <p className="mt-1 text-xs text-silver">Say: {v.product.sellingInstructions}</p> : null}
                  {!gate.allowed ? <p className="mt-1 text-[11px] text-mute">{gate.reasons[0]}</p> : null}
                </div>
              </div>
            );
          })}
          {q && results.length === 0 ? <p className="text-sm text-mute">No matching active SKUs.</p> : null}
        </div>
      </Card>

      {current ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card title="Orders this session (from TikTok)">
            <Table head={["Time", "Order", "Items", "Status"]} empty="No orders yet.">
              {recentOrders.map((o) => (
                <tr key={o.id}>
                  <Td className="text-xs">{fmtDate(o.createdAt)}</Td>
                  <Td className="font-mono text-xs">{o.tiktokOrderId} <SimBadge show={o.isSimulated} /></Td>
                  <Td className="text-xs">{o.lines.map((l) => `${l.quantity}× ${l.sku ?? l.productName}`).join(", ")}</Td>
                  <Td><StatusBadge status={o.internalStatus} /></Td>
                </tr>
              ))}
            </Table>
          </Card>
          <Card title="Session log">
            {current.status === "LIVE" && can(user.role, "live.record") ? (
              <form action={recordActivityAction} className="mb-3 grid gap-2 sm:grid-cols-4 sm:items-end">
                <input type="hidden" name="sessionId" value={current.id} />
                <Select name="kind" label="Type" options={[{ value: "PRODUCT_SHOWN", label: "Product shown" }, { value: "NOTE", label: "Note" }, { value: "ISSUE", label: "Issue" }]} />
                <Input name="sku" label="SKU" />
                <Input name="note" label="Note" required />
                <Button variant="ghost">Log</Button>
              </form>
            ) : null}
            <ul className="space-y-1 text-sm">
              {activity.map((a) => <li key={a.id}><span className="text-xs text-mute">{fmtDate(a.createdAt)}</span> <Badge tone={a.kind === "ISSUE" ? "bad" : "mute"}>{a.kind.replace("_", " ")}</Badge> {a.sku ? <span className="font-mono text-xs">{a.sku}</span> : null} {a.note}</li>)}
              {activity.length === 0 ? <li className="text-mute">Nothing logged.</li> : null}
            </ul>
          </Card>
        </div>
      ) : null}
    </>
  );
}
