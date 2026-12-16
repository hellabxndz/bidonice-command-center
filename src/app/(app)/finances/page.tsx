import Link from "next/link";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { requirePage } from "@/lib/auth/server";
import { formatCents, marginBps, formatBps } from "@/lib/money";
import { financialReport, periodRange, type Breakdown, type DataScope } from "@/server/finance/reports";
import { Card, PageHeader, Stat, Table, Td, Flash, Input, Select, Button, Badge } from "@/components/ui";
import { addExpenseAction } from "./actions";

export const dynamic = "force-dynamic";
type Period = "day" | "week" | "month" | "year";

function BreakdownTable({ rows, label }: { rows: Breakdown[]; label: string }) {
  return (
    <Table head={[label, "Units", "Orders", "Revenue", "Est. profit", "Margin", "Realized"]} empty="No data in this period.">
      {rows.slice(0, 25).map((r) => (
        <tr key={r.key}>
          <Td className="max-w-[16rem] truncate">{r.label}</Td>
          <Td>{r.units}</Td>
          <Td>{r.orders}</Td>
          <Td className="num">{formatCents(r.revenue)}</Td>
          <Td className={`num ${r.estimatedProfit < 0 ? "text-bad" : ""}`}>{formatCents(r.estimatedProfit)}</Td>
          <Td className="num">{formatBps(marginBps(r.estimatedProfit, r.revenue))}</Td>
          <Td className="num text-silver-2">{formatCents(r.realizedProfit)}</Td>
        </tr>
      ))}
    </Table>
  );
}

