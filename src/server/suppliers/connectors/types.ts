import type { Supplier } from "@/generated/prisma/client";
import type { TtsRecipient } from "../../tiktok/types";
import type { FulfillmentPayload } from "../adapter";

/**
 * Standard supplier connector. Every supplier — CJdropshipping, NUOYA, a domestic wholesaler or a
 * future partner — plugs in through this one shape, so the core never depends on a single company.
 * A supplier record chooses its connector by key; adding a supplier needs no code.
 */
export type Capability = "products" | "inventory" | "costs" | "orderSubmit" | "orderAck" | "labelTransfer" | "tracking" | "cancel" | "statusUpdates";

/**
 * supported           — implemented and verified end to end in this system
 * documented_untested — implemented from the supplier's official documentation; not yet exercised
 *                       against the supplier's live system. Never shown as "connected".
 * manual              — done by the supplier in the BidOnIce portal / by staff
 * unsupported         — not available for this connector
 */
export type CapabilityState = "supported" | "documented_untested" | "manual" | "unsupported";

export const CAPABILITY_LABELS: Record<Capability, string> = {
  products: "Product sync",
  inventory: "Inventory sync",
  costs: "Cost sync",
  orderSubmit: "Order submission",
  orderAck: "Order acknowledgement",
  labelTransfer: "Shipping label transfer",
  tracking: "Tracking",
  cancel: "Cancellation",
  statusUpdates: "Fulfillment status updates",
};

export type ConfigField = { name: string; label: string; secret?: boolean; required?: boolean; help?: string; placeholder?: string };

export type ConnectorContext = {
  supplier: Supplier;
  config: Record<string, string>;
  state: Record<string, unknown>;
  saveState: (state: Record<string, unknown>) => Promise<void>;
};

export type CatalogRow = { supplierSku: string; name?: string; wholesaleCostCents?: number };
export type RemoteOrderStatus = { status: string; phase: "AWAITING_PAYMENT" | "PROCESSING" | "SHIPPED" | "CANCELLED" | "UNKNOWN"; trackingNumber?: string | null };
export type SubmitInput = { payload: FulfillmentPayload; recipient: TtsRecipient | null };

export interface SupplierConnector {
  key: string;
  label: string;
  description: string;
  configFields: ConfigField[];
  capabilities(supplier: Supplier): Record<Capability, CapabilityState>;
  verifyConnection?(ctx: ConnectorContext): Promise<{ ok: boolean; message: string }>;
  /** Current sellable quantity per supplier SKU (only for the SKUs asked). */
  fetchInventory?(ctx: ConnectorContext, supplierSkus: string[]): Promise<Map<string, number>>;
  /** Current wholesale cost per supplier SKU. */
  fetchCosts?(ctx: ConnectorContext, supplierSkus: string[]): Promise<CatalogRow[]>;
  /** Creates the supplier order. Must be idempotent per assignment and must never pay. */
  submitOrder?(ctx: ConnectorContext, input: SubmitInput): Promise<{ externalRef: string; note?: string }>;
  getOrderStatus?(ctx: ConnectorContext, externalRef: string): Promise<RemoteOrderStatus>;
  transferLabel?(ctx: ConnectorContext, externalRef: string, label: { pdf: Buffer; trackingNumber: string; carrier: string; orderNumber: string }): Promise<void>;
  cancelOrder?(ctx: ConnectorContext, externalRef: string): Promise<{ status: string }>;
  verifyWebhook?(ctx: ConnectorContext, rawBody: string, headers: Headers): boolean;
}
