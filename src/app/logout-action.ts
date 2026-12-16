"use server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, invalidateSessionToken } from "@/lib/auth/session-core";

export async function logout() {
  const jar = await cookies();
  const t = jar.get(SESSION_COOKIE)?.value;
  if (t) await invalidateSessionToken(t);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}
