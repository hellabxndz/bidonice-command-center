import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { env } from "@/lib/env";
import { audit } from "@/lib/audit";
import { log } from "@/lib/redact";
import { getCurrentUser } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { exchangeAuthCode, storeTokens } from "@/server/tiktok/tokens";
import { LiveTikTokClient } from "@/server/tiktok/live-client";
import { enqueue } from "@/server/jobs/queue";

export const dynamic = "force-dynamic";

function back(msg: { ok?: string; error?: string }) {
  const u = new URL("/settings", env().APP_URL);
  if (msg.ok) u.searchParams.set("ok", msg.ok);
  if (msg.error) u.searchParams.set("error", msg.error);
  return NextResponse.redirect(u.toString());
}

/**
 * OAuth callback: validates the one-time state, exchanges the auth code for tokens (stored
 * encrypted), discovers the authorized shop(s), then runs the capability check. Tokens never
 * reach the browser or the logs.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const user = await getCurrentUser();
  if (!user || !can(user.role, "integrations.manage")) return back({ error: "Sign in as the owner to finish connecting TikTok Shop." });
  if (!code || !state) return back({ error: "Authorization was cancelled or incomplete." });
  const st = await prisma.oAuthState.findUnique({ where: { state } });
  await prisma.oAuthState.deleteMany({ where: { state } }); // one-time use
  if (!st || st.userId !== user.id || st.expiresAt < clock.now()) return back({ error: "Authorization link expired. Start again." });

  const pendingShopId = `PENDING-${state.slice(0, 12)}`;
  try {
    const tokens = await exchangeAuthCode(code);
    const pending = await prisma.tikTokShop.create({ data: { shopId: pendingShopId, shopName: tokens.seller_name ?? "Connecting…", status: "NOT_CONNECTED", grantedScopes: [] } });
    await storeTokens(pending.id, tokens);
    const shops = await new LiveTikTokClient(await prisma.tikTokShop.findUniqueOrThrow({ where: { id: pending.id } })).getAuthorizedShops();
    if (shops.length === 0) throw new Error("No shops were authorized");
    const connected: string[] = [];
    for (const s of shops) {
      const existing = await prisma.tikTokShop.findUnique({ where: { shopId: s.id } });
      const target = existing ?? (connected.length === 0 ? pending : await prisma.tikTokShop.create({ data: { shopId: `${pendingShopId}-${connected.length}`, shopName: s.name, grantedScopes: [] } }));
      await prisma.tikTokShop.update({ where: { id: target.id }, data: { shopId: s.id, shopCipher: s.cipher, shopName: s.name, region: s.region ?? "US", sellerType: s.seller_type ?? null, isMock: false } });
      await storeTokens(target.id, tokens);
      await enqueue("tiktok.capabilities", { shopId: target.id }, { idempotencyKey: `tiktok.capabilities:${target.id}`, priority: 10 });
      await enqueue("tiktok.warehouses.sync", { shopId: target.id }, { idempotencyKey: `tiktok.warehouses.sync:${target.id}` });
      connected.push(s.name);
      await audit({ actorUserId: user.id, action: "tiktok.shop_connected", entityType: "TikTokShop", entityId: target.id, metadata: { shopId: s.id, region: s.region, scopes: tokens.granted_scopes?.length ?? 0 } });
    }
    await prisma.tikTokShop.deleteMany({ where: { shopId: pendingShopId } });
    return back({ ok: `Connected: ${connected.join(", ")}. Capability check queued.` });
  } catch (err) {
    await prisma.tikTokShop.deleteMany({ where: { shopId: { startsWith: pendingShopId } } });
    log.error("tiktok.oauth.failed", { error: err instanceof Error ? err.message : String(err) });
    return back({ error: `TikTok authorization failed: ${err instanceof Error ? err.message.slice(0, 200) : "unknown error"}` });
  }
}
