import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { requirePage } from "@/lib/auth/server";
import { DROPSHIP_STALE_AFTER_MS } from "@/server/inventory/dropship";
import { PageHeader, Card, Table, Td, Flash, Badge, fmtDate } from "@/components/ui";
import { portalStockAction } from "../actions";

export const dynamic = "force-dynamic";

/** Supplier keeps sellable quantities current. Only their own items; no prices or BidOnIce data. */
export default async function PortalStock({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("portal.access");
  if (!user.supplierId) return <p className="text-sm text-bad">This account is not linked to a supplier. Contact BidOnIce.</p>;
  const sp = await searchParams;
  const items = await prisma.supplierCatalogItem.findMany({
    where: { supplierId: user.supplierId },
    select: { id: true, supplierSku: true, name: true, supplierReportedStock: true, stockUpdatedAt: true, variants: { where: { fulfillmentType: "DROPSHIP" }, select: { id: true } } },
    orderBy: { supplierSku: "asc" },
  });
  return (
    <>
      <PageHeader title="Stock" subtitle="Enter how many of each item you can ship today. BidOnIce only sells up to this number, so update it whenever it changes (at least daily)." />
      <Flash params={sp} />
      <Card>
        <Table head={["Your SKU", "Item", "Sold by BidOnIce", "Available now", "Last updated", "Update"]} empty="No items yet — BidOnIce adds the items it sells from your catalog.">
          {items.map((it) => {
            const listed = it.variants.length > 0;
            const stale = listed && (!it.stockUpdatedAt || clock.ms() - it.stockUpdatedAt.getTime() > DROPSHIP_STALE_AFTER_MS);
            return (
              <tr key={it.id}>
                <Td className="font-mono text-xs">{it.supplierSku}</Td>
                <Td>{it.name}</Td>
                <Td>{listed ? <Badge tone="ok">Yes</Badge> : <Badge tone="mute">No</Badge>}</Td>
                <Td className="text-lg">{it.supplierReportedStock ?? <span className="text-sm text-mute">not set</span>}</Td>
                <Td className={`text-xs ${stale ? "text-warn" : "text-mute"}`}>{it.stockUpdatedAt ? fmtDate(it.stockUpdatedAt) : "never"}{stale ? " — please update" : ""}</Td>
                <Td>
                  <form action={portalStockAction} className="flex gap-1">
                    <input type="hidden" name="catalogItemId" value={it.id} />
                    <input name="quantity" inputMode="numeric" required defaultValue={it.supplierReportedStock ?? ""} className="w-20 rounded border hairline bg-ink px-2 py-1 text-sm" aria-label={`Available ${it.supplierSku}`} />
                    <button className="rounded border hairline px-2 py-1 text-xs">Save</button>
                  </form>
                </Td>
              </tr>
            );
          })}
        </Table>
        <p className="mt-3 text-xs text-mute">Systems integration: send <code>STOCK_UPDATE</code> events to your BidOnIce webhook to update counts automatically.</p>
      </Card>
    </>
  );
}
