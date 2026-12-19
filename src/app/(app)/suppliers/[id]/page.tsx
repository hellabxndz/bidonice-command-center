import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents } from "@/lib/money";
import { Card, PageHeader, StatusBadge, Table, Td, Flash, Input, Select, Textarea, Button, Badge, fmtDate } from "@/components/ui";
import { addCatalogItem, addInspection, addPortalUser, addWarehouse, approveWarehouse, saveStockFeedAction, syncStockNowAction, updateIntegration, updateStockAction, updateSupplier } from "../actions";
import { loadFeedConfig, SHOPIFY_API_VERSION } from "@/server/suppliers/stock-feed";
import { CONNECTORS, connectorFor, connectorReadiness } from "@/server/suppliers/connectors";
import { CAPABILITY_LABELS, type Capability } from "@/server/suppliers/connectors/types";
import { supplierMetrics } from "@/server/finance/profitability";
import { cashPosition } from "@/server/finance/cash";
import { decryptJson } from "@/lib/crypto";
import { recordPaymentAction, saveConnectorAction, testConnectorAction } from "../actions";
import { stockFreshness } from "@/server/inventory/dropship";
import { getSettings } from "@/server/automation/settings";

export const dynamic = "force-dynamic";
const c = (v: number) => (v / 100).toFixed(2);

