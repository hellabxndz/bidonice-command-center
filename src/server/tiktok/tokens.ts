import { prisma } from "@/lib/db";
import { clock, DAY, MINUTE } from "@/lib/clock";
import { decrypt, encrypt } from "@/lib/crypto";
import { env } from "@/lib/env";
import { audit } from "@/lib/audit";
import { PermanentError, RetryableError, TimeoutError } from "@/lib/errors";
import { AUTH } from "./endpoints";
import { notify } from "../notifications/notify";
import type { TikTokShop } from "@/generated/prisma/client";

type TokenData = {
  access_token: string;
  access_token_expire_in: number;
  refresh_token: string;
  refresh_token_expire_in: number;
  open_id?: string;
  seller_name?: string;
  seller_base_region?: string;
  granted_scopes?: string[];
};

/** TikTok returns expiry as an absolute unix timestamp; tolerate a relative seconds value too. */
export function expiryToDate(v: number): Date {
  return v > 1_000_000_000 ? new Date(v * 1000) : new Date(clock.ms() + v * 1000);
}

async function callAuth(path: string, params: Record<string, string>): Promise<TokenData> {
  const e = env();
  if (!e.TIKTOK_APP_KEY || !e.TIKTOK_APP_SECRET) throw new PermanentError("TikTok app credentials are not configured");
  const url = new URL(path, e.TIKTOK_AUTH_BASE);
  url.search = new URLSearchParams({ app_key: e.TIKTOK_APP_KEY, app_secret: e.TIKTOK_APP_SECRET, ...params }).toString();
  let res: Response;
  try {
    res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new TimeoutError("TikTok auth request failed or timed out");
  }
  if (res.status >= 500 || res.status === 429) throw new RetryableError(`TikTok auth HTTP ${res.status}`);
  const json = (await res.json()) as { code: number; message: string; data?: TokenData };
  if (json.code !== 0 || !json.data) throw new PermanentError(`TikTok auth error ${json.code}: ${json.message}`);
  return json.data;
}

export async function exchangeAuthCode(authCode: string): Promise<TokenData> {
  return callAuth(AUTH.getToken.path, { auth_code: authCode, grant_type: AUTH.getToken.grantType });
}

export async function storeTokens(shopDbId: string, t: TokenData) {
  const accessTokenExpiresAt = expiryToDate(t.access_token_expire_in);
  await prisma.tikTokShop.update({
    where: { id: shopDbId },
    data: {
      accessTokenEnc: encrypt(t.access_token),
      refreshTokenEnc: encrypt(t.refresh_token),
      accessTokenExpiresAt,
      refreshTokenExpiresAt: expiryToDate(t.refresh_token_expire_in),
      grantedScopes: t.granted_scopes ?? [],
      status: "CONNECTED",
      lastTokenRefreshAt: clock.now(),
      lastError: null,
    },
  });
}

/**
 * Returns a valid access token, refreshing when it expires within 10 minutes. A row lock
 * serializes concurrent refreshes so a rotated refresh token is never used twice.
 */
export async function getAccessToken(shop: TikTokShop): Promise<string> {
  if (shop.accessTokenEnc && shop.accessTokenExpiresAt && shop.accessTokenExpiresAt.getTime() - clock.ms() > 10 * MINUTE) {
    return decrypt(shop.accessTokenEnc);
  }
  return refreshShopToken(shop.id);
}

