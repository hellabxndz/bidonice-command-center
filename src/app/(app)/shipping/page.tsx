import Link from "next/link";
import { prisma } from "@/lib/db";
import { clock, HOUR } from "@/lib/clock";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents } from "@/lib/money";
import type { PackageStatus } from "@/generated/prisma/enums";
import { Card, PageHeader, StatusBadge, Table, Td, Flash, Badge, SimBadge, Stat, fmtDate, buttonClass } from "@/components/ui";
import { decideApprovalAction, decideCaseAction, refreshTrackingAction, requeueAction, simulateScanAction, verifyLabelAction } from "./actions";

export const dynamic = "force-dynamic";

const GROUPS: Record<string, PackageStatus[]> = {
  queue: ["OPEN", "FINALIZED", "LABEL_PENDING_APPROVAL"],
  supplier: ["LABEL_PURCHASED", "SUPPLIER_NOTIFIED", "SUPPLIER_ACKNOWLEDGED", "PACKING", "PACKED", "AWAITING_COLLECTION"],
  transit: ["IN_TRANSIT", "DELAYED"],
  done: ["DELIVERED", "RETURNED", "CANCELLED"],
  problems: ["EXCEPTION", "LOST", "DELAYED"],
};

export default async function ShippingPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string; group?: string; package?: string }> }) {
  const user = await requirePage("shipping.view");
  const sp = await searchParams;
  const group = sp.group && GROUPS[sp.group] ? sp.group : "queue";
  const owner = can(user.role, "approvals.decide");
  const now = clock.now();

  const [approvals, counts, packages, verify, atRisk, cases] = await Promise.all([
    prisma.approval.findMany({ where: { status: "PENDING" }, orderBy: { requestedAt: "asc" }, take: 100 }),
    prisma.package.groupBy({ by: ["status"], _count: true }),
    prisma.package.findMany({
      where: { status: { in: GROUPS[group] } },
      include: { supplier: { select: { name: true } }, warehouse: { select: { city: true, state: true } }, _count: { select: { lines: { where: { status: "ACTIVE" } } } }, assignment: { select: { status: true } } },
      orderBy: [{ shipByDeadline: "asc" }, { createdAt: "asc" }],
      take: 200,
    }),
    prisma.package.findMany({ where: { labelState: { in: ["NEEDS_VERIFICATION", "IN_FLIGHT"] } }, take: 50 }),
    prisma.package.count({ where: { status: { in: [...GROUPS.queue, ...GROUPS.supplier] }, shipByDeadline: { lt: new Date(now.getTime() + 24 * HOUR) } } }),
    prisma.afterSaleCase.findMany({ where: { requiresOwnerDecision: true }, include: { order: { select: { tiktokOrderId: true } } }, orderBy: { createdAt: "asc" }, take: 50 }),
  ]);
  const detail = sp.package && /^[a-z0-9]+$/i.test(sp.package)
    ? await prisma.package.findUnique({ where: { id: sp.package }, include: { lines: { include: { order: { select: { id: true, tiktokOrderId: true } } } }, trackingEvents: { orderBy: { occurredAt: "asc" } }, labelAttempts: { orderBy: { attemptNumber: "asc" } }, supplier: { select: { name: true } }, assignment: { include: { issues: true, evidence: true } } } })
    : null;
  const count = (s: PackageStatus[]) => counts.filter((c) => s.includes(c.status)).reduce((a, c) => a + c._count, 0);

  return (
    <>
      <PageHeader title="Shipping" subtitle="Labels are purchased through TikTok Shipping after consolidation. A package counts as shipped only after a real carrier scan." />
      <Flash params={sp} />
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Awaiting label" value={count(GROUPS.queue)} />
        <Stat label="At supplier" value={count(GROUPS.supplier)} />
        <Stat label="In transit" value={count(["IN_TRANSIT"])} />
        <Stat label="Ship-by < 24h" value={atRisk} tone={atRisk ? "warn" : "ok"} />
        <Stat label="Problems" value={count(["EXCEPTION", "LOST", "DELAYED"])} tone={count(["EXCEPTION", "LOST", "DELAYED"]) ? "bad" : "ok"} />
      </div>

      {detail ? (
        <Card title={`Package ${detail.id.slice(-8)}`} className="mb-4" actions={<div className="flex gap-2"><StatusBadge status={detail.status} /><StatusBadge status={detail.labelState} /><SimBadge show={detail.isSimulated} /></div>}>
          <div className="grid gap-4 md:grid-cols-3 text-sm">
            <div>
              <h4 className="mb-1 text-xs uppercase tracking-widest text-mute">Contents</h4>
              <ul className="space-y-1">{detail.lines.map((l) => <li key={l.id} className={l.status !== "ACTIVE" ? "text-mute line-through" : ""}>{l.quantity}× <span className="font-mono text-xs">{l.sku ?? l.productName}</span> — <Link className="underline" href={`/orders/${l.order.id}`}>{l.order.tiktokOrderId}</Link></li>)}</ul>
              <p className="mt-2 text-xs text-mute">{detail.supplier.name} · ship by {fmtDate(detail.shipByDeadline)}</p>
              {detail.exceptionReason ? <p className="mt-1 text-xs text-bad">{detail.exceptionReason}</p> : null}
            </div>
            <div>
              <h4 className="mb-1 text-xs uppercase tracking-widest text-mute">Label attempts</h4>
              <ul className="space-y-1 text-xs">{detail.labelAttempts.map((a) => <li key={a.id}>#{a.attemptNumber} {a.state}{a.simulated ? " (simulated)" : ""} {a.costCents != null ? formatCents(a.costCents) : ""} {a.error ? <span className="text-bad">{a.error}</span> : null}</li>)}{detail.labelAttempts.length === 0 ? <li className="text-mute">None.</li> : null}</ul>
              <h4 className="mt-3 mb-1 text-xs uppercase tracking-widest text-mute">Carrier tracking</h4>
              <ul className="space-y-1 text-xs">{detail.trackingEvents.map((t) => <li key={t.id}>{fmtDate(t.occurredAt)} <b>{t.status}</b> {t.description} {t.location ? `· ${t.location}` : ""} {t.source === "SIMULATED" ? <Badge tone="warn">SIM</Badge> : null}</li>)}{detail.trackingEvents.length === 0 ? <li className="text-mute">No carrier scans yet.</li> : null}</ul>
            </div>
            <div>
              <h4 className="mb-1 text-xs uppercase tracking-widest text-mute">Supplier</h4>
              {detail.assignment ? (
                <>
                  <p className="text-xs">Assignment <StatusBadge status={detail.assignment.status} /> · sent {fmtDate(detail.assignment.sentAt)}</p>
                  <ul className="mt-2 space-y-1 text-xs">{detail.assignment.issues.map((i) => <li key={i.id} className="text-bad">{i.type}: {i.description}</li>)}</ul>
                  <ul className="mt-2 space-y-1 text-xs">{detail.assignment.evidence.map((e) => <li key={e.id}>{e.kind} {fmtDate(e.createdAt)} {e.storageKey ? <a className="underline" href={`/api/evidence/${e.id}`} target="_blank" rel="noreferrer">view</a> : null} {e.note}</li>)}</ul>
                </>
              ) : <p className="text-xs text-mute">Not dispatched.</p>}
            </div>
          </div>
        </Card>
      ) : null}

      <section id="approvals">
        <Card title={`Pending approvals (${approvals.length})`}>
          <Table head={["Requested", "Type", "Summary", "Amount", ...(owner ? ["Decision"] : [])]} empty="Nothing waiting for approval.">
            {approvals.map((a) => (
              <tr key={a.id}>
                <Td className="text-xs">{fmtDate(a.requestedAt)}</Td>
                <Td><StatusBadge status={a.type} /></Td>
                <Td className="max-w-md text-xs">{a.summary}</Td>
                <Td className="num">{a.amountCents != null ? formatCents(a.amountCents) : "—"}</Td>
                {owner ? (
                  <Td>
                    <form action={decideApprovalAction} className="flex flex-wrap items-center gap-1">
                      <input type="hidden" name="id" value={a.id} />
                      <input name="note" placeholder="note" className="w-28 rounded border hairline bg-ink px-2 py-1 text-xs" />
                      <button name="decision" value="APPROVE" className={buttonClass.primary + " !px-2 !py-1 text-xs"}>Approve</button>
                      <button name="decision" value="REJECT" className={buttonClass.danger + " !px-2 !py-1 text-xs"}>Reject</button>
                    </form>
                  </Td>
                ) : null}
              </tr>
            ))}
          </Table>
          {!owner && approvals.length ? <p className="mt-2 text-xs text-mute">Only the owner can approve label purchases and fulfillment releases.</p> : null}
        </Card>
      </section>

      {verify.length ? (
        <Card title="Label purchases needing verification" className="mt-4">
          <p className="mb-2 text-xs text-silver-2">The outcome of these purchase requests is unknown (timeout or error). The system checks TikTok for the original label before any retry — a second label is never bought blindly.</p>
          <Table head={["Package", "Label state", "Action"]}>
            {verify.map((p) => (
              <tr key={p.id}><Td className="font-mono text-xs">{p.id.slice(-8)}</Td><Td><StatusBadge status={p.labelState} /></Td>
                <Td><form action={verifyLabelAction}><input type="hidden" name="id" value={p.id} /><button className="text-xs underline">Verify with TikTok now</button></form></Td></tr>
            ))}
          </Table>
        </Card>
      ) : null}

      {cases.length ? (
        <Card title="Refund / return / replacement decisions" className="mt-4">
          <p className="mb-2 text-xs text-silver-2">Nothing is refunded automatically. Record the decision here, then complete it in TikTok&apos;s official after-sales flow before TikTok&apos;s deadline.</p>
          <Table head={["Opened", "Order", "Type", "Reason", "Amount", ...(can(user.role, "aftersales.decide") ? ["Decision"] : [])]}>
            {cases.map((c) => (
              <tr key={c.id}>
                <Td className="text-xs">{fmtDate(c.createdAt)}</Td>
                <Td className="font-mono text-xs">{c.order.tiktokOrderId}</Td>
                <Td><StatusBadge status={c.type} /></Td>
                <Td className="text-xs">{c.reason ?? "—"}</Td>
                <Td className="num">{formatCents(c.refundAmountCents)}</Td>
                {can(user.role, "aftersales.decide") ? (
                  <Td>
                    <form action={decideCaseAction} className="flex gap-1">
                      <input type="hidden" name="id" value={c.id} />
                      <button name="decision" value="APPROVE" className="text-xs underline">Approve</button>
                      <button name="decision" value="REJECT" className="text-xs text-bad underline">Reject</button>
                    </form>
                  </Td>
                ) : null}
              </tr>
            ))}
          </Table>
        </Card>
      ) : null}

      <Card title="Packages" className="mt-4" actions={
        <nav className="flex flex-wrap gap-1 text-xs">
          {Object.keys(GROUPS).map((g) => <Link key={g} href={`/shipping?group=${g}`} className={`rounded px-2 py-1 ${g === group ? "bg-paper text-ink" : "text-silver-2 hover:text-paper"}`}>{g}</Link>)}
        </nav>
      }>
        <Table head={["Package", "Status", "Label", "Supplier / warehouse", "Items", "Ship by", "Tracking", "Actions"]} empty="No packages in this group.">
          {packages.map((p) => {
            const late = p.shipByDeadline && p.shipByDeadline < now && ![...GROUPS.transit, ...GROUPS.done].includes(p.status);
            return (
              <tr key={p.id}>
                <Td className="font-mono text-xs">{p.id.slice(-8)} <SimBadge show={p.isSimulated} /></Td>
                <Td><StatusBadge status={p.status} />{p.exceptionReason ? <div className="mt-1 max-w-xs text-[11px] text-bad">{p.exceptionReason}</div> : null}</Td>
                <Td><StatusBadge status={p.labelState} />{p.labelCostCents != null ? <div className="text-[11px] text-mute">{formatCents(p.labelCostCents)}</div> : null}</Td>
                <Td className="text-xs">{p.supplier.name}<div className="text-mute">{p.warehouse.city}, {p.warehouse.state}</div>{p.assignment ? <div className="text-mute">assignment: {p.assignment.status}</div> : null}</Td>
                <Td>{p._count.lines}</Td>
                <Td className={`text-xs ${late ? "text-bad" : ""}`}>{fmtDate(p.shipByDeadline)}{late ? <div><Badge tone="bad">Late</Badge></div> : null}</Td>
                <Td className="font-mono text-xs">{p.trackingNumber ?? "—"}<div className="font-sans text-mute">{p.shippingProvider ?? ""}</div></Td>
                <Td className="space-y-1 text-xs">
                  {p.labelState === "PURCHASED" && can(user.role, "labels.download") ? <a href={`/api/labels/${p.id}`} className="block underline">Label PDF</a> : null}
                  {p.status === "EXCEPTION" ? <form action={requeueAction}><input type="hidden" name="id" value={p.id} /><button className="underline">Re-queue</button></form> : null}
                  {p.labelState === "PURCHASED" ? <form action={refreshTrackingAction}><input type="hidden" name="id" value={p.id} /><button className="underline">Refresh tracking</button></form> : null}
                  {p.isSimulated && p.labelState === "PURCHASED" && !["DELIVERED", "RETURNED", "CANCELLED"].includes(p.status) ? (
                    <form action={simulateScanAction} className="flex gap-1">
                      <input type="hidden" name="id" value={p.id} />
                      <select name="status" className="rounded border hairline bg-ink px-1 text-[11px]">{["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "EXCEPTION", "RETURNED"].map((s) => <option key={s}>{s}</option>)}</select>
                      <button className="underline">Sim scan</button>
                    </form>
                  ) : null}
                </Td>
              </tr>
            );
          })}
        </Table>
      </Card>
    </>
  );
}
