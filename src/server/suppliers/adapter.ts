import { createHmac } from "node:crypto";
import { decryptJson, decrypt } from "@/lib/crypto";
import { PermanentError, RetryableError, TimeoutError } from "@/lib/errors";
import { clock } from "@/lib/clock";
import type { Supplier } from "@/generated/prisma/client";
import type { SupplierIntegrationMethod } from "@/generated/prisma/enums";

/**
 * What a supplier receives. Deliberately excludes selling prices, margins, revenue, buyer
 * identity and other suppliers' data. The shipping label (which carries the address TikTok
 * printed) is only reachable through an authenticated portal page or a short-lived signed URL.
 */
export type FulfillmentPayload = {
  assignmentId: string;
  packageRef: string;
  shipBy: string | null;
  simulated: boolean;
  warehouse: { id: string; name: string };
  items: Array<{ sku: string; supplierSku: string | null; title: string; quantity: number; imageUrl: string | null; specs: string }>;
  label: { trackingNumber: string | null; carrier: string | null; downloadUrl: string | null; expiresAt: string | null };
  packing: { weightGrams: number | null; dimensionsCm: string | null; instructions: string };
};

export type DispatchResult = { externalRef?: string; note?: string };

export interface SupplierAdapter {
  readonly method: SupplierIntegrationMethod;
  send(supplier: Supplier, payload: FulfillmentPayload): Promise<DispatchResult>;
  cancel(supplier: Supplier, assignmentId: string, externalRef: string | null, reason: string): Promise<void>;
}

/** PORTAL / MANUAL / FILE_EXPORT: the assignment becomes visible in the supplier portal or export; nothing is sent externally. */
const internalAdapter = (method: SupplierIntegrationMethod): SupplierAdapter => ({
  method,
  async send() {
    return { note: method === "MANUAL" ? "Manual fallback: a manager must forward this assignment to the supplier." : method === "FILE_EXPORT" ? "Included in the next bulk export file." : "Visible in supplier portal." };
  },
  async cancel() {
    /* status change is visible in portal / next export */
  },
});

type ApiConfig = { baseUrl: string; authHeader?: string; authValue?: string; createPath?: string; cancelPath?: string };

async function postJson(url: string, body: unknown, headers: Record<string, string>) {
  if (!url.startsWith("https://")) throw new PermanentError("Supplier endpoints must use HTTPS");
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new TimeoutError("Supplier endpoint did not respond");
  }
  if (res.status === 429 || res.status >= 500) throw new RetryableError(`Supplier endpoint HTTP ${res.status}`);
  if (res.status >= 400) throw new PermanentError(`Supplier rejected request: HTTP ${res.status}`);
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

/** Signed outbound webhook. Supplier verifies X-BidOnIce-Signature = hex(HMAC_SHA256(secret, ts + "." + body)). */
export function signSupplierBody(secret: string, ts: string, body: string) {
  return createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
}

const webhookAdapter: SupplierAdapter = {
  method: "WEBHOOK",
  async send(supplier, payload) {
    const cfg = decryptJson<ApiConfig>(supplier.apiConfigEnc);
    if (!cfg?.baseUrl || !supplier.webhookSecretEnc) throw new PermanentError(`Supplier ${supplier.name} webhook is not configured`);
    const secret = decrypt(supplier.webhookSecretEnc);
    const body = JSON.stringify({ event: "fulfillment.requested", data: payload });
    const ts = String(Math.floor(clock.ms() / 1000));
    const r = await postJson(cfg.baseUrl, JSON.parse(body), { "X-BidOnIce-Timestamp": ts, "X-BidOnIce-Signature": signSupplierBody(secret, ts, body), "Idempotency-Key": payload.assignmentId });
    return { externalRef: typeof r.id === "string" ? r.id : undefined };
  },
  async cancel(supplier, assignmentId, externalRef, reason) {
    const cfg = decryptJson<ApiConfig>(supplier.apiConfigEnc);
    if (!cfg?.baseUrl || !supplier.webhookSecretEnc) return;
    const secret = decrypt(supplier.webhookSecretEnc);
    const body = JSON.stringify({ event: "fulfillment.cancelled", data: { assignmentId, externalRef, reason } });
    const ts = String(Math.floor(clock.ms() / 1000));
    await postJson(cfg.baseUrl, JSON.parse(body), { "X-BidOnIce-Timestamp": ts, "X-BidOnIce-Signature": signSupplierBody(secret, ts, body) });
  },
};

/** Generic REST supplier API. Map to a specific supplier's documented API once they authorize access. */
const apiAdapter: SupplierAdapter = {
  method: "API",
  async send(supplier, payload) {
    const cfg = decryptJson<ApiConfig>(supplier.apiConfigEnc);
    if (!cfg?.baseUrl) throw new PermanentError(`Supplier ${supplier.name} API is not configured`);
    const headers: Record<string, string> = { "Idempotency-Key": payload.assignmentId };
    if (cfg.authHeader && cfg.authValue) headers[cfg.authHeader] = cfg.authValue;
    const r = await postJson(new URL(cfg.createPath ?? "/fulfillment-requests", cfg.baseUrl).toString(), payload, headers);
    return { externalRef: typeof r.id === "string" ? r.id : undefined };
  },
  async cancel(supplier, assignmentId, externalRef, reason) {
    const cfg = decryptJson<ApiConfig>(supplier.apiConfigEnc);
    if (!cfg?.baseUrl) return;
    const headers: Record<string, string> = {};
    if (cfg.authHeader && cfg.authValue) headers[cfg.authHeader] = cfg.authValue;
    await postJson(new URL(cfg.cancelPath ?? "/fulfillment-requests/cancel", cfg.baseUrl).toString(), { assignmentId, externalRef, reason }, headers);
  },
};

/** DEMO mode: records the dispatch without contacting anyone. */
export const simulatedAdapter: SupplierAdapter = {
  method: "MANUAL",
  async send() {
    return { externalRef: `SIM-DISPATCH-${Math.floor(clock.ms() / 1000)}`, note: "SIMULATED dispatch (Demo Mode) — supplier was not contacted." };
  },
  async cancel() {},
};

/** Test hook: lets tests/simulation inject supplier failures. */
export const supplierFaults: { failRate: number; rng: () => number; rejectSkus: Set<string> } = { failRate: 0, rng: Math.random, rejectSkus: new Set() };

export function adapterFor(method: SupplierIntegrationMethod, simulated: boolean): SupplierAdapter {
  if (simulated) {
    return {
      ...simulatedAdapter,
      async send(s, p) {
        if (supplierFaults.failRate > 0 && supplierFaults.rng() < supplierFaults.failRate) throw new RetryableError("SIMULATED supplier endpoint error (503)");
        return simulatedAdapter.send(s, p);
      },
    };
  }
  switch (method) {
    case "API":
      return apiAdapter;
    case "WEBHOOK":
      return webhookAdapter;
    default:
      return internalAdapter(method);
  }
}
