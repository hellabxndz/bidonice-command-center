"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { formAction, zBool, zCents, zId } from "@/lib/actions";
import { hashPassword } from "@/lib/auth/password";

const STAFF_ROLES = ["OWNER", "MANAGER", "LIVE_HOST"] as const;

export const createUserAction = formAction("employees.manage", z.object({ name: z.string().min(2).max(80), email: z.string().email(), role: z.enum(STAFF_ROLES), hourlyRate: zCents, password: z.string().min(12).max(200) }), async (i, user) => {
  const u = await prisma.user.create({ data: { name: i.name, email: i.email.toLowerCase(), role: i.role, hourlyRateCents: i.hourlyRate, passwordHash: await hashPassword(i.password) } });
  await audit({ actorUserId: user.id, action: "user.created", entityType: "User", entityId: u.id, metadata: { role: i.role } });
  return `Account created for ${u.email}. Fulfillment partner logins are created from the supplier's page.`;
}, { path: "/employees" });

export const updateUserAction = formAction("employees.manage", z.object({ id: zId, role: z.enum([...STAFF_ROLES, "FULFILLMENT_PARTNER"]), hourlyRate: zCents, active: zBool }), async (i, user) => {
  const target = await prisma.user.findUniqueOrThrow({ where: { id: i.id } });
  if (target.id === user.id && (!i.active || i.role !== "OWNER")) throw new Error("You cannot demote or deactivate your own owner account.");
  if ((i.role === "FULFILLMENT_PARTNER") !== (target.role === "FULFILLMENT_PARTNER")) throw new Error("Fulfillment partner accounts are tied to a supplier and cannot be converted to staff (or back). Create a new account instead.");
  if (target.role === "OWNER" && (i.role !== "OWNER" || !i.active)) {
    const owners = await prisma.user.count({ where: { role: "OWNER", active: true } });
    if (owners <= 1) throw new Error("At least one active owner is required.");
  }
  await prisma.$transaction([
    prisma.user.update({ where: { id: i.id }, data: { role: i.role, hourlyRateCents: i.hourlyRate, active: i.active } }),
    // Role or status changes revoke existing sessions so new permissions apply immediately.
    ...(i.role !== target.role || !i.active ? [prisma.session.deleteMany({ where: { userId: i.id } })] : []),
  ]);
  await audit({ actorUserId: user.id, action: "user.updated", entityType: "User", entityId: i.id, metadata: { role: i.role, active: i.active, roleChanged: i.role !== target.role } });
  return "User updated.";
}, { path: "/employees" });

export const resetPasswordAction = formAction("employees.manage", z.object({ id: zId, password: z.string().min(12).max(200) }), async (i, user) => {
  await prisma.$transaction([
    prisma.user.update({ where: { id: i.id }, data: { passwordHash: await hashPassword(i.password), failedLoginCount: 0, lockedUntil: null } }),
    prisma.session.deleteMany({ where: { userId: i.id } }),
  ]);
  await audit({ actorUserId: user.id, action: "user.password_reset", entityType: "User", entityId: i.id });
  return "Password reset; existing sessions signed out.";
}, { path: "/employees" });

export const createShiftAction = formAction("shifts.assign", z.object({ userId: zId, startsAt: z.string().min(10), endsAt: z.string().min(10), role: z.string().min(2).max(40), note: z.string().max(200).optional() }), async (i, user) => {
  const startsAt = new Date(i.startsAt);
  const endsAt = new Date(i.endsAt);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) throw new Error("Shift end must be after start.");
  await prisma.shift.create({ data: { userId: i.userId, startsAt, endsAt, role: i.role, note: i.note, assignedBy: user.id } });
  await audit({ actorUserId: user.id, action: "shift.created", entityType: "User", entityId: i.userId });
  return "Shift scheduled.";
}, { path: "/employees" });
