import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { SESSION_COOKIE, validateSessionToken, type SessionUser } from "./session-core";
import { can, type Permission } from "./rbac";
import { ForbiddenError } from "../errors";
import { keyedHash } from "../crypto";

export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  const jar = await cookies();
  const result = await validateSessionToken(jar.get(SESSION_COOKIE)?.value);
  return result?.user ?? null;
});

export async function requireUser(): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}

/** For pages: redirect unauthenticated users, render 403 for unauthorized ones. */
export async function requirePage(permission: Permission): Promise<SessionUser> {
  const user = await requireUser();
  if (!can(user.role, permission)) redirect(user.role === "FULFILLMENT_PARTNER" ? "/portal" : "/forbidden");
  return user;
}

/** For server actions / route handlers: throw instead of redirecting. */
export async function requirePermission(permission: Permission): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) throw new ForbiddenError("Not signed in");
  if (!can(user.role, permission)) throw new ForbiddenError(`Missing permission ${permission}`);
  return user;
}

export async function clientIpHash(): Promise<string> {
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  return keyedHash(`ip:${ip}`);
}

export async function setSessionCookie(token: string, expiresAt: Date) {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  });
}
