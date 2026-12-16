import type { Db } from "./db";
import { prisma } from "./db";
import { redact } from "./redact";
import type { Prisma } from "@/generated/prisma/client";

export type AuditInput = {
  actorUserId?: string | null;
  actorType?: "USER" | "SYSTEM" | "WEBHOOK" | "SUPPLIER";
  action: string;
  entityType?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
  ipHash?: string | null;
};

export async function audit(input: AuditInput, db: Db = prisma) {
  await db.auditLog.create({
    data: {
      actorUserId: input.actorUserId ?? null,
      actorType: input.actorType ?? (input.actorUserId ? "USER" : "SYSTEM"),
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      metadata: input.metadata ? (redact(input.metadata) as Prisma.InputJsonValue) : undefined,
      ipHash: input.ipHash ?? null,
    },
  });
}
