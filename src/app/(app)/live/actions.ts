"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { formAction, zId } from "@/lib/actions";
import { endLiveSession, startLiveSession } from "@/server/live/sessions";

export const startLiveAction = formAction("live.manage", z.object({ title: z.string().min(2).max(120), hostUserId: z.string().max(64).optional() }), async (i, user) => {
  if (i.hostUserId) {
    const host = await prisma.user.findFirst({ where: { id: i.hostUserId, active: true, role: { in: ["OWNER", "MANAGER", "LIVE_HOST"] } } });
    if (!host) throw new Error("Choose an active host.");
  }
  await startLiveSession(user.id, { title: i.title, hostUserId: i.hostUserId || user.id });
  return "LIVE session started. Orders TikTok reports during the session are attributed to it.";
}, { path: "/live" });

export const endLiveAction = formAction("live.manage", z.object({ id: zId }), async (i, user) => {
  await endLiveSession(user.id, i.id);
  return "Session ended. Open packages will finalize after the consolidation window.";
}, { path: "/live" });

export const recordActivityAction = formAction("live.record", z.object({ sessionId: zId, kind: z.enum(["NOTE", "PRODUCT_SHOWN", "ISSUE"]), sku: z.string().max(64).optional(), note: z.string().min(1).max(500) }), async (i, user) => {
  const s = await prisma.liveSession.findUniqueOrThrow({ where: { id: i.sessionId } });
  if (s.status !== "LIVE") throw new Error("Session is not live.");
  await prisma.liveActivity.create({ data: { liveSessionId: s.id, userId: user.id, kind: i.kind, sku: i.sku || null, note: i.note, createdAt: clock.now() } });
  return "Logged.";
}, { path: "/live" });
