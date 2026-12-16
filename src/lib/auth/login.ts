import { prisma } from "../db";
import { clock, MINUTE } from "../clock";
import { rateLimit } from "../rate-limit";
import { audit } from "../audit";
import { verifyPassword, dummyVerify } from "./password";
import { createSession } from "./session-core";

const MAX_FAILS = 8;
const LOCK_MS = 30 * MINUTE;

export type LoginResult = { ok: true; token: string; expiresAt: Date; role: string } | { ok: false; error: string };

export async function attemptLogin(emailRaw: string, password: string, ipHash: string, userAgent?: string): Promise<LoginResult> {
  const email = emailRaw.trim().toLowerCase();
  const generic = { ok: false as const, error: "Invalid email or password." };
  if (!(await rateLimit(`login:ip:${ipHash}`, 20, 15 * MINUTE)) || !(await rateLimit(`login:email:${email}`, 10, 15 * MINUTE))) {
    return { ok: false, error: "Too many attempts. Try again in a few minutes." };
  }
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.active) {
    await dummyVerify(password);
    return generic;
  }
  if (user.lockedUntil && user.lockedUntil.getTime() > clock.ms()) {
    return { ok: false, error: "Account temporarily locked. Contact the owner." };
  }
  const valid = await verifyPassword(user.passwordHash, password);
  if (!valid) {
    const fails = user.failedLoginCount + 1;
    await prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: fails, lockedUntil: fails >= MAX_FAILS ? new Date(clock.ms() + LOCK_MS) : null },
    });
    await audit({ actorType: "USER", action: "auth.login_failed", entityType: "User", entityId: user.id, ipHash });
    return generic;
  }
  await prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: clock.now() } });
  const { token, expiresAt } = await createSession(user.id, { ipHash, userAgent });
  await audit({ actorUserId: user.id, action: "auth.login", entityType: "User", entityId: user.id, ipHash });
  return { ok: true, token, expiresAt, role: user.role };
}
