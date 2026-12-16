import type { OrderInternalStatus } from "@/generated/prisma/enums";
import type { TtsOrder } from "../tiktok/types";

/** Only TikTok's own state decides eligibility: paid, not on hold, awaiting shipment. */
export function isFulfillmentEligible(o: Pick<TtsOrder, "status" | "is_on_hold_order" | "paid_time">): boolean {
  return (o.status === "AWAITING_SHIPMENT" || o.status === "PARTIALLY_SHIPPING") && !o.is_on_hold_order && Boolean(o.paid_time);
}

export function baseInternalStatus(o: Pick<TtsOrder, "status" | "is_on_hold_order" | "paid_time">): OrderInternalStatus {
  switch (o.status) {
    case "UNPAID":
      return "AWAITING_PAYMENT";
    case "ON_HOLD":
      return "ON_HOLD";
    case "AWAITING_SHIPMENT":
    case "PARTIALLY_SHIPPING":
      if (o.is_on_hold_order) return "ON_HOLD";
      return o.paid_time ? "READY_TO_FULFILL" : "AWAITING_PAYMENT";
    case "AWAITING_COLLECTION":
      return "IN_FULFILLMENT";
    case "IN_TRANSIT":
      return "SHIPPED";
    case "DELIVERED":
      return "DELIVERED";
    case "COMPLETED":
      return "COMPLETED";
    case "CANCELLED":
      return "CANCELLED";
    default:
      return "NEEDS_ATTENTION";
  }
}

export const TERMINAL_LINE_STATUSES = ["CANCELLED"];
