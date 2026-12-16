import { prisma } from "../db";
import { clock, DAY } from "../clock";
import { randomToken, sha256Hex } from "../crypto";
import type { Role } from "@/generated/prisma/enums";

export const SESSION_COOKIE = "boi_session";
export const SESSION_TTL_MS = 7 * DAY;
const RENEW_THRESHOLD_MS = 3 * DAY;

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  supplierId: string | null;
};

export async function createSession(userId: string, meta: { ipHash?: string; userAgent?: string } = {}) {
  const token = randomToken(32);
  const expiresAt = new Date(clock.ms() + SESSION_TTL_MS);
  await prisma.session.create({
    data: { id: sha256Hex(token), userId, expiresAt, ipHash: meta.ipHash, userAgent: meta.userAgent?.slice(0, 200) },
  });
  return { token, expiresAt };
}

/** Validates a raw cookie token. Sliding expiry; inactive users are rejected immediately. */
export async function validateSessionToken(token: string | undefined | null): Promise<{ user: SessionUser; expiresAt: Date; renewed: boolean } | null> {
  if (!token || token.length > 200) return null;
  const id = sha256Hex(token);
  const session = await prisma.session.findUnique({ where: { id }, include: { user: true } });
  if (!session) return null;
  const now = clock.ms();
  if (session.expiresAt.getTime() <= now || !session.user.active) {
    await prisma.session.delete({ where: { id } }).catch(() => undefined);
    return null;
  }
  let expiresAt = session.expiresAt;
  let renewed = false;
  if (expiresAt.getTime() - now < RENEW_THRESHOLD_MS) {
    expiresAt = new Date(now + SESSION_TTL_MS);
    await prisma.session.update({ where: { id }, data: { expiresAt } });
    renewed = true;
  }
  const u = session.user;
  return { user: { id: u.id, email: u.email, name: u.name, role: u.role, supplierId: u.supplierId }, expiresAt, renewed };
}

export async function invalidateSessionToken(token: string) {
  await prisma.session.deleteMany({ where: { id: sha256Hex(token) } });
}

export async function invalidateAllSessions(userId: string) {
  await prisma.session.deleteMany({ where: { userId } });
}
