import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { buildPayload } from "@/server/suppliers/dispatch";
import { PageHeader, Card, Table, Td, StatusBadge, SimBadge, Flash, Input, Select, Textarea, Button, fmtDate, buttonClass } from "@/components/ui";
import { ConfirmButton } from "@/components/confirm-button";
import { portalEvidenceAction, portalIssueAction, portalStatusAction } from "../../actions";

export const dynamic = "force-dynamic";

const NEXT: Record<string, Array<{ action: string; label: string }>> = {
  SENT: [{ action: "ACKNOWLEDGE", label: "Acknowledge" }, { action: "START_PACKING", label: "Start packing" }],
  ACKNOWLEDGED: [{ action: "START_PACKING", label: "Start packing" }, { action: "PACKED", label: "Mark packed" }],
  PACKING: [{ action: "PACKED", label: "Mark packed" }],
  PACKED: [{ action: "HANDED_OFF", label: "Confirm carrier hand-off" }],
};

export default async function AssignmentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("portal.access");
  const { id } = await params;
  const sp = await searchParams;
  // Scoped lookup: another supplier's assignment is indistinguishable from a missing one.
  const a = await prisma.fulfillmentAssignment.findFirst({ where: { id, supplierId: user.supplierId ?? "__none__" }, include: { issues: { orderBy: { createdAt: "desc" } }, evidence: { orderBy: { createdAt: "desc" } }, supplier: { select: { approvedForCustomerData: true } } } });
  if (!a || a.status === "PENDING") notFound();
  const p = await buildPayload(a.id);
  const labelAllowed = ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED", "HANDED_OFF"].includes(a.status) && (p.simulated || a.supplier.approvedForCustomerData);
  const actions = NEXT[a.status] ?? [];

  return (
    <>
      <PageHeader title={`Assignment ${a.id.slice(-8).toUpperCase()}`} subtitle={`Warehouse: ${p.warehouse.name} · Ship by ${fmtDate(p.shipBy ? new Date(p.shipBy) : null)}`} actions={<div className="flex gap-2"><StatusBadge status={a.status} /><SimBadge show={p.simulated} /></div>} />
      <Flash params={sp} />
      {a.status === "CANCELLED" ? <p className="mb-4 rounded-lg border border-bad/50 bg-bad/10 p-3 text-sm text-bad">CANCELLED — do not ship this package. If already packed, return items to stock.</p> : null}
      {p.simulated ? <p className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-warn">Simulated assignment (demo/test). The label is not a valid shipping label.</p> : null}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Pick list" className="lg:col-span-2">
          <Table head={["", "SKU", "Your SKU", "Item", "Qty"]}>
            {p.items.map((it) => (
              <tr key={it.sku}>
                <Td>{it.imageUrl ? <img src={it.imageUrl} alt="" className="h-12 w-12 rounded object-cover" /> : null}</Td>
                <Td className="font-mono text-xs">{it.sku}</Td>
                <Td className="font-mono text-xs">{it.supplierSku ?? "—"}</Td>
                <Td>{it.title}<div className="text-xs text-silver-2">{it.specs}</div></Td>
                <Td className="text-lg font-semibold">{it.quantity}</Td>
              </tr>
            ))}
          </Table>
          <p className="mt-3 text-xs text-silver-2">{p.packing.instructions}</p>
          <p className="mt-1 text-xs text-mute">Weight: {p.packing.weightGrams ?? "—"} g · Box: {p.packing.dimensionsCm ?? "—"} cm</p>
        </Card>
        <Card title="Label & status">
          <p className="text-sm">Carrier: {p.label.carrier ?? "—"}</p>
          <p className="mb-3 font-mono text-sm">Tracking: {p.label.trackingNumber ?? "—"}</p>
          {labelAllowed ? <a href={`/api/labels/${p.packageRef}`} className={buttonClass.primary}>Download label (PDF)</a> : <p className="text-xs text-mute">Label not available for this assignment.</p>}
          <div className="mt-4 space-y-2">
            {actions.map((x) => (
              <form key={x.action} action={portalStatusAction}>
                <input type="hidden" name="id" value={a.id} /><input type="hidden" name="action" value={x.action} />
                {x.action === "HANDED_OFF" ? <ConfirmButton message="Confirm the carrier has collected this package?">{x.label}</ConfirmButton> : <Button variant="ghost">{x.label}</Button>}
              </form>
            ))}
            {["SENT", "ACKNOWLEDGED", "PACKING"].includes(a.status) ? (
              <form action={portalStatusAction} className="space-y-1 pt-2">
                <input type="hidden" name="id" value={a.id} /><input type="hidden" name="action" value="REJECT" />
                <Input name="note" label="Reason (required to reject)" />
                <ConfirmButton variant="danger" message="Reject this assignment? BidOnIce will be alerted.">Can't fulfill — reject</ConfirmButton>
              </form>
            ) : null}
          </div>
          <dl className="mt-4 space-y-1 text-xs text-mute">
            <div>Sent {fmtDate(a.sentAt)}</div><div>Acknowledged {fmtDate(a.acknowledgedAt)}</div><div>Packed {fmtDate(a.packedAt)}</div><div>Handed off {fmtDate(a.handedOffAt)}</div>
          </dl>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Report a problem">
          <form action={portalIssueAction} className="space-y-2">
            <input type="hidden" name="id" value={a.id} />
            <Select name="type" label="Problem" options={[{ value: "OUT_OF_STOCK", label: "Item unavailable" }, { value: "DAMAGED", label: "Item damaged" }, { value: "WRONG_ITEM", label: "Wrong item" }, { value: "LABEL_PROBLEM", label: "Label problem" }, { value: "OTHER", label: "Other" }]} />
            <Select name="sku" label="SKU (optional)" options={[{ value: "", label: "—" }, ...p.items.map((it) => ({ value: it.sku, label: it.sku }))]} />
            <Textarea name="description" label="Details" required rows={3} />
            <Button variant="ghost">Report</Button>
          </form>
          <ul className="mt-3 space-y-1 text-xs">{a.issues.map((x) => <li key={x.id}>{fmtDate(x.createdAt)} — <b>{x.type}</b> {x.description}{x.resolvedAt ? ` (resolved: ${x.resolution})` : ""}</li>)}</ul>
        </Card>
        <Card title="Packing evidence">
          <form action={portalEvidenceAction} className="space-y-2" encType="multipart/form-data">
            <input type="hidden" name="id" value={a.id} />
            <Select name="kind" label="Type" options={[{ value: "PHOTO", label: "Photo of packed items" }, { value: "SCAN", label: "Carrier receipt / scan" }, { value: "NOTE", label: "Note" }]} />
            <input type="file" name="file" accept="image/jpeg,image/png,image/webp" className="block text-xs" />
            <Input name="note" label="Note" />
            <Button variant="ghost">Upload</Button>
          </form>
          <ul className="mt-3 space-y-1 text-xs">{a.evidence.map((e) => <li key={e.id}>{fmtDate(e.createdAt)} — {e.kind}{e.storageKey ? " (image)" : ""} {e.note}</li>)}</ul>
        </Card>
      </div>
    </>
  );
}
