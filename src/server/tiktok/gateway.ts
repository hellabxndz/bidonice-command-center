import { prisma } from "@/lib/db";
import { PermanentError } from "@/lib/errors";
import { tiktokConfigured } from "@/lib/env";
import { LiveTikTokClient } from "./live-client";
import { sandboxGateway } from "./sandbox";
import type { TikTokGateway } from "./types";
import type { TikTokShop } from "@/generated/prisma/client";

/** Read gateway for a shop: sandbox for mock shops, live HTTP client otherwise. */
export function gatewayForShop(shop: TikTokShop): TikTokGateway {
  if (shop.isMock) return sandboxGateway(shop.shopId);
  if (!tiktokConfigured()) throw new PermanentError("TikTok app credentials missing (TIKTOK_APP_KEY / TIKTOK_APP_SECRET)");
  if (shop.status === "DEAUTHORIZED" || shop.status === "TOKEN_EXPIRED") throw new PermanentError(`Shop ${shop.shopName} is ${shop.status}; re-authorize in Settings`);
  return new LiveTikTokClient(shop);
}

/**
 * Gateway for an action with real-world effects. When the automation guard says the action is
 * simulated (DEMO mode) the sandbox is used even for a real shop, so nothing reaches TikTok.
 */
export function actionGateway(shop: TikTokShop, simulated: boolean): TikTokGateway {
  return simulated || shop.isMock ? sandboxGateway(shop.shopId) : gatewayForShop(shop);
}

export async function shopById(id: string) {
  return prisma.tikTokShop.findUniqueOrThrow({ where: { id } });
}
