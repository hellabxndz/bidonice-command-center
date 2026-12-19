import type { Supplier } from "@/generated/prisma/client";
import type { Capability, CapabilityState, SupplierConnector } from "./types";

/**
 * Generic connector: works with ANY supplier without code. Orders go through the configured
 * integration method (secure portal, signed webhook, the supplier's REST API, a bulk file export or
 * manual hand-off); stock comes from a CSV/JSON feed, Google Sheet, Shopify, webhook, portal or by
 * hand. Tracking always comes from TikTok's carrier scans (the label is TikTok's).
 */
export const genericConnector: SupplierConnector = {
  key: "generic",
  label: "Standard (portal, webhook, REST API, file or manual)",
  description: "Works with any supplier. Choose the integration method on the supplier page; stock syncs from a feed, Shopify, webhook, portal or manual updates.",
  configFields: [],
  capabilities(s: Supplier): Record<Capability, CapabilityState> {
    const m = s.integrationMethod;
    const automatedOrders = m === "WEBHOOK" || m === "API";
    return {
      products: "manual",
      inventory: s.stockFeedType ? "supported" : "manual",
      costs: "manual",
      orderSubmit: automatedOrders ? "supported" : "manual",
      orderAck: m === "WEBHOOK" ? "supported" : "manual",
      labelTransfer: automatedOrders ? "supported" : "manual",
      tracking: "supported", // from TikTok carrier scans, not the supplier
      cancel: automatedOrders ? "supported" : "manual",
      statusUpdates: m === "WEBHOOK" ? "supported" : "manual",
    };
  },
};