export default async function SupplierDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("suppliers.view");
  const { id } = await params;
  const sp = await searchParams;
  const s = await prisma.supplier.findUnique({ where: { id }, include: { warehouses: true, catalog: { orderBy: { supplierSku: "asc" }, include: { variants: { where: { fulfillmentType: "DROPSHIP" }, select: { sku: true } } } }, inspections: { orderBy: { inspectedAt: "desc" }, take: 10 }, users: { select: { id: true, name: true, email: true, active: true } }, reimbursements: { orderBy: { createdAt: "desc" }, take: 10 } } });
  if (!s) notFound();
  const manage = can(user.role, "suppliers.manage");
  const costs = can(user.role, "costs.view");
  const canStock = can(user.role, "inventory.manage");
  const maxAge = (await getSettings()).dropshipMaxStockAgeHours;
  const connector = connectorFor(s);
  const readiness = connectorReadiness(s);
  const connectorConfig = manage ? (decryptJson<Record<string, string>>(s.connectorConfigEnc) ?? {}) : {};
  const metric = (await supplierMetrics()).get(s.id);
  const showMoney = can(user.role, "finance.view");
  const balance = showMoney ? (await cashPosition("real")).suppliers.find((r) => r.supplierId === s.id) ?? null : null;
  const payments = showMoney ? await prisma.supplierPayment.findMany({ where: { supplierId: s.id }, orderBy: { paidAt: "desc" }, take: 10 }) : [];
  const STATE_TONE = { supported: "ok", documented_untested: "warn", manual: "mute", unsupported: "mute" } as const;
  const STATE_LABEL = { supported: "Supported", documented_untested: "Documented, not yet verified", manual: "Manual / portal", unsupported: "Not available" } as const;
  const ttWarehouses = await prisma.tikTokWarehouse.findMany();
  const stats = await prisma.fulfillmentAssignment.groupBy({ by: ["status"], where: { supplierId: s.id }, _count: true });
  const owned = await prisma.inventoryBalance.aggregate({ where: { warehouse: { supplierId: s.id }, variant: { fulfillmentType: "OWNED" } }, _sum: { onHand: true, reserved: true } });

  return (
    <>
      <PageHeader title={s.name} subtitle={s.partnershipConfirmed ? `Partnership confirmed ${fmtDate(s.partnershipConfirmedAt)}` : "Profile only — not a confirmed partner or active integration"} />
      <Flash params={sp} />
      <div className="mb-4 flex flex-wrap gap-2"><StatusBadge status={s.integrationStatus} /><Badge>{s.integrationMethod}</Badge>{s.approvedForCustomerData ? <Badge tone="ok">Approved for customer labels</Badge> : <Badge tone="mute">Not approved for customer data</Badge>}
        <Badge tone="info">BidOnIce-owned stock here: {owned._sum.onHand ?? 0} (reserved {owned._sum.reserved ?? 0})</Badge>
        {stats.map((x) => <Badge key={x.status} tone="mute">{x.status}: {x._count}</Badge>)}
        <a href={`/api/exports/supplier/${s.id}`} className="text-xs underline">Download open-assignment file (CSV)</a>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Profile, fees & policies">
          {manage ? (
            <form action={updateSupplier} className="grid gap-2 sm:grid-cols-2">
              <input type="hidden" name="id" value={s.id} />
              <Input name="contactName" label="Contact" defaultValue={s.contactName ?? ""} />
              <Input name="email" label="Email" defaultValue={s.email ?? ""} />
              <Input name="phone" label="Phone" defaultValue={s.phone ?? ""} />
              <Input name="website" label="Website" defaultValue={s.website ?? ""} />
              <Input name="fulfillmentFee" label="Fulfillment fee $/package" defaultValue={c(s.fulfillmentFeeCents)} />
              <Input name="shippingFee" label="Shipping handling fee $/package" defaultValue={c(s.shippingFeeCents)} />
              <Input name="packagingFee" label="Packaging fee $/package" defaultValue={c(s.packagingFeeCents)} />
              <Input name="minimumOrderQty" label="Minimum order qty" defaultValue={String(s.minimumOrderQty)} />
              <Input name="processingTimeHours" label="Processing time (hours)" defaultValue={String(s.processingTimeHours)} />
              <div />
              <Textarea name="returnPolicy" label="Return policy" defaultValue={s.returnPolicy ?? ""} rows={2} />
              <Textarea name="replacementPolicy" label="Replacement policy" defaultValue={s.replacementPolicy ?? ""} rows={2} />
              <Textarea name="notes" label="Notes" defaultValue={s.notes ?? ""} rows={2} />
              <div className="sm:col-span-2"><Button>Save profile</Button></div>
            </form>
          ) : (
            <dl className="grid grid-cols-2 gap-2 text-sm"><dt className="text-silver-2">Contact</dt><dd>{s.contactName ?? "—"}</dd><dt className="text-silver-2">Processing</dt><dd>{s.processingTimeHours}h</dd><dt className="text-silver-2">Returns</dt><dd>{s.returnPolicy ?? "—"}</dd></dl>
          )}
        </Card>
        <Card title="Integration">
          {manage ? (
            <form action={updateIntegration} className="grid gap-2 sm:grid-cols-2">
              <input type="hidden" name="id" value={s.id} />
              <Select name="integrationMethod" label="Method" defaultValue={s.integrationMethod} options={[{ value: "API", label: "A. Official supplier API" }, { value: "PORTAL", label: "B. Secure fulfillment portal" }, { value: "WEBHOOK", label: "C. Approved webhook" }, { value: "FILE_EXPORT", label: "D. Bulk order file export" }, { value: "MANUAL", label: "E. Manual fallback" }]} />
              <Select name="integrationStatus" label="Status" defaultValue={s.integrationStatus} options={["NOT_CONFIGURED", "PENDING_AUTHORIZATION", "SANDBOX", "ACTIVE", "SUSPENDED"].map((v) => ({ value: v, label: v.replace(/_/g, " ") }))} />
              <label className="flex items-center gap-2 text-xs text-silver-2"><input type="checkbox" name="partnershipConfirmed" defaultChecked={s.partnershipConfirmed} /> Supplier has authorized this arrangement</label>
              <label className="flex items-center gap-2 text-xs text-silver-2"><input type="checkbox" name="approvedForCustomerData" defaultChecked={s.approvedForCustomerData} /> Approved to receive customer shipping labels</label>
              <div className="sm:col-span-2"><Input name="partnershipEvidence" label="Authorization evidence (agreement, date, signatory)" defaultValue={s.partnershipEvidence ?? ""} /></div>
              <Input name="baseUrl" label="API / webhook URL (HTTPS)" placeholder={s.apiConfigEnc ? "•••• configured — enter to replace" : "https://"} />
              <Input name="authHeader" label="Auth header name (API)" placeholder="Authorization" />
              <div className="sm:col-span-2"><Input name="authValue" label="Auth header value (stored encrypted)" type="password" /></div>
              <label className="flex items-center gap-2 text-xs text-silver-2 sm:col-span-2"><input type="checkbox" name="rotateWebhookSecret" /> Generate new webhook signing secret {s.webhookSecretEnc ? "(one is configured)" : ""}</label>
              <div className="sm:col-span-2"><Button>Save integration</Button></div>
              <p className="text-[11px] text-mute sm:col-span-2">Inbound supplier webhook: POST /api/suppliers/{s.slug}/webhook with X-BidOnIce-Timestamp and X-BidOnIce-Signature = hex(HMAC-SHA256(secret, timestamp + "." + body)).</p>
            </form>
          ) : <p className="text-sm text-silver-2">Method {s.integrationMethod}, status {s.integrationStatus}.</p>}
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Connector & capabilities">
          <p className="mb-2 text-xs text-silver-2">{connector.description}</p>
          {readiness.untested.length ? <p className="mb-2 text-xs text-warn">Not connected for live use: {readiness.untested.length} capability(ies) are implemented from the supplier&apos;s documentation but have not been verified with a real account yet.</p> : null}
          <Table head={["Capability", "Status"]}>
            {(Object.keys(CAPABILITY_LABELS) as Capability[]).map((k) => <tr key={k}><Td className="text-xs">{CAPABILITY_LABELS[k]}</Td><Td><Badge tone={STATE_TONE[readiness.caps[k]]}>{STATE_LABEL[readiness.caps[k]]}</Badge></Td></tr>)}
          </Table>
          {manage ? (
            <>
              <form action={saveConnectorAction} className="mt-3 grid gap-2 sm:grid-cols-2">
                <input type="hidden" name="supplierId" value={s.id} />
                <div className="sm:col-span-2"><Select name="connectorKey" label="Connector" defaultValue={s.connectorKey} options={Object.values(CONNECTORS).map((c) => ({ value: c.key, label: c.label }))} /></div>
                {connector.configFields.map((fld) => (
                  <Input key={fld.name} name={`cfg_${fld.name}`} label={`${fld.label}${fld.required ? " *" : ""}`} type={fld.secret ? "password" : "text"} defaultValue={fld.secret ? "" : (connectorConfig[fld.name] ?? "")} placeholder={fld.secret && connectorConfig[fld.name] ? "•••• saved — leave blank to keep" : fld.placeholder} title={fld.help} />
                ))}
                <div className="flex gap-2 sm:col-span-2"><Button variant="ghost">Save connector</Button></div>
                <p className="text-[11px] text-mute sm:col-span-2">After choosing a different connector, save once to see its settings.{connector.verifyWebhook ? ` Supplier webhook URL: /api/suppliers/${s.slug}/connector-webhook` : ""}</p>
              </form>
              {connector.verifyConnection ? <form action={testConnectorAction} className="mt-2"><input type="hidden" name="supplierId" value={s.id} /><button className="text-xs underline">Test connection</button></form> : null}
            </>
          ) : null}
        </Card>
        <Card title="Reliability (last 90 days, real orders)">
          {metric && metric.assignments > 0 ? (
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <dt className="text-silver-2">Score</dt><dd>{metric.score === null ? "needs 5+ orders" : `${metric.score}/100`}</dd>
              <dt className="text-silver-2">Orders</dt><dd>{metric.assignments}</dd>
              <dt className="text-silver-2">Acknowledged on time</dt><dd>{metric.ackOnTimePct ?? "—"}%{metric.avgAckHours !== null ? ` · avg ${metric.avgAckHours}h` : ""}</dd>
              <dt className="text-silver-2">Shipped before deadline</dt><dd>{metric.shippedOnTimePct ?? "—"}%</dd>
              <dt className="text-silver-2">Rejected</dt><dd>{metric.rejectionPct ?? "—"}%</dd>
              <dt className="text-silver-2">Orders with issues</dt><dd>{metric.issuePct ?? "—"}%</dd>
              <dt className="text-silver-2">Problem packages</dt><dd>{metric.problemPackages}</dd>
              <dt className="text-silver-2">Inventory sync</dt><dd>{metric.syncOk === null ? "not configured" : metric.syncOk ? "healthy" : "failing"}</dd>
            </dl>
          ) : <p className="text-sm text-mute">No real orders yet. Metrics appear after this supplier fulfils real orders (simulated orders are not counted).</p>}
          {showMoney ? (
            <div className="mt-4 border-t hairline pt-3">
              <h4 className="mb-2 text-xs uppercase tracking-widest text-mute">Payments</h4>
              <p className="text-sm">Owed now: <b className="num">{formatCents(Math.max(0, balance?.outstandingCents ?? 0))}</b> <span className="text-xs text-mute">· coming due for unshipped orders {formatCents(balance?.upcomingCents ?? 0)}</span></p>
              <ul className="mt-2 space-y-1 text-xs text-silver-2">{payments.map((p) => <li key={p.id}>{fmtDate(p.paidAt)} — {formatCents(p.amountCents)} {p.reference ? `· ${p.reference}` : ""}</li>)}{payments.length === 0 ? <li className="text-mute">No payments recorded.</li> : null}</ul>
              <form action={recordPaymentAction} className="mt-2 grid gap-2 sm:grid-cols-4 sm:items-end">
                <input type="hidden" name="supplierId" value={s.id} />
                <Input name="amount" label="Amount $" required /><Input name="paidOn" label="Paid on" type="date" required /><Input name="reference" label="Reference" /><Button variant="ghost">Record</Button>
              </form>
            </div>
          ) : null}
        </Card>
      </div>

      {manage ? (() => {
        const fc = loadFeedConfig(s);
        const feed = fc && (fc.type === "CSV_URL" || fc.type === "JSON_URL") ? fc : null;
        const shop = fc && fc.type === "SHOPIFY" ? fc : null;
        return (
          <Card title="Automatic inventory sync (dropship)" className="mt-4" actions={s.stockFeedType ? <form action={syncStockNowAction}><input type="hidden" name="supplierId" value={s.id} /><button className="text-xs underline">Sync now</button></form> : null}>
            <p className="mb-2 text-xs text-silver-2">BidOnIce pulls this supplier&apos;s stock on a schedule and matches it by supplier SKU. Dropship SKUs sell from this stock (never counted as owned inventory); live orders need this supplier's approved US warehouse. Missing items in a full feed drop to zero.</p>
            {s.stockFeedType ? (
              <p className={`mb-3 text-sm ${s.lastStockSyncOk === false ? "text-bad" : "text-silver"}`}>
                <Badge tone={s.lastStockSyncOk === false ? "bad" : s.lastStockSyncOk ? "ok" : "mute"}>{s.stockFeedType.replace("_", " ")}</Badge>{" "}
                {s.lastStockSyncAt ? `Last sync ${fmtDate(s.lastStockSyncAt)}: ${s.lastStockSyncMessage ?? ""}` : "Not synced yet."}
                {s.stockSyncFailures > 1 ? ` (${s.stockSyncFailures} failures in a row)` : ""}
              </p>
            ) : <p className="mb-3 text-sm text-mute">Not configured — stock is only updated by hand, in the supplier portal, or by the supplier&apos;s webhook.</p>}
            <form action={saveStockFeedAction} className="grid gap-2 sm:grid-cols-4">
              <input type="hidden" name="supplierId" value={s.id} />
              <Select name="type" label="Source" defaultValue={s.stockFeedType ?? "NONE"} options={[{ value: "NONE", label: "Off" }, { value: "CSV_URL", label: "CSV feed URL / Google Sheet" }, { value: "JSON_URL", label: "JSON feed URL" }, { value: "SHOPIFY", label: "Supplier's Shopify store" }, { value: "CONNECTOR", label: "Supplier's connector API (e.g. CJ)" }]} />
              <Input name="intervalMinutes" label="Sync every (minutes)" defaultValue={String(s.stockFeedIntervalMinutes)} />
              <Input name="bufferUnits" label="Safety buffer (units per item)" defaultValue={String(s.stockBufferUnits)} />
              <div />
              <p className="text-[11px] uppercase tracking-widest text-mute sm:col-span-4">CSV / JSON feed</p>
              <div className="sm:col-span-2"><Input name="url" label="Feed URL (HTTPS)" defaultValue={feed?.url ?? ""} placeholder="https://… (Google Sheets: File → Share → Publish to web → CSV)" /></div>
              <Input name="skuField" label="SKU column / field" defaultValue={feed?.skuField ?? "sku"} />
              <Input name="qtyField" label="Quantity column / field" defaultValue={feed?.qtyField ?? "quantity"} />
              <Input name="itemsPath" label="JSON items path (optional)" defaultValue={feed?.itemsPath ?? ""} placeholder="data.items" />
              <Input name="authHeader" label="Auth header (optional)" defaultValue={feed?.authHeader ?? ""} placeholder="Authorization" />
              <div className="sm:col-span-2"><Input name="authValue" label="Auth value (stored encrypted)" type="password" placeholder={feed?.authValue ? "•••• saved — leave blank to keep" : ""} /></div>
              <p className="text-[11px] uppercase tracking-widest text-mute sm:col-span-4">Shopify (supplier creates a Dev Dashboard app with read_products + read_inventory)</p>
              <Input name="shopDomain" label="Store domain" defaultValue={shop?.shopDomain ?? ""} placeholder="supplier.myshopify.com" />
              <Input name="clientId" label="App client ID" defaultValue={shop?.clientId ?? ""} />
              <Input name="clientSecret" label="App client secret" type="password" placeholder={shop?.clientSecret ? "•••• saved — leave blank to keep" : ""} />
              <Input name="apiVersion" label="API version" defaultValue={shop?.apiVersion ?? ""} placeholder={SHOPIFY_API_VERSION} />
              <div className="sm:col-span-2"><Input name="accessToken" label="Or legacy access token (shpat_…)" type="password" placeholder={shop?.accessToken ? "•••• saved — leave blank to keep" : ""} /></div>
              <div className="self-end sm:col-span-2"><Button>Save &amp; sync</Button></div>
            </form>
          </Card>
        );
      })() : null}

      <Card title="Warehouses (ship-from)" className="mt-4">
        <Table head={["Warehouse", "Address", "TikTok warehouse", "Ship-from", ...(manage ? ["Approve"] : [])]}>
          {s.warehouses.map((w) => (
            <tr key={w.id}>
              <Td>{w.name}</Td>
              <Td className="text-xs">{w.addressLine1}, {w.city}, {w.state} {w.postalCode}</Td>
              <Td className="font-mono text-xs">{w.tiktokWarehouseId ?? "—"}</Td>
              <Td>{w.isApprovedShipFrom ? <Badge tone="ok">Approved</Badge> : <Badge tone="mute">Not approved</Badge>}</Td>
              {manage ? (
                <Td>
                  <form action={approveWarehouse} className="flex flex-wrap items-center gap-1">
                    <input type="hidden" name="supplierId" value={s.id} /><input type="hidden" name="warehouseId" value={w.id} />
                    {ttWarehouses.length ? (
                      <select name="tiktokWarehouseId" defaultValue={w.tiktokWarehouseId ?? ""} className="rounded border hairline bg-ink px-2 py-1 text-xs">
                        <option value="">— TikTok warehouse —</option>
                        {ttWarehouses.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.addressSummary ?? t.id})</option>)}
                      </select>
                    ) : <input name="tiktokWarehouseId" defaultValue={w.tiktokWarehouseId ?? ""} placeholder="TikTok warehouse id" className="w-36 rounded border hairline bg-ink px-2 py-1 text-xs" />}
                    <label className="flex items-center gap-1 text-xs"><input type="checkbox" name="approve" defaultChecked={w.isApprovedShipFrom} /> approved</label>
                    <button className="text-xs underline">Save</button>
                  </form>
                </Td>
              ) : null}
            </tr>
          ))}
        </Table>
        {manage ? (
          <form action={addWarehouse} className="mt-3 grid gap-2 sm:grid-cols-6 sm:items-end">
            <input type="hidden" name="supplierId" value={s.id} />
            <Input name="name" label="Name" required /><Input name="addressLine1" label="Street" required /><Input name="city" label="City" required /><Input name="state" label="State" required maxLength={2} /><Input name="postalCode" label="ZIP" required /><Button variant="ghost">Add warehouse</Button>
          </form>
        ) : null}
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Wholesale catalog (supplier's stock — not owned)">
          <p className="mb-2 text-xs text-silver-2">Items that are an <b>active source</b> for a dropship SKU sell from this count. Keep it current via a feed, connector, portal or signed webhook; unknown stock sells nothing.</p>
          <Table head={["Supplier SKU", "Name", ...(costs ? ["Wholesale"] : []), "Dropship SKU", "Supplier stock", "Updated", ...(canStock ? ["Set stock"] : [])]}>
            {s.catalog.map((ci) => {
              const fresh = ci.variants.length > 0 ? stockFreshness(ci.stockUpdatedAt, maxAge) : "fresh";
              const stale = fresh !== "fresh";
              return (
                <tr key={ci.id}>
                  <Td className="font-mono text-xs">{ci.supplierSku}</Td>
                  <Td>{ci.name}</Td>
                  {costs ? <Td className="num">{formatCents(ci.wholesaleCostCents)}</Td> : null}
                  <Td>{ci.variants.length ? <Badge tone="info">{ci.variants.map((v) => v.sku).join(", ")}</Badge> : <span className="text-mute">—</span>}</Td>
                  <Td>{ci.supplierReportedStock ?? <span className="text-mute">unknown</span>}</Td>
                  <Td className={`text-xs ${stale ? "text-warn" : "text-mute"}`}>{ci.stockUpdatedAt ? fmtDate(ci.stockUpdatedAt) : "never"}{fresh === "paused" ? " · paused (too old)" : stale ? " · aging" : ""}</Td>
                  {canStock ? (
                    <Td>
                      <form action={updateStockAction} className="flex gap-1">
                        <input type="hidden" name="supplierId" value={s.id} /><input type="hidden" name="catalogItemId" value={ci.id} />
                        <input name="quantity" inputMode="numeric" defaultValue={ci.supplierReportedStock ?? ""} className="w-16 rounded border hairline bg-ink px-2 py-1 text-xs" aria-label="Stock" />
                        <button className="text-xs underline">Save</button>
                      </form>
                    </Td>
                  ) : null}
                </tr>
              );
            })}
          </Table>
          {manage ? (
            <form action={addCatalogItem} className="mt-3 grid gap-2 sm:grid-cols-5 sm:items-end">
              <input type="hidden" name="supplierId" value={s.id} />
              <Input name="supplierSku" label="Supplier SKU" required /><Input name="name" label="Name" required /><Input name="wholesale" label="Wholesale $" required /><Input name="reportedStock" label="Reported stock" /><Button variant="ghost">Save</Button>
            </form>
          ) : null}
        </Card>
        <Card title="Quality inspections">
          <Table head={["Date", "Inspector", "Result", "Units", "Defects"]}>
            {s.inspections.map((q) => <tr key={q.id}><Td className="text-xs">{fmtDate(q.inspectedAt)}</Td><Td>{q.inspectorName}</Td><Td><Badge tone={q.result === "PASS" ? "ok" : q.result === "FAIL" ? "bad" : "warn"}>{q.result}</Badge></Td><Td>{q.unitsInspected}</Td><Td>{q.defects}</Td></tr>)}
          </Table>
          {manage ? (
            <form action={addInspection} className="mt-3 grid gap-2 sm:grid-cols-5 sm:items-end">
              <input type="hidden" name="supplierId" value={s.id} />
              <Input name="inspectorName" label="Inspector" required />
              <Select name="result" label="Result" options={[{ value: "PASS", label: "Pass" }, { value: "PARTIAL", label: "Partial" }, { value: "FAIL", label: "Fail" }]} />
              <Input name="unitsInspected" label="Units" defaultValue="0" /><Input name="defects" label="Defects" defaultValue="0" /><Button variant="ghost">Record</Button>
            </form>
          ) : null}
        </Card>
      </div>

      <Card title="Portal accounts (fulfillment partners)" className="mt-4">
        <ul className="mb-3 space-y-1 text-sm">{s.users.map((u) => <li key={u.id}>{u.name} — {u.email} {u.active ? "" : "(inactive)"}</li>)}{s.users.length === 0 ? <li className="text-mute">None.</li> : null}</ul>
        {can(user.role, "employees.manage") ? (
          <form action={addPortalUser} className="grid gap-2 sm:grid-cols-4 sm:items-end">
            <input type="hidden" name="supplierId" value={s.id} />
            <Input name="name" label="Name" required /><Input name="email" label="Email" type="email" required /><Input name="password" label="Temporary password (12+ chars)" type="password" required minLength={12} /><Button variant="ghost">Create portal login</Button>
          </form>
        ) : null}
      </Card>
    </>
  );
}
