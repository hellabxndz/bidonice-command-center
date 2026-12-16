import { prisma, type Db } from "@/lib/db";

export async function getSettings(db: Db = prisma) {
  return db.automationSettings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
}
export type Settings = Awaited<ReturnType<typeof getSettings>>;
