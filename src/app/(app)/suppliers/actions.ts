"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { decryptJson, encrypt, encryptJson, randomToken } from "@/lib/crypto";
import { formAction, zBool, zCents, zId, zInt } from "@/lib/actions";
import { hashPassword } from "@/lib/auth/password";
import { remirrorSupplier, updateSupplierStock } from "@/server/inventory/dropship";
import { enqueue } from "@/server/jobs/queue";
import { CONNECTORS, connectorContext, connectorFor } from "@/server/suppliers/connectors";
import { loadFeedConfig, saveFeedConfig, syncSupplierStockFeed, type FeedConfig } from "@/server/suppliers/stock-feed";

export const createSupplier = formAction("suppliers.manage", z.object({ name: z.string().min(2).max(120), contactName: z.string().max(120).optional(), email: z.string().email().optional().or(z.literal("")), phone: z.string().max(40).optional(), website: z.string().max(200).optional() }), async (i, user) => {
  const slug = i.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) + "-" + randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, "");
  const s = await prisma.supplier.create({ data: { ...i, email: i.email || null, slug } });
  await audit({ actorUserId: user.id, action: "supplier.created", entityType: "Supplier", entityId: s.id });
  return `Supplier profile created (not a confirmed partner until you record authorization).`;
}, { path: "/suppliers" });

export const updateSupplier = formAction("suppliers.manage", z.object({
  id: zId, contactName: z.string().max(120).optional(), email: z.string().max(200).optional(), phone: z.string().max(40).optional(), website: z.string().max(200).optional(),
  fulfillmentFee: zCents, shippingFee: zCents, packagingFee: zCents, minimumOrderQty: zInt.pipe(z.number().min(1)), processingTimeHours: zInt.pipe(z.number().min(1).max(720)),
  returnPolicy: z.string().max(2000).optional(), replacementPolicy: z.string().max(2000).optional(), notes: z.string().max(2000).optional(),
}), async (i, user) => {
  await prisma.supplier.update({ where: { id: i.id }, data: { contactName: i.contactName, email: i.email, phone: i.phone, website: i.website, fulfillmentFeeCents: i.fulfillmentFee, shippingFeeCents: i.shippingFee, packagingFeeCents: i.packagingFee, minimumOrderQty: i.minimumOrderQty, processingTimeHours: i.processingTimeHours, returnPolicy: i.returnPolicy, replacementPolicy: i.replacementPolicy, notes: i.notes } });
  await audit({ actorUserId: user.id, action: "supplier.updated", entityType: "Supplier", entityId: i.id });
  return "Supplier updated.";
}, { path: (i) => `/suppliers/${i.id}` });

export const updateIntegration = formAction("suppliers.manage", z.object({
  id: zId,
  integrationMethod: z.enum(["API", "PORTAL", "WEBHOOK", "FILE_EXPORT", "MANUAL"]),
  integrationStatus: z.enum(["NOT_CONFIGURED", "PENDING_AUTHORIZATION", "SANDBOX", "ACTIVE", "SUSPENDED"]),
  partnershipConfirmed: zBool, partnershipEvidence: z.string().max(1000).optional(), approvedForCustomerData: zBool,
  baseUrl: z.string().max(300).optional(), authHeader: z.string().max(60).optional(), authValue: z.string().max(500).optional(), rotateWebhookSecret: zBool,
}), async (i, user) => {
  if (i.integrationStatus === "ACTIVE" && (!i.partnershipConfirmed || !i.partnershipEvidence || i.partnershipEvidence.length < 10)) {
    throw new Error("A supplier can only be ACTIVE after you confirm the partnership and record evidence (signed agreement, date, contact).");
  }
  if (i.baseUrl && !i.baseUrl.startsWith("https://")) throw new Error("Supplier endpoints must use HTTPS.");
  const current = await prisma.supplier.findUniqueOrThrow({ where: { id: i.id } });
  let newSecret: string | null = null;
  const data: Record<string, unknown> = {
    integrationMethod: i.integrationMethod, integrationStatus: i.integrationStatus, partnershipConfirmed: i.partnershipConfirmed, partnershipEvidence: i.partnershipEvidence || null,
    partnershipConfirmedAt: i.partnershipConfirmed && !current.partnershipConfirmed ? clock.now() : current.partnershipConfirmedAt, approvedForCustomerData: i.approvedForCustomerData,
  };
  if (i.baseUrl) data.apiConfigEnc = encryptJson({ baseUrl: i.baseUrl, authHeader: i.authHeader || undefined, authValue: i.authValue || undefined });
  if (i.rotateWebhookSecret) {
    newSecret = randomToken(32);
    data.webhookSecretEnc = encrypt(newSecret);
  }
  await prisma.supplier.update({ where: { id: i.id }, data });
  await audit({ actorUserId: user.id, action: "supplier.integration_updated", entityType: "Supplier", entityId: i.id, metadata: { method: i.integrationMethod, status: i.integrationStatus, partnershipConfirmed: i.partnershipConfirmed, secretRotated: Boolean(newSecret) } });
  return newSecret ? `Saved. New webhook signing secret (shown once — give it to the supplier securely): ${newSecret}` : "Integration settings saved.";
}, { path: (i) => `/suppliers/${i.id}` });

