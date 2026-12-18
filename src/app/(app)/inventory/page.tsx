import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents } from "@/lib/money";
import { restockRecommendations } from "@/server/inventory/purchasing";
import { inventoryValuation } from "@/server/finance/reports";
import { Card, PageHeader, StatusBadge, Table, Td, Flash, Input, Select, Button, Stat, fmtDate } from "@/components/ui";
import { ConfirmButton } from "@/components/confirm-button";
import { adjustAction, approvePoAction, createPoAction, receivePoAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function InventoryPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("inventory.view");
  const sp = await searchParams;
  const showCosts = can(user.role, "costs.view");
  let [balances, pos, recs, suppliers, warehouses, variants] = await Promise.all([
    prisma.inventoryBalance.findMany({ include: { variant: true, warehouse: { include: { supplier: { select: { name: true } } } } }, orderBy: [{ variant: { sku: "asc" } }] }),
    prisma.purchaseOrder.findMany({ include: { supplier: { select: { name: true } }, lines: { include: { variant: { select: { sku: true } } } } }, orderBy: { createdAt: "desc" }, take: 20 }),
    restockRecommendations(),
    prisma.supplier.findMany({ where: { active: true }, select: { id: true, name: true } }),
    prisma.warehouse.findMany({ where: { active: true }, select: { id: true, name: true } }),
    prisma.productVariant.findMany({ where: { active: true, fulfillmentType: "OWNED" }, select: { id: true, sku: true }, orderBy: { sku: "asc" } }),
  ]);
  const dropship = balances.filter((b) => b.variant.fulfillmentType === "DROPSHIP" && b.warehouseId === b.variant.dropshipWarehouseId);
  balances = balances.filter((b) => b.variant.fulfillmentType === "OWNED");
  const value = showCosts ? await inventoryValuation() : null;
  const tot = balances.reduce((a, b) => ({ onHand: a.onHand + b.onHand, reserved: a.reserved + b.reserved, inTransit: a.inTransit + b.inTransit, damaged: a.damaged + b.damaged, returned: a.returned + b.returned, sold: a.sold + b.sold }), { onHand: 0, reserved: 0, inTransit: 0, damaged: 0, returned: 0, sold: 0 });

  return (
    <>
      <PageHeader title="Inventory" subtitle="Only units BidOnIce has purchased and physically received count as owned. Supplier catalog stock is never treated as ours." />
      <Flash params={sp} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Stat label="On hand (owned)" value={tot.onHand} />
        <Stat label="Reserved" value={tot.reserved} hint="Paid orders not yet scanned" />
        <Stat label="Available" value={tot.onHand - tot.reserved} />
        <Stat label="In transit" value={tot.inTransit} hint="Ordered, not received" />
        <Stat label="Damaged / returned" value={`${tot.damaged} / ${tot.returned}`} tone="mute" />
        <Stat label="Sold (shipped)" value={tot.sold} />
      </div>
      {value ? <p className="mt-2 text-xs text-silver-2">Inventory value at landed cost — available {formatCents(value.availableCents)}, reserved {formatCents(value.reservedCents)}, in transit {formatCents(value.inTransitCents)}.</p> : null}

      <Card title="Balances by warehouse" className="mt-6">
        <Table head={["SKU", "Warehouse", "On hand", "Reserved", "Available", "In transit", "Damaged", "Returned", "Sold"]}>
          {balances.map((b) => (
            <tr key={b.id}>
              <Td className="font-mono text-xs">{b.variant.sku}</Td>
              <Td className="text-xs">{b.warehouse.name}<span className="block text-mute">{b.warehouse.supplier.name}</span></Td>
              <Td className="num">{b.onHand}</Td><Td className="num">{b.reserved}</Td>
              <Td className={`num ${b.onHand - b.reserved <= b.variant.lowStockThreshold ? "text-warn" : ""}`}>{b.onHand - b.reserved}</Td>
              <Td className="num">{b.inTransit}</Td><Td className="num">{b.damaged}</Td><Td className="num">{b.returned}</Td><Td className="num">{b.sold}</Td>
            </tr>
          ))}
        </Table>
      </Card>

      {dropship.length ? (
        <Card title="Supplier stock — dropship SKUs (not owned)" className="mt-6">
          <p className="mb-2 text-xs text-silver-2">Mirrors each supplier&apos;s reported count. Reservations protect it from overselling, but it is the supplier&apos;s stock: update counts on the supplier page, the supplier portal or the supplier&apos;s webhook.</p>
          <Table head={["SKU", "Supplier warehouse", "Supplier stock", "Reserved", "Available", "Shipped"]}>
            {dropship.map((b) => (
              <tr key={b.id}>
                <Td className="font-mono text-xs">{b.variant.sku}</Td>
                <Td className="text-xs">{b.warehouse.name}<span className="block text-mute">{b.warehouse.supplier.name}</span></Td>
                <Td className="num">{b.onHand}</Td><Td className="num">{b.reserved}</Td>
                <Td className={`num ${b.onHand - b.reserved <= b.variant.lowStockThreshold ? "text-warn" : ""}`}>{b.onHand - b.reserved}</Td>
                <Td className="num">{b.sold}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      ) : null}

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card title="Restock recommendations (suggestions only)">
          <Table head={["SKU", "Avail.", "In transit", "Per day", "Suggest", "Supplier"]} empty="No restock needed based on the last 14 days.">
            {recs.map((r) => <tr key={r.variantId}><Td className="font-mono text-xs">{r.sku}</Td><Td>{r.available}</Td><Td>{r.inTransit}</Td><Td>{r.dailyVelocity}</Td><Td className="text-warn">{r.suggestedQty}</Td><Td className="text-xs">{r.supplier ?? "—"}</Td></tr>)}
          </Table>
          <p className="mt-2 text-xs text-mute">Nothing is purchased automatically. Purchase orders need owner approval, or AUTOPILOT within a separately authorized monthly restock budget.</p>
        </Card>
        {can(user.role, "purchase.create") ? (
          <Card title="New purchase order">
            <form action={createPoAction} className="grid gap-2 sm:grid-cols-2">
              <Select name="supplierId" label="Supplier" options={suppliers.map((s) => ({ value: s.id, label: s.name }))} />
              <Select name="warehouseId" label="Deliver to warehouse" options={warehouses.map((w) => ({ value: w.id, label: w.name }))} />
              <Select name="variantId" label="SKU" options={variants.map((v) => ({ value: v.id, label: v.sku }))} />
              <Input name="quantity" label="Quantity" required />
              <Input name="unitCost" label="Unit cost $" required />
              <Input name="importCost" label="Import / freight $ (total)" />
              <div className="sm:col-span-2"><Button>Create (requires approval)</Button></div>
            </form>
          </Card>
        ) : null}
      </div>

      <Card title="Purchase orders" className="mt-6">
        <Table head={["PO", "Supplier", "Status", "Lines", ...(showCosts ? ["Total"] : []), "Created", "Actions"]} empty="No purchase orders.">
          {pos.map((po) => (
            <tr key={po.id}>
              <Td className="font-mono text-xs">{po.number}</Td>
              <Td>{po.supplier.name}</Td>
              <Td><StatusBadge status={po.status} /></Td>
              <Td className="text-xs">{po.lines.map((l) => `${l.variant.sku} × ${l.quantity} (rcv ${l.receivedQty}${l.damagedQty ? `, dmg ${l.damagedQty}` : ""})`).join("; ")}</Td>
              {showCosts ? <Td className="num">{formatCents(po.totalCents)}</Td> : null}
              <Td className="text-xs">{fmtDate(po.createdAt)}</Td>
              <Td>
                {po.status === "PENDING_APPROVAL" && can(user.role, "purchase.approve") ? (
                  <form action={approvePoAction}><input type="hidden" name="poId" value={po.id} /><ConfirmButton message={`Approve ${po.number} for ${formatCents(po.totalCents)}? This authorizes spending.`}>Approve</ConfirmButton></form>
                ) : null}
                {["APPROVED", "SENT", "PARTIALLY_RECEIVED"].includes(po.status) && can(user.role, "inventory.manage") ? po.lines.map((l) => (
                  <form key={l.id} action={receivePoAction} className="mt-1 flex items-end gap-1">
                    <input type="hidden" name="poId" value={po.id} /><input type="hidden" name="lineId" value={l.id} />
                    <input name="good" placeholder="good" className="w-16 rounded border hairline bg-ink px-2 py-1 text-xs" />
                    <input name="damaged" placeholder="dmg" defaultValue="0" className="w-14 rounded border hairline bg-ink px-2 py-1 text-xs" />
                    <button className="text-xs underline">Receive {l.variant.sku}</button>
                  </form>
                )) : null}
              </Td>
            </tr>
          ))}
        </Table>
      </Card>

      {can(user.role, "inventory.manage") ? (
        <Card title="Adjust stock (cycle count / damage)" className="mt-6">
          <form action={adjustAction} className="grid gap-2 sm:grid-cols-5 sm:items-end">
            <Select name="variantId" label="SKU" options={variants.map((v) => ({ value: v.id, label: v.sku }))} />
            <Select name="warehouseId" label="Warehouse" options={warehouses.map((w) => ({ value: w.id, label: w.name }))} />
            <Select name="field" label="Type" options={[{ value: "onHand", label: "On-hand correction (+/−)" }, { value: "damaged", label: "Move to damaged" }]} />
            <Input name="delta" label="Quantity" required />
            <Input name="note" label="Reason" required />
            <div><Button variant="ghost">Apply</Button></div>
          </form>
          <p className="mt-2 text-xs text-mute">Adjustments that would make stock negative or below reserved units are refused by the database.</p>
        </Card>
      ) : null}
    </>
  );
}
