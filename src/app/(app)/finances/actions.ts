"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { formAction, zCents } from "@/lib/actions";

export const addExpenseAction = formAction("finance.view", z.object({
  category: z.enum(["SOFTWARE", "PACKAGING", "IMPORT", "RETURN_SHIPPING", "MARKETING", "OTHER"]),
  amount: zCents.pipe(z.number().min(1)),
  incurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().min(2).max(200),
  liveSessionId: z.string().max(64).optional(),
}), async (i, user) => {
  const e = await prisma.expense.create({ data: { category: i.category, amountCents: i.amount, incurredOn: new Date(`${i.incurredOn}T12:00:00Z`), description: i.description, liveSessionId: i.liveSessionId || null, createdById: user.id } });
  await audit({ actorUserId: user.id, action: "expense.created", entityType: "Expense", entityId: e.id, metadata: { amountCents: i.amount, category: i.category } });
  return "Expense recorded.";
}, { path: "/finances" });
