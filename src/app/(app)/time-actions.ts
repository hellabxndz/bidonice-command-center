"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { formAction } from "@/lib/actions";

export const clockInAction = formAction("time.clock", z.object({ back: z.enum(["/live", "/employees"]).default("/employees") }), async (_i, user) => {
  const open = await prisma.timeEntry.findFirst({ where: { userId: user.id, clockOut: null } });
  if (open) throw new Error("You are already clocked in.");
  const u = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  const live = await prisma.liveSession.findFirst({ where: { status: "LIVE" } });
  await prisma.timeEntry.create({ data: { userId: user.id, clockIn: clock.now(), hourlyRateCents: u.hourlyRateCents, liveSessionId: live?.id ?? null } });
  await audit({ actorUserId: user.id, action: "time.clock_in", entityType: "User", entityId: user.id });
  return "Clocked in.";
}, { path: (i) => i.back });

export const clockOutAction = formAction("time.clock", z.object({ back: z.enum(["/live", "/employees"]).default("/employees") }), async (_i, user) => {
  const open = await prisma.timeEntry.findFirst({ where: { userId: user.id, clockOut: null } });
  if (!open) throw new Error("You are not clocked in.");
  await prisma.timeEntry.update({ where: { id: open.id }, data: { clockOut: clock.now() } });
  await audit({ actorUserId: user.id, action: "time.clock_out", entityType: "User", entityId: user.id });
  return "Clocked out.";
}, { path: (i) => i.back });