export async function refreshShopToken(shopDbId: string): Promise<string> {
  const outcome = await prisma.$transaction(async (tx): Promise<{ token: string } | { expired: string } | { failed: string }> => {
    await tx.$queryRaw`SELECT id FROM "TikTokShop" WHERE id = ${shopDbId} FOR UPDATE`;
    const shop = await tx.tikTokShop.findUniqueOrThrow({ where: { id: shopDbId } });
    if (shop.accessTokenEnc && shop.accessTokenExpiresAt && shop.accessTokenExpiresAt.getTime() - clock.ms() > 10 * MINUTE) {
      return { token: decrypt(shop.accessTokenEnc) }; // another worker refreshed it
    }
    if (!shop.refreshTokenEnc || (shop.refreshTokenExpiresAt && shop.refreshTokenExpiresAt.getTime() <= clock.ms())) {
      return { expired: shop.shopName };
    }
    try {
      const t = await callAuth(AUTH.refreshToken.path, { refresh_token: decrypt(shop.refreshTokenEnc), grant_type: AUTH.refreshToken.grantType });
      await tx.tikTokShop.update({
        where: { id: shopDbId },
        data: {
          accessTokenEnc: encrypt(t.access_token),
          refreshTokenEnc: encrypt(t.refresh_token),
          accessTokenExpiresAt: expiryToDate(t.access_token_expire_in),
          refreshTokenExpiresAt: expiryToDate(t.refresh_token_expire_in),
          grantedScopes: t.granted_scopes ?? shop.grantedScopes,
          status: "CONNECTED",
          lastTokenRefreshAt: clock.now(),
          lastError: null,
        },
      });
      await audit({ action: "tiktok.token_refreshed", entityType: "TikTokShop", entityId: shopDbId }, tx);
      return { token: t.access_token };
    } catch (err) {
      if (err instanceof PermanentError) return { failed: err.message };
      throw err; // transient: retried by the job runner
    }
  });
  if ("token" in outcome) return outcome.token;
  // Status changes and alerts are written outside the (rolled-back) transaction so they persist.
  if ("expired" in outcome) {
    await prisma.tikTokShop.update({ where: { id: shopDbId }, data: { status: "TOKEN_EXPIRED", lastError: "Refresh token expired; seller must re-authorize" } });
    await notify({ type: "integration.token_expired", severity: "CRITICAL", title: "TikTok authorization expired", body: `Shop ${outcome.expired} must be re-authorized in Settings > Integrations. Order processing for this shop is stopped until then.`, audience: ["OWNER"], dedupeKey: `token-expired:${shopDbId}:${clock.now().toISOString().slice(0, 10)}` });
    throw new PermanentError("TikTok refresh token expired");
  }
  await prisma.tikTokShop.update({ where: { id: shopDbId }, data: { status: "ERROR", lastError: outcome.failed.slice(0, 300) } });
  await notify({ type: "integration.token_refresh_failed", severity: "CRITICAL", title: "TikTok token refresh failed", body: outcome.failed, audience: ["OWNER"], dedupeKey: `token-refresh-failed:${shopDbId}:${clock.now().toISOString().slice(0, 13)}` });
  throw new PermanentError(outcome.failed);
}

/** Scheduled: refresh soon-to-expire tokens, and warn before refresh tokens lapse. */
export async function tokenMaintenance() {
  const shops = await prisma.tikTokShop.findMany({ where: { isMock: false, status: { in: ["CONNECTED", "TOKEN_EXPIRING", "ERROR"] } } });
  for (const shop of shops) {
    if (shop.accessTokenExpiresAt && shop.accessTokenExpiresAt.getTime() - clock.ms() < DAY) {
      await refreshShopToken(shop.id).catch(() => undefined);
    }
    if (shop.refreshTokenExpiresAt && shop.refreshTokenExpiresAt.getTime() - clock.ms() < 7 * DAY) {
      await prisma.tikTokShop.update({ where: { id: shop.id }, data: { status: "TOKEN_EXPIRING" } });
      await notify({ type: "integration.token_expiring", severity: "WARNING", title: "TikTok authorization expiring soon", body: `Shop ${shop.shopName} authorization expires ${shop.refreshTokenExpiresAt.toISOString().slice(0, 10)}. Re-authorize in Settings > Integrations.`, audience: ["OWNER"], dedupeKey: `token-expiring:${shop.id}:${clock.now().toISOString().slice(0, 10)}` });
    }
  }
}
