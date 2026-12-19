import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { encryptJson, decryptJson } from "@/lib/crypto";
import { PermanentError, RetryableError } from "@/lib/errors";
import { notify } from "../notifications/notify";
import { enqueue } from "../jobs/queue";
import { applyStockCounts } from "../inventory/dropship";
import { connectorContext, connectorFor } from "./connectors";

/**
 * Automatic supplier inventory sync (dropship). BidOnIce *pulls* the supplier's stock on a
 * schedule from what the supplier already has:
 *   CSV_URL  — a CSV inventory feed (also a Google Sheet "published to the web" as CSV)
 *   JSON_URL — a JSON inventory feed
 *   SHOPIFY  — the supplier's Shopify store, via a Dev Dashboard app they create (read_products,
 *              read_inventory) using the client-credentials grant, or a legacy shpat_ token.
 * Counts are matched by the supplier's SKU, within that supplier's catalog only. A full feed is
 * authoritative: dropship items it no longer lists are set to 0. If a sync fails, the last counts
 * stay in place until they age past the max stock age, at which point those SKUs stop selling.
 */

export type FeedConfig =
  | { type: "CONNECTOR" } // the supplier's connector reports stock (e.g. CJ's stock API)
  | { type: "CSV_URL" | "JSON_URL"; url: string; authHeader?: string; authValue?: string; skuField: string; qtyField: string; itemsPath?: string }
  | { type: "SHOPIFY"; shopDomain: string; accessToken?: string; clientId?: string; clientSecret?: string; apiVersion?: string };

export const SHOPIFY_API_VERSION = "2026-10"; // latest stable per shopify.dev (supported until Oct 2027)
const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

/** Rejects non-HTTPS URLs and obvious internal/private hosts (the owner configures these URLs). */
export function assertPublicHttps(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PermanentError("Not a valid URL");
  }
  if (u.protocol !== "https:") throw new PermanentError("Inventory feeds must use HTTPS");
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const privateHost =
    h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h === "0.0.0.0" || h === "::1" ||
    /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h);
  if (privateHost) throw new PermanentError("Inventory feeds must be on a public host");
  return u;
}

export function validateFeedConfig(c: FeedConfig): FeedConfig {
  if (c.type === "CONNECTOR") return c;
  if (c.type === "SHOPIFY") {
    const shop = c.shopDomain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) throw new PermanentError("Shopify store must be the store's xxxxx.myshopify.com domain");
    if (!c.accessToken && !(c.clientId && c.clientSecret)) throw new PermanentError("Provide the app's client ID and secret (or a legacy access token)");
    if (c.apiVersion && !/^\d{4}-\d{2}$/.test(c.apiVersion)) throw new PermanentError("API version looks like 2026-10");
    return { ...c, shopDomain: shop };
  }
  assertPublicHttps(c.url);
  if (!c.skuField.trim() || !c.qtyField.trim()) throw new PermanentError("Name the SKU and quantity columns");
  if (c.authHeader && !/^[A-Za-z0-9-]{1,60}$/.test(c.authHeader)) throw new PermanentError("Auth header name is invalid");
  return { ...c, skuField: c.skuField.trim(), qtyField: c.qtyField.trim(), itemsPath: c.itemsPath?.trim() || undefined };
}

export async function saveFeedConfig(userId: string, supplierId: string, config: FeedConfig | null, opts: { intervalMinutes: number; bufferUnits: number }) {
  if (opts.intervalMinutes < 5 || opts.intervalMinutes > 1440) throw new PermanentError("Sync interval must be 5–1440 minutes");
  if (opts.bufferUnits < 0 || opts.bufferUnits > 1000) throw new PermanentError("Buffer must be 0–1000 units");
  const valid = config ? validateFeedConfig(config) : null;
  await prisma.supplier.update({
    where: { id: supplierId },
    data: {
      stockFeedType: valid?.type ?? null,
      stockFeedConfigEnc: valid ? encryptJson(valid) : null,
      stockFeedIntervalMinutes: opts.intervalMinutes,
      stockBufferUnits: opts.bufferUnits,
      ...(valid ? {} : { lastStockSyncOk: null, lastStockSyncMessage: null, stockSyncFailures: 0 }),
    },
  });
  await audit({ actorUserId: userId, action: valid ? "supplier.stock_feed_configured" : "supplier.stock_feed_removed", entityType: "Supplier", entityId: supplierId, metadata: { type: valid?.type ?? null, intervalMinutes: opts.intervalMinutes, bufferUnits: opts.bufferUnits } });
}

export function loadFeedConfig(supplier: { stockFeedConfigEnc: string | null }): FeedConfig | null {
  return decryptJson<FeedConfig>(supplier.stockFeedConfigEnc);
}

// ───────────── fetching & parsing ─────────────