export const addWarehouse = formAction("suppliers.manage", z.object({ supplierId: zId, name: z.string().min(2).max(120), addressLine1: z.string().min(3).max(200), city: z.string().min(2).max(80), state: z.string().length(2), postalCode: z.string().min(5).max(10), timezone: z.string().max(60).optional() }), async (i, user) => {
  const w = await prisma.warehouse.create({ data: { ...i, state: i.state.toUpperCase(), timezone: i.timezone || "America/New_York" } });
  await audit({ actorUserId: user.id, action: "warehouse.created", entityType: "Warehouse", entityId: w.id });
  return "Warehouse added (not yet approved as a ship-from location).";
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const approveWarehouse = formAction("suppliers.manage", z.object({ supplierId: zId, warehouseId: zId, tiktokWarehouseId: z.string().max(64).optional(), approve: zBool }), async (i, user) => {
  if (i.approve && !i.tiktokWarehouseId) throw new Error("Map the warehouse to the TikTok warehouse it is registered as before approving it as ship-from.");
  await prisma.warehouse.update({ where: { id: i.warehouseId }, data: { tiktokWarehouseId: i.tiktokWarehouseId || null, isApprovedShipFrom: i.approve, approvedAt: i.approve ? clock.now() : null, approvedById: i.approve ? user.id : null } });
  await audit({ actorUserId: user.id, action: i.approve ? "warehouse.approved_ship_from" : "warehouse.unapproved", entityType: "Warehouse", entityId: i.warehouseId, metadata: { tiktokWarehouseId: i.tiktokWarehouseId } });
  return "Warehouse ship-from settings saved.";
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const addCatalogItem = formAction("suppliers.manage", z.object({ supplierId: zId, supplierSku: z.string().min(1).max(64), name: z.string().min(2).max(200), category: z.string().max(40).optional(), wholesale: zCents, reportedStock: z.string().max(10).optional() }), async (i, user) => {
  if (i.reportedStock && !/^\d+$/.test(i.reportedStock)) throw new Error("Reported stock must be a whole number.");
  const item = await prisma.supplierCatalogItem.upsert({
    where: { supplierId_supplierSku: { supplierId: i.supplierId, supplierSku: i.supplierSku } },
    create: { supplierId: i.supplierId, supplierSku: i.supplierSku, name: i.name, category: i.category, wholesaleCostCents: i.wholesale },
    update: { name: i.name, category: i.category, wholesaleCostCents: i.wholesale },
  });
  // A dropship SKU's cost follows the supplier's current wholesale price (new orders only; past order costs are snapshots).
  await prisma.productVariant.updateMany({ where: { supplierCatalogItemId: item.id, fulfillmentType: "DROPSHIP" }, data: { wholesaleCostCents: i.wholesale } });
  const affected = await prisma.supplierOffer.findMany({ where: { catalogItemId: item.id }, select: { variantId: true } });
  if (affected.length) await enqueue("pricing.check", { variantIds: affected.map((a) => a.variantId) });
  if (i.reportedStock) await updateSupplierStock({ catalogItemId: item.id, quantity: Number(i.reportedStock), actorUserId: user.id, via: "STAFF" });
  await audit({ actorUserId: user.id, action: "supplier.catalog_item", entityType: "Supplier", entityId: i.supplierId, metadata: { supplierSku: i.supplierSku } });
  return "Catalog item saved.";
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const updateStockAction = formAction("inventory.manage", z.object({ supplierId: zId, catalogItemId: zId, quantity: zInt.pipe(z.number().min(0).max(1_000_000)) }), async (i, user) => {
  const r = await updateSupplierStock({ catalogItemId: i.catalogItemId, supplierId: i.supplierId, quantity: i.quantity, actorUserId: user.id, via: "STAFF" });
  return r.shortfalls ? "Stock saved — WARNING: it is now below units already committed to paid orders (see alerts)." : "Supplier stock updated.";
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const addInspection = formAction("suppliers.manage", z.object({ supplierId: zId, inspectorName: z.string().min(2).max(80), result: z.enum(["PASS", "FAIL", "PARTIAL"]), unitsInspected: zInt.pipe(z.number().min(0)), defects: zInt.pipe(z.number().min(0)), notes: z.string().max(1000).optional() }), async (i, user) => {
  await prisma.qualityInspection.create({ data: { ...i, inspectedAt: clock.now() } });
  await audit({ actorUserId: user.id, action: "supplier.inspection", entityType: "Supplier", entityId: i.supplierId, metadata: { result: i.result } });
  return "Inspection recorded.";
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const addPortalUser = formAction("employees.manage", z.object({ supplierId: zId, name: z.string().min(2).max(80), email: z.string().email(), password: z.string().min(12).max(200) }), async (i, user) => {
  const u = await prisma.user.create({ data: { name: i.name, email: i.email.toLowerCase(), role: "FULFILLMENT_PARTNER", supplierId: i.supplierId, passwordHash: await hashPassword(i.password) } });
  await audit({ actorUserId: user.id, action: "user.created", entityType: "User", entityId: u.id, metadata: { role: "FULFILLMENT_PARTNER", supplierId: i.supplierId } });
  return `Portal account created for ${u.email}. They can only see this supplier's assignments.`;
}, { path: (i) => `/suppliers/${i.supplierId}` });

// ── Automatic inventory sync (dropship) ──
export const saveStockFeedAction = formAction("suppliers.manage", z.object({
  supplierId: zId,
  type: z.enum(["NONE", "CSV_URL", "JSON_URL", "SHOPIFY", "CONNECTOR"]),
  url: z.string().max(2000).optional(), skuField: z.string().max(100).optional(), qtyField: z.string().max(100).optional(), itemsPath: z.string().max(100).optional(),
  authHeader: z.string().max(60).optional(), authValue: z.string().max(2000).optional(),
  shopDomain: z.string().max(200).optional(), clientId: z.string().max(200).optional(), clientSecret: z.string().max(500).optional(), accessToken: z.string().max(500).optional(), apiVersion: z.string().max(10).optional(),
  intervalMinutes: zInt, bufferUnits: zInt,
}), async (i, user) => {
  const current = await prisma.supplier.findUniqueOrThrow({ where: { id: i.supplierId } });
  const prev = loadFeedConfig(current);
  let config: FeedConfig | null = null;
  // Secrets left blank keep their saved values (they are never sent back to the browser).
  if (i.type === "CSV_URL" || i.type === "JSON_URL") {
    const p = prev && (prev.type === "CSV_URL" || prev.type === "JSON_URL") ? prev : null;
    config = { type: i.type, url: i.url?.trim() || p?.url || "", skuField: i.skuField || "sku", qtyField: i.qtyField || "quantity", itemsPath: i.itemsPath, authHeader: i.authHeader || undefined, authValue: i.authValue || (i.authHeader && p?.authHeader === i.authHeader ? p.authValue : undefined) };
  } else if (i.type === "CONNECTOR") {
    config = { type: "CONNECTOR" };
  } else if (i.type === "SHOPIFY") {
    const p = prev && prev.type === "SHOPIFY" ? prev : null;
    config = { type: "SHOPIFY", shopDomain: i.shopDomain || p?.shopDomain || "", clientId: i.clientId || p?.clientId, clientSecret: i.clientSecret || p?.clientSecret, accessToken: i.accessToken || p?.accessToken, apiVersion: i.apiVersion || undefined };
  }
  await saveFeedConfig(user.id, i.supplierId, config, { intervalMinutes: i.intervalMinutes, bufferUnits: i.bufferUnits });
  if (current.stockBufferUnits !== i.bufferUnits) await remirrorSupplier(i.supplierId);
  if (!config) return "Automatic inventory sync turned off.";
  const r = await syncSupplierStockFeed(i.supplierId);
  if (!r.ok) throw new Error(`Settings saved, but the first sync failed: ${r.message}`);
  return `Saved and synced. ${r.message}`;
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const syncStockNowAction = formAction("suppliers.manage", z.object({ supplierId: zId }), async (i) => {
  const r = await syncSupplierStockFeed(i.supplierId);
  if (!r.ok) throw new Error(`Sync failed: ${r.message}`);
  return r.message;
}, { path: (i) => `/suppliers/${i.supplierId}` });

// ── Supplier connector (which system talks to this supplier) ──
export const saveConnectorAction = formAction("suppliers.manage", z.object({ supplierId: zId, connectorKey: z.string().max(40) }).passthrough(), async (i, user) => {
  const connector = CONNECTORS[i.connectorKey];
  if (!connector) throw new Error("Unknown connector");
  const current = await prisma.supplier.findUniqueOrThrow({ where: { id: i.supplierId } });
  const prev = current.connectorKey === connector.key ? (decryptJson<Record<string, string>>(current.connectorConfigEnc) ?? {}) : {};
  const raw = i as Record<string, unknown>;
  const config: Record<string, string> = {};
  for (const fld of connector.configFields) {
    const v = typeof raw[`cfg_${fld.name}`] === "string" ? String(raw[`cfg_${fld.name}`]).trim().slice(0, 500) : "";
    // Secrets left blank keep their saved value (they are never sent back to the browser).
    config[fld.name] = v || (fld.secret ? (prev[fld.name] ?? "") : "");
  }
  await prisma.supplier.update({
    where: { id: i.supplierId },
    data: { connectorKey: connector.key, connectorConfigEnc: connector.configFields.length ? encryptJson(config) : null, ...(current.connectorKey !== connector.key ? { connectorStateEnc: null } : {}) },
  });
  await audit({ actorUserId: user.id, action: "supplier.connector_configured", entityType: "Supplier", entityId: i.supplierId, metadata: { connector: connector.key, fields: Object.keys(config).filter((k) => config[k]) } });
  const missing = connector.configFields.filter((f) => f.required && !config[f.name]).map((f) => f.label);
  return missing.length ? `Saved. Still needed: ${missing.join(", ")}.` : "Connector saved. Use “Test connection” to check the credentials.";
}, { path: (i) => `/suppliers/${i.supplierId}` });

export const testConnectorAction = formAction("suppliers.manage", z.object({ supplierId: zId }), async (i, user) => {
  const s = await prisma.supplier.findUniqueOrThrow({ where: { id: i.supplierId } });
  const connector = connectorFor(s);
  if (!connector.verifyConnection) return "This connector has no remote system to test (portal / webhook / file / manual).";
  const r = await connector.verifyConnection(connectorContext(s));
  await audit({ actorUserId: user.id, action: "supplier.connector_tested", entityType: "Supplier", entityId: s.id, metadata: { connector: connector.key, ok: r.ok } });
  // A successful credential check does not make the integration "connected": order flows stay untested until verified.
  return `${r.message} Order, label and status flows remain untested until a supervised test order succeeds.`;
}, { path: (i) => `/suppliers/${i.supplierId}` });

// ── Supplier payments (for payables) ──
export const recordPaymentAction = formAction("finance.view", z.object({ supplierId: zId, amount: zCents.pipe(z.number().min(1)), paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reference: z.string().max(120).optional(), note: z.string().max(300).optional() }), async (i, user) => {
  const p = await prisma.supplierPayment.create({ data: { supplierId: i.supplierId, amountCents: i.amount, paidAt: new Date(`${i.paidOn}T12:00:00Z`), reference: i.reference || null, note: i.note || null, createdById: user.id } });
  await audit({ actorUserId: user.id, action: "supplier.payment_recorded", entityType: "Supplier", entityId: i.supplierId, metadata: { paymentId: p.id, amountCents: i.amount } });
  return "Payment recorded.";
}, { path: (i) => `/suppliers/${i.supplierId}` });
