"use server";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/server";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";

export async function markNotificationsRead() {
  const user = await requirePermission("notifications.view");
  await prisma.notification.updateMany({ where: { readAt: null, audience: { has: user.role } }, data: { readAt: clock.now() } });
  revalidatePath("/", "layout");
}