async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  assertPublicHttps(url);
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "text/csv, application/json, */*", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "follow" });
  } catch {
    throw new RetryableError("Inventory feed did not respond");
  }
  if (res.url) assertPublicHttps(res.url); // a redirect must not lead to an internal host
  if (res.status === 401 || res.status === 403) throw new PermanentError(`Inventory feed refused access (HTTP ${res.status}) — check the credentials`);
  if (res.status === 404) throw new PermanentError("Inventory feed not found (HTTP 404) — check the URL");
  if (!res.ok) throw new RetryableError(`Inventory feed HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_BYTES) throw new PermanentError("Inventory feed is larger than 10 MB");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new PermanentError("Inventory feed is larger than 10 MB");
  return buf.toString("utf8");
}

/** Minimal RFC 4180 CSV parser: quoted fields, escaped quotes, CRLF; delimiter auto-detected (, ; tab). */
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^\uFEFF/, "");
  const firstLine = t.slice(0, t.search(/\r?\n/) === -1 ? t.length : t.search(/\r?\n/));
  const delim = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delim) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && t[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

function parseQty(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : null;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Math.max(0, Math.floor(Number(s)));
}

type Parsed = { counts: Map<string, number>; rows: number; skipped: number };

function add(p: Parsed, sku: unknown, qty: unknown) {
  p.rows++;
  const k = typeof sku === "number" ? String(sku) : typeof sku === "string" ? sku.trim() : "";
  const q = parseQty(qty);
  if (!k || q === null) { p.skipped++; return; }
  p.counts.set(k, (p.counts.get(k) ?? 0) + q); // same SKU on several rows (e.g. locations) is summed
}

export function countsFromCsv(text: string, skuField: string, qtyField: string): Parsed {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new PermanentError("Inventory feed is empty");
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const si = header.indexOf(skuField.toLowerCase());
  const qi = header.indexOf(qtyField.toLowerCase());
  if (si < 0 || qi < 0) throw new PermanentError(`Feed columns not found. Expected "${skuField}" and "${qtyField}"; feed has: ${rows[0].slice(0, 12).join(", ")}`);
  const p: Parsed = { counts: new Map(), rows: 0, skipped: 0 };
  for (const r of rows.slice(1)) add(p, r[si], r[qi]);
  return p;
}

const pick = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((a, k) => (a && typeof a === "object" ? (a as Record<string, unknown>)[k] : undefined), o);

export function countsFromJson(text: string, skuField: string, qtyField: string, itemsPath?: string): Parsed {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new PermanentError("Inventory feed is not valid JSON");
  }
  const list = itemsPath ? pick(data, itemsPath) : data;
  if (!Array.isArray(list)) throw new PermanentError(itemsPath ? `No list found at "${itemsPath}"` : "Expected a JSON list of items (or set the items path)");
  const p: Parsed = { counts: new Map(), rows: 0, skipped: 0 };
  for (const it of list) add(p, pick(it, skuField), pick(it, qtyField));
  return p;
}

async function shopifyToken(c: Extract<FeedConfig, { type: "SHOPIFY" }>): Promise<string> {
  if (c.accessToken && !(c.clientId && c.clientSecret)) return c.accessToken;
  // Client-credentials grant (apps created in the Shopify Dev Dashboard); tokens last ~24h.
  let res: Response;
  try {
    res = await fetch(`https://${c.shopDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: c.clientId!, client_secret: c.clientSecret!, grant_type: "client_credentials" }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new RetryableError("Shopify did not respond");
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new PermanentError("Shopify rejected the app's client ID/secret");
  if (!res.ok) throw new RetryableError(`Shopify token HTTP ${res.status}`);
  const j = (await res.json().catch(() => ({}))) as { access_token?: string };
  if (!j.access_token) throw new RetryableError("Shopify returned no access token");
  return j.access_token;
}

export async function countsFromShopify(c: Extract<FeedConfig, { type: "SHOPIFY" }>): Promise<Parsed> {
  const token = await shopifyToken(c);
  const url = `https://${c.shopDomain}/admin/api/${c.apiVersion || SHOPIFY_API_VERSION}/graphql.json`;
  const query = `query Stock($after: String) { productVariants(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes { sku inventoryQuantity } } }`;
  const p: Parsed = { counts: new Map(), rows: 0, skipped: 0 };
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    let body: { data?: { productVariants?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ sku: string | null; inventoryQuantity: number | null }> } }; errors?: Array<{ message?: string; extensions?: { code?: string } }> } = {};
    for (let attempt = 0; attempt < 4; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Access-Token": token }, body: JSON.stringify({ query, variables: { after } }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        throw new RetryableError("Shopify did not respond");
      }
      if (res.status === 401 || res.status === 403) throw new PermanentError("Shopify refused access — the app needs read_products and read_inventory");
      if (res.status === 429) { await new Promise((r) => setTimeout(r, 2000)); continue; }
      if (!res.ok) throw new RetryableError(`Shopify HTTP ${res.status}`);
      body = (await res.json()) as typeof body;
      if (body.errors?.some((e) => e.extensions?.code === "THROTTLED")) { await new Promise((r) => setTimeout(r, 2000)); continue; }
      break;
    }
    if (body.errors?.length) throw new PermanentError(`Shopify error: ${body.errors[0].message ?? body.errors[0].extensions?.code ?? "unknown"}`);
    const conn = body.data?.productVariants;
    if (!conn) throw new RetryableError("Shopify returned no data");
    for (const n of conn.nodes) {
      if (!n.sku) { p.rows++; p.skipped++; continue; }
      add(p, n.sku, n.inventoryQuantity ?? 0);
    }
    if (!conn.pageInfo.hasNextPage) return p;
    after = conn.pageInfo.endCursor;
  }
  throw new PermanentError("Shopify store has more than 25,000 variants; ask the supplier for a CSV feed instead");
}

