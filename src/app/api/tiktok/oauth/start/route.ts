import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { clock, MINUTE } from "@/lib/clock";
import { env } from "@/lib/env";
import { randomToken } from "@/lib/crypto";
import { getCurrentUser } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";

export const dynamic = "force-dynamic";

/** Starts TikTok Shop seller authorization (owner only). A one-time state value prevents CSRF. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user || !can(user.role, "integrations.manage")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const e = env();
  if (!e.TIKTOK_APP_KEY) return NextResponse.json({ error: "TIKTOK_APP_KEY not configured" }, { status: 503 });
  const state = randomToken(24);
  await prisma.oAuthState.create({ data: { state, userId: user.id, expiresAt: new Date(clock.ms() + 15 * MINUTE) } });
  const url = new URL(e.TIKTOK_AUTHORIZE_URL);
  // Parameter names per TikTok Shop Partner Center "Authorization" guide (verify for your app type).
  if (e.TIKTOK_SERVICE_ID) url.searchParams.set("service_id", e.TIKTOK_SERVICE_ID);
  else url.searchParams.set("app_key", e.TIKTOK_APP_KEY);
  url.searchParams.set("state", state);
  return NextResponse.redirect(url.toString());
}
