import { prisma, type Db } from "@/lib/db";
import type { Role } from "@/generated/prisma/enums";
import { clock } from "@/lib/clock";

export type NotifyInput = {
  type: string;
  severity: "INFO" | "WARNING" | "CRITICAL";
  title: string;
  body: string;
  entityType?: string;
  entityId?: string;
  audience?: Role[];
  /** Same key => notification created once (e.g. "low-stock:<variant>:<date>"). */
  dedupeKey?: string;
};

export async function notify(n: NotifyInput, db: Db = prisma) {
  const res = await db.notification.createMany({
    data: [{
      type: n.type,
      severity: n.severity,
      title: n.title.slice(0, 200),
      body: n.body.slice(0, 2000),
      entityType: n.entityType,
      entityId: n.entityId,
      audience: n.audience ?? ["OWNER", "MANAGER"],
      dedupeKey: n.dedupeKey,
      createdAt: clock.now(),
    }],
    skipDuplicates: true,
  });
  if (res.count > 0 && n.severity !== "INFO" && process.env.RESEND_API_KEY) {
    await db.job.create({ data: { type: "notifications.email", payload: { dedupeKey: n.dedupeKey ?? null, title: n.title, body: n.body, severity: n.severity }, priority: 200, createdAt: clock.now() } });
  }
}
