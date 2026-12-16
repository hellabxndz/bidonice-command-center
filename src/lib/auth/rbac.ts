import type { Role } from "@/generated/prisma/enums";

/**
 * Single source of truth for authorization. Every server action, route handler and data
 * loader checks one of these permissions on the server; the UI only hides what the
 * server would refuse anyway.
 */
export const PERMISSIONS = {
  "overview.view": ["OWNER", "MANAGER"],
  "finance.view": ["OWNER"],
  "costs.view": ["OWNER"], // wholesale costs, supplier fees
  "margin.view": ["OWNER", "MANAGER", "LIVE_HOST"], // estimated margin % on products (no raw cost)
  "integrations.manage": ["OWNER"],
  "automation.manage": ["OWNER"],
  "approvals.decide": ["OWNER"],
  "purchase.create": ["OWNER", "MANAGER"],
  "purchase.approve": ["OWNER"],
  "aftersales.decide": ["OWNER"],
  "aftersales.view": ["OWNER", "MANAGER"],
  "live.manage": ["OWNER", "MANAGER"],
  "live.view": ["OWNER", "MANAGER", "LIVE_HOST"],
  "live.record": ["OWNER", "MANAGER", "LIVE_HOST"],
  "products.view": ["OWNER", "MANAGER", "LIVE_HOST"],
  "products.manage": ["OWNER", "MANAGER"],
  "auction.confirm": ["OWNER"],
  "inventory.view": ["OWNER", "MANAGER"],
  "inventory.manage": ["OWNER", "MANAGER"],
  "orders.view": ["OWNER", "MANAGER"],
  "orders.customer_data": ["OWNER"], // decrypt recipient info
  "fulfillment.monitor": ["OWNER", "MANAGER"],
  "shipping.view": ["OWNER", "MANAGER"],
  "labels.download": ["OWNER", "MANAGER", "FULFILLMENT_PARTNER"],
  "suppliers.view": ["OWNER", "MANAGER"],
  "suppliers.manage": ["OWNER"],
  "employees.view": ["OWNER", "MANAGER"],
  "employees.manage": ["OWNER"],
  "shifts.assign": ["OWNER", "MANAGER"],
  "time.clock": ["OWNER", "MANAGER", "LIVE_HOST"],
  "portal.access": ["FULFILLMENT_PARTNER"],
  "emergency.pause": ["OWNER", "MANAGER"],
  "emergency.resume": ["OWNER"],
  "audit.view": ["OWNER"],
  "settings.view": ["OWNER", "MANAGER"],
  "notifications.view": ["OWNER", "MANAGER"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export const NAV: Array<{ href: string; label: string; permission: Permission }> = [
  { href: "/", label: "Overview", permission: "overview.view" },
  { href: "/live", label: "LIVE Command Center", permission: "live.view" },
  { href: "/orders", label: "Orders", permission: "orders.view" },
  { href: "/products", label: "Products", permission: "products.view" },
  { href: "/inventory", label: "Inventory", permission: "inventory.view" },
  { href: "/suppliers", label: "Suppliers", permission: "suppliers.view" },
  { href: "/shipping", label: "Shipping", permission: "shipping.view" },
  { href: "/finances", label: "Finances", permission: "finance.view" },
  { href: "/employees", label: "Employees", permission: "employees.view" },
  { href: "/settings", label: "Settings", permission: "settings.view" },
];

export function homeFor(role: Role): string {
  if (role === "FULFILLMENT_PARTNER") return "/portal";
  if (role === "LIVE_HOST") return "/live";
  return "/";
}
