"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { formAction, zId } from "@/lib/actions";
import { enqueue } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/runner";

export const resyncOrderAction = formAction("orders.view", z.object({ orderId: zId }), async ({ orderId }) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  await enqueue("order.sync", { shopId: o.shopId, orderId: o.tiktokOrderId }, { idempotencyKey: `order.sync:${o.tiktokOrderId}` });
  await runJobs({ maxJobs: 5, budgetMs: 8000, types: ["order.sync"] });
  return "Order re-synced from TikTok.";
}, { path: (i) => `/orders/${i.orderId}` });
