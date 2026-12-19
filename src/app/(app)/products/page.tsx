import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents, marginBps, formatBps } from "@/lib/money";
import { getSettings } from "@/server/automation/settings";
import { canAuction, AUCTION_POLICY_SOURCE } from "@/server/products/auction-policy";
import { Card, PageHeader, StatusBadge, Table, Td, Flash, Input, Select, Textarea, Button, Badge } from "@/components/ui";
import { createProduct, createVariant, mapTikTokSku, setAuctionEligibility, setDropshipAction, setOwnedAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function ProductsPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string; q?: string }> }) {
  const user = await requirePage("products.view");
  const sp = await searchParams;
  const settings = await getSettings();
  const showCosts = can(user.role, "costs.view");
  const manage = can(user.role, "products.manage");
  const q = sp.q?.trim().slice(0, 64);
  const products = await prisma.product.findMany({
    where: q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { variants: { some: { sku: { contains: q, mode: "insensitive" } } } }] } : {},
    include: { variants: { include: { balances: true, defaultSupplier: { select: { name: true } }, supplierCatalogItem: { select: { supplierSku: true, supplierReportedStock: true, stockUpdatedAt: true } }, dropshipWarehouse: { select: { name: true, city: true, state: true } } }, orderBy: { sku: "asc" } } },
    orderBy: { name: "asc" },
  });
  const suppliers = manage ? await prisma.supplier.findMany({ where: { active: true }, select: { id: true, name: true } }) : [];
  const canDropship = can(user.role, "suppliers.manage");
  // Each option = one supplier catalog item at one of that supplier's warehouses (no client JS needed).
  const dropshipOptions = canDropship
    ? (await prisma.supplierCatalogItem.findMany({ include: { supplier: { include: { warehouses: { where: { active: true } } } }, variants: { where: { fulfillmentType: "DROPSHIP" }, select: { id: true } } }, orderBy: [{ supplierId: "asc" }, { supplierSku: "asc" }], take: 500 }))
        .flatMap((ci) => ci.supplier.warehouses.map((w) => ({ value: `${ci.id}:${w.id}`, label: `${ci.supplier.name} · ${ci.supplierSku} ${ci.name} → ${w.city}, ${w.state}${w.isApprovedShipFrom ? "" : " (not approved ship-from yet)"}`, takenBy: ci.variants.map((v) => v.id) })))
    : [];

  return (
    <>
      <PageHeader title="Products" subtitle="Catalog, variants and TikTok SKU mapping. Fixed-price LIVE selling is always available; auctions require explicit eligibility." />
      <Flash params={sp} />
      <form className="mb-4"><input name="q" defaultValue={q} placeholder="Search name or SKU" className="w-full rounded-lg border hairline bg-ink px-3 py-2 text-sm sm:w-80" /></form>
      <div className="space-y-4">
        {products.map((p) => {
          const gate = canAuction(p, settings);
          return (
            <Card key={p.id} title={`${p.name} · ${p.category.replace(/_/g, " ")}`} actions={<div className="flex gap-2"><Badge tone="ok">Fixed-price LIVE</Badge><StatusBadge status={p.auctionEligibility} /></div>}>
              {p.description ? <p className="mb-3 text-sm text-silver-2">{p.description}</p> : null}
              <Table head={["SKU", "Variant", "Specs", "List", "Min sell", ...(showCosts ? ["Landed cost"] : []), "Est. margin @ list", "Fulfillment", "Available", "TikTok SKU", "Supplier"]}>
                {p.variants.map((v) => {
                  const avail = v.balances.reduce((a, b) => a + b.onHand - b.reserved, 0);
                  const landed = v.wholesaleCostCents + v.importCostCents + v.packagingCostCents;
                  const m = marginBps(v.listPriceCents - landed - Math.round((v.listPriceCents * settings.estReferralFeeBps) / 10000), v.listPriceCents);
                  return (
                    <tr key={v.id}>
                      <Td className="font-mono text-xs">{v.sku}</Td>
                      <Td>{v.title}</Td>
                      <Td className="text-xs text-silver-2">{[v.widthMm ? `${v.widthMm}mm` : null, v.lengthIn ? `${v.lengthIn}in` : null, v.finish, v.stoneType].filter(Boolean).join(" · ")}</Td>
                      <Td className="num">{formatCents(v.listPriceCents)}</Td>
                      <Td className="num">{formatCents(v.minSellPriceCents)}</Td>
                      {showCosts ? <Td className="num">{formatCents(landed)}</Td> : null}
                      <Td className={`num ${m !== null && m < settings.lowMarginThresholdBps ? "text-warn" : ""}`}>{formatBps(m)}<span className="block text-[10px] text-mute">before shipping & supplier fees</span></Td>
                      <Td>{v.fulfillmentType === "DROPSHIP" ? <><Badge tone="info">Supplier stock · Demo</Badge><div className="mt-1 text-[11px] text-mute">{v.supplierCatalogItem?.supplierSku} · {v.dropshipWarehouse ? `${v.dropshipWarehouse.city}, ${v.dropshipWarehouse.state}` : "no warehouse"}</div></> : <Badge tone="mute">Owned</Badge>}</Td>
                      <Td className={avail <= v.lowStockThreshold ? "text-warn" : ""}>{avail}{v.fulfillmentType === "DROPSHIP" ? <span className="block text-[10px] text-mute">supplier stock</span> : null}</Td>
                      <Td>
                        {manage ? (
                          <form action={mapTikTokSku} className="flex gap-1">
                            <input type="hidden" name="variantId" value={v.id} />
                            <input name="tiktokSkuId" defaultValue={v.tiktokSkuId ?? ""} placeholder="unmapped" className="w-28 rounded border hairline bg-ink px-2 py-1 text-xs" />
                            <button className="text-xs underline">Save</button>
                          </form>
                        ) : (v.tiktokSkuId ?? "—")}
                      </Td>
                      <Td className="text-xs">{v.defaultSupplier?.name ?? "—"}</Td>
                    </tr>
                  );
                })}
              </Table>
              <details className="mt-3">
                <summary className="text-xs text-silver-2 underline">LIVE auction eligibility</summary>
                <div className="mt-2 space-y-2 text-sm">
                  {gate.allowed ? <p className="text-ok">Eligible for LIVE auction.</p> : <ul className="list-disc pl-5 text-xs text-warn">{gate.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
                  {p.auctionEligibilityNote ? <p className="text-xs text-silver-2">Note: {p.auctionEligibilityNote}</p> : null}
                  {can(user.role, "auction.confirm") ? (
                    <form action={setAuctionEligibility} className="grid gap-2 sm:grid-cols-[180px_1fr_auto] sm:items-end">
                      <input type="hidden" name="productId" value={p.id} />
                      <Select name="decision" label="Owner decision" options={[{ value: "UNVERIFIED", label: "Unverified" }, { value: "CONFIRMED_ELIGIBLE", label: "Confirm eligible" }, { value: "NOT_ELIGIBLE", label: "Not eligible" }]} defaultValue={p.auctionEligibility} />
                      <Input name="evidence" label="Evidence (required to confirm)" placeholder="e.g. Live AM confirmed category on 2026-12-01" />
                      <Button variant="ghost">Save</Button>
                    </form>
                  ) : null}
                  <p className="text-[11px] text-mute">Policy source: {AUCTION_POLICY_SOURCE}. Never change a product category to get around a restriction.</p>
                </div>
              </details>
              {canDropship && p.variants.length ? (
                <details className="mt-3">
                  <summary className="text-xs text-silver-2 underline">Owned or dropship</summary>
                  <p className="mt-2 text-xs text-silver-2">Supplier-reported stock is for catalog planning and simulation only. Real US TikTok orders require BidOnIce-owned inventory at an approved US warehouse, with a signed supplier fulfillment agreement. Use Owned for live sales; suppliers can still pack and ship directly to customers.</p>
                  <div className="mt-2 space-y-2">
                    {p.variants.map((v) => (
                      <div key={v.id} className="flex flex-wrap items-end gap-2 text-sm">
                        <span className="w-40 font-mono text-xs">{v.sku}</span>
                        <form action={setDropshipAction} className="flex flex-wrap items-end gap-2">
                          <input type="hidden" name="variantId" value={v.id} />
                          <Select name="link" label="Link supplier item for demo" defaultValue="" options={[{ value: "", label: dropshipOptions.length ? "— choose supplier item & warehouse —" : "— add catalog items on a supplier page first —" }, ...dropshipOptions.filter((o) => o.takenBy.every((id) => id === v.id)).map((o) => ({ value: o.value, label: o.label }))]} />
                          <Button variant="ghost">{v.fulfillmentType === "DROPSHIP" ? "Relink" : "Simulate dropship"}</Button>
                        </form>
                        {v.fulfillmentType === "DROPSHIP" ? (
                          <form action={setOwnedAction}><input type="hidden" name="variantId" value={v.id} /><Button variant="ghost">Switch to owned</Button></form>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}
              {manage ? (
                <details className="mt-3">
                  <summary className="text-xs text-silver-2 underline">Add variant / SKU</summary>
                  <form action={createVariant} className="mt-3 grid gap-2 sm:grid-cols-4">
                    <input type="hidden" name="productId" value={p.id} />
                    <Input name="sku" label="SKU" required placeholder="TB-3MM-7-SLV" />
                    <Input name="title" label="Title" required />
                    <Input name="widthMm" label="Width (mm)" />
                    <Input name="lengthIn" label="Length (in)" />
                    <Input name="finish" label="Finish" placeholder="GOLD / SILVER" />
                    <Input name="stoneType" label="Stone" placeholder="CZ / NONE" />
                    {showCosts ? <><Input name="wholesale" label="Wholesale $" /><Input name="importCost" label="Import $/unit" /><Input name="packaging" label="Packaging $/unit" /></> : null}
                    <Input name="minSell" label="Min sell $" />
                    <Input name="listPrice" label="List $" />
                    <Input name="weightGrams" label="Weight (g)" defaultValue="50" required />
                    <Select name="defaultSupplierId" label="Supplier" options={[{ value: "", label: "—" }, ...suppliers.map((s) => ({ value: s.id, label: s.name }))]} />
                    <Input name="tiktokSkuId" label="TikTok SKU ID" />
                    <div className="sm:col-span-4"><Button>Add SKU</Button></div>
                  </form>
                </details>
              ) : null}
            </Card>
          );
        })}
        {products.length === 0 ? <p className="text-sm text-mute">No products yet.</p> : null}
      </div>
      {manage ? (
        <Card title="New product" className="mt-6">
          <form action={createProduct} className="grid gap-2 sm:grid-cols-3">
            <Input name="name" label="Name" required />
            <Select name="category" label="Category" options={["TENNIS_BRACELET", "TENNIS_CHAIN", "CUBAN_CHAIN", "PENDANT", "RING", "EARRINGS", "OTHER"].map((c) => ({ value: c, label: c.replace(/_/g, " ") }))} />
            <Input name="stoneType" label="Stone type" placeholder="CZ, MOISSANITE, NONE…" />
            <Input name="material" label="Material" />
            <Input name="imageUrl" label="Image URL (authorized assets only)" />
            <div />
            <Textarea name="description" label="Approved description" rows={3} />
            <Textarea name="sellingInstructions" label="Approved selling instructions for hosts" rows={3} />
            <div className="sm:col-span-3"><Button>Create product</Button></div>
          </form>
        </Card>
      ) : null}
    </>
  );
}
