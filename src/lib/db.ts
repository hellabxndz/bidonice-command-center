import { PrismaClient, Prisma } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient | Tx;

function create(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const adapter = new PrismaPg({ connectionString, max: Number(process.env.DB_POOL_MAX ?? 10) });
  return new PrismaClient({ adapter });
}

const g = globalThis as unknown as { __prisma?: PrismaClient };

/** Lazily created singleton so importing modules never opens a connection by itself. */
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_t, prop) {
    if (!g.__prisma) g.__prisma = create();
    const v = (g.__prisma as unknown as Record<string | symbol, unknown>)[prop];
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(g.__prisma) : v;
  },
});

export async function disconnectDb() {
  if (g.__prisma) {
    await g.__prisma.$disconnect();
    g.__prisma = undefined;
  }
}

export { Prisma };