export async function fetchFeedCounts(c: FeedConfig): Promise<Parsed> {
  if (c.type === "CONNECTOR") throw new PermanentError("Connector stock is fetched by syncSupplierStockFeed");
  if (c.type === "SHOPIFY") return countsFromShopify(c);
  const text = await fetchText(c.url, c.authHeader && c.authValue ? { [c.authHeader]: c.authValue } : {});
  return c.type === "CSV_URL" ? countsFromCsv(text, c.skuField, c.qtyField) : countsFromJson(text, c.skuField, c.qtyField, c.itemsPath);
}

// ───────────── sync job ─────────────

/** Pulls one supplier's feed and applies it. Never throws for feed problems: records them instead. */
export async function syncSupplierStockFeed(supplierId: string) {
  const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } });
  const config = loadFeedConfig(supplier);
  if (!config || !supplier.stockFeedType) return { ok: false, message: "No inventory sync configured" };
  try {
    if (config.type === "CONNECTOR") {
      // Pull-per-SKU APIs have rate/points limits: refresh the SKUs we sell, oldest counts first.
      const connector = connectorFor(supplier);
      if (!connector.fetchInventory) throw new PermanentError(`${connector.label} cannot report inventory`);
      const items = await prisma.supplierCatalogItem.findMany({ where: { supplierId, offers: { some: { status: "ACTIVE" } } }, orderBy: [{ stockUpdatedAt: { sort: "asc", nulls: "first" } }], take: 40, select: { supplierSku: true } });
      const counts = await connector.fetchInventory(connectorContext(supplier), items.map((i) => i.supplierSku));
      const r = await applyStockCounts(supplierId, counts, { via: "FEED", missingAsZero: false });
      const message = `${connector.label}: refreshed ${counts.size} of ${items.length} SKU(s), ${r.changed} changed.`;
      await prisma.supplier.update({ where: { id: supplierId }, data: { lastStockSyncAt: clock.now(), lastStockSyncOk: true, lastStockSyncMessage: message, stockSyncFailures: 0 } });
      return { ok: true, message, ...r };
    }
    const parsed = await fetchFeedCounts(config);
    if (parsed.counts.size === 0) throw new PermanentError(`Feed had ${parsed.rows} row(s) but no usable SKU/quantity pairs`);
    // A full feed is authoritative: dropship items it no longer lists go to 0.
    const r = await applyStockCounts(supplierId, parsed.counts, { via: "FEED", missingAsZero: true });
    const message = `Synced ${parsed.counts.size} SKU(s): ${r.matched} matched your catalog, ${r.changed} changed${r.missing.length ? `, ${r.missing.length} missing → 0 (${r.missing.slice(0, 5).join(", ")})` : ""}${parsed.skipped ? `, ${parsed.skipped} row(s) skipped` : ""}.`;
    await prisma.supplier.update({ where: { id: supplierId }, data: { lastStockSyncAt: clock.now(), lastStockSyncOk: true, lastStockSyncMessage: message.slice(0, 500), stockSyncFailures: 0 } });
    return { ok: true, message, ...r };
  } catch (e) {
    const message = e instanceof Error ? e.message.slice(0, 300) : "Unknown error";
    const failures = supplier.stockSyncFailures + 1;
    await prisma.supplier.update({ where: { id: supplierId }, data: { lastStockSyncAt: clock.now(), lastStockSyncOk: false, lastStockSyncMessage: message, stockSyncFailures: failures } });
    if (failures >= 3) {
      await notify({ type: "dropship.sync_failed", severity: failures >= 6 ? "CRITICAL" : "WARNING", title: `Inventory sync failing: ${supplier.name}`, body: `${failures} attempts in a row failed: ${message}. Last good counts stay in use until they pass the max stock age; then those SKUs stop selling.`, entityType: "Supplier", entityId: supplierId, dedupeKey: `sync-failed:${supplierId}:${clock.now().toISOString().slice(0, 13)}`, audience: ["OWNER", "MANAGER"] });
    }
    return { ok: false, message };
  }
}

/** Scheduled every minute: queues each configured supplier whose sync interval has elapsed. */
export async function enqueueDueStockFeeds() {
  const suppliers = await prisma.supplier.findMany({ where: { stockFeedType: { not: null }, active: true }, select: { id: true, lastStockSyncAt: true, stockFeedIntervalMinutes: true } });
  let queued = 0;
  for (const s of suppliers) {
    const due = !s.lastStockSyncAt || clock.ms() - s.lastStockSyncAt.getTime() >= s.stockFeedIntervalMinutes * MINUTE;
    if (due && (await enqueue("supplier.stock.sync", { supplierId: s.id }, { idempotencyKey: `supplier.stock.sync:${s.id}`, priority: 30 }))) queued++;
  }
  return queued;
}