export default async function FinancesPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string; period?: string; date?: string; scope?: string }> }) {
  await requirePage("finance.view");
  const sp = await searchParams;
  const period: Period = (["day", "week", "month", "year"] as const).find((p) => p === sp.period) ?? "month";
  const scope: DataScope = (["real", "simulated", "all"] as const).find((s) => s === sp.scope) ?? "real";
  const anchor = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? new Date(`${sp.date}T00:00:00Z`) : clock.now();
  const { from, to } = periodRange(period, anchor);
  const r = await financialReport(from, to, scope);
  const t = r.totals;
  const sessions = await prisma.liveSession.findMany({ orderBy: { createdAt: "desc" }, take: 20, select: { id: true, title: true } });
  const q = (o: Record<string, string>) => `/finances?${new URLSearchParams({ period, scope, date: anchor.toISOString().slice(0, 10), ...o })}`;
  const revenue = t.netProductRevenue + t.customerShipping;

  return (
    <>
      <PageHeader title="Finances" subtitle={`${from.toISOString().slice(0, 10)} → ${new Date(to.getTime() - 1).toISOString().slice(0, 10)} (UTC). Estimated profit uses configured fee rates; realized profit uses TikTok settlement data. Sales tax is excluded from revenue.`} />
      <Flash params={sp} />
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
        {(["day", "week", "month", "year"] as const).map((p) => <Link key={p} href={q({ period: p })} className={`rounded px-2 py-1 ${p === period ? "bg-paper text-ink" : "border hairline text-silver-2"}`}>{p}</Link>)}
        <span className="mx-2 text-mute">|</span>
        {(["real", "simulated", "all"] as const).map((s) => <Link key={s} href={q({ scope: s })} className={`rounded px-2 py-1 ${s === scope ? "bg-paper text-ink" : "border hairline text-silver-2"}`}>{s} data</Link>)}
        <form className="ml-auto flex gap-1"><input type="hidden" name="period" value={period} /><input type="hidden" name="scope" value={scope} /><input type="date" name="date" defaultValue={anchor.toISOString().slice(0, 10)} className="rounded border hairline bg-ink px-2 py-1" /><button className="underline">Go</button></form>
      </div>
      {scope !== "real" ? <p className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-2 text-xs text-warn">Includes simulated (DEMO/sandbox) data. Simulated sales are not real revenue.</p> : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Gross product sales" value={formatCents(t.grossProductSales)} hint={`${t.orders} orders · ${t.units} units`} />
        <Stat label="Net revenue (ex-tax)" value={formatCents(revenue)} hint={`seller discounts −${formatCents(t.sellerDiscounts)}; platform-funded ${formatCents(t.platformDiscounts)} not deducted`} />
        <Stat label="Estimated profit" value={formatCents(t.estimatedProfit)} tone={t.estimatedProfit < 0 ? "bad" : "ok"} hint={formatBps(marginBps(t.estimatedProfit, revenue))} />
        <Stat label="Realized profit" value={formatCents(t.realizedProfit)} hint={`${t.settledOrders}/${t.orders} orders settled`} />
        <Stat label="Net after expenses (est.)" value={formatCents(r.netEstimatedProfit)} tone={r.netEstimatedProfit < 0 ? "bad" : undefined} />
        <Stat label="Net after expenses (realized)" value={formatCents(r.netRealizedProfit)} />
        <Stat label="Pending payouts (est.)" value={formatCents(r.pendingPayouts.estimatedCents)} hint={`${r.pendingPayouts.unsettledOrders} shipped, unsettled · ${formatCents(r.pendingPayouts.statementsProcessingCents)} processing`} />
        <Stat label="Sales tax collected (excluded)" value={formatCents(t.taxExcluded)} tone="mute" />
      </div>
      {r.atRisk.orders ? <p className="mt-3 text-xs text-warn">{r.atRisk.orders} order(s) worth {formatCents(r.atRisk.revenueCents)} are on hold or need attention and are excluded from the totals until resolved.</p> : null}

      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <Card title="Cost breakdown" className="lg:col-span-2">
          <Table head={["Line", "Amount"]}>
            {[
              ["Product cost (landed)", t.productCost], ["Packaging", t.packagingCost], ["Supplier fulfillment & handling fees", t.supplierFees],
              ["Shipping labels", t.labelCost], ["  of which deducted in TikTok settlement", t.labelCostInSettlement], ["TikTok fees (estimated)", t.estPlatformFees],
              ["Refunds", t.refunds], ["Return shipping", t.returnShipping], ["Labels on cancelled orders", r.cancelledLabelCosts], ["Operating expenses incl. labor", r.expenseTotal],
            ].map(([k, v]) => <tr key={k as string}><Td className={String(k).startsWith("  ") ? "pl-6 text-mute" : ""}>{String(k).trim()}</Td><Td className="num">{formatCents(v as number)}</Td></tr>)}
            <tr><Td>Cancelled orders</Td><Td className="num">{t.cancelledOrders}</Td></tr>
          </Table>
        </Card>
        <Card title="Inventory value (owned, landed cost)">
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between"><dt className="text-silver-2">Available</dt><dd className="num">{formatCents(r.inventoryValue.availableCents)}</dd></div>
            <div className="flex justify-between"><dt className="text-silver-2">Reserved for orders</dt><dd className="num">{formatCents(r.inventoryValue.reservedCents)}</dd></div>
            <div className="flex justify-between"><dt className="text-silver-2">Inbound (approved POs)</dt><dd className="num">{formatCents(r.inventoryValue.inTransitCents)}</dd></div>
          </dl>
          <p className="mt-3 text-[11px] text-mute">Supplier catalog stock is never counted as BidOnIce inventory.</p>
          <h4 className="mt-4 mb-2 text-xs uppercase tracking-widest text-mute">Expenses this period</h4>
          <ul className="space-y-1 text-sm">{r.expenses.map((e) => <li key={e.category} className="flex justify-between"><span className="text-silver-2">{e.category}</span><span className="num">{formatCents(e.cents)}</span></li>)}</ul>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="By product (SKU)"><BreakdownTable rows={r.byProduct} label="SKU" /></Card>
        <Card title="By supplier"><BreakdownTable rows={r.bySupplier} label="Supplier" /></Card>
        <Card title="By LIVE session"><BreakdownTable rows={r.bySession} label="Session" /></Card>
        <Card title="By host"><BreakdownTable rows={r.byHost} label="Host" /></Card>
        <Card title="By day" className="lg:col-span-2"><BreakdownTable rows={r.byDay} label="Day" /></Card>
      </div>

      <Card title="Record an expense" className="mt-4">
        <form action={addExpenseAction} className="grid gap-2 sm:grid-cols-6 sm:items-end">
          <Select name="category" label="Category" options={["SOFTWARE", "PACKAGING", "IMPORT", "RETURN_SHIPPING", "MARKETING", "OTHER"].map((c) => ({ value: c, label: c.replace("_", " ") }))} />
          <Input name="amount" label="Amount $" required />
          <Input name="incurredOn" label="Date" type="date" required defaultValue={clock.now().toISOString().slice(0, 10)} />
          <Input name="description" label="Description" required />
          <Select name="liveSessionId" label="LIVE session (optional)" options={[{ value: "", label: "—" }, ...sessions.map((s) => ({ value: s.id, label: s.title }))]} />
          <Button>Add</Button>
        </form>
        <p className="mt-2 text-[11px] text-mute">Labor is computed from employee time entries × hourly rate. <Badge tone="mute">Owner only</Badge></p>
      </Card>
    </>
  );
}
