import "dotenv/config";
import { defineConfig } from "prisma/config";

// Migrations must use a direct (non-pooled) connection on Neon.
const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? "";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations", seed: "tsx prisma/seed.ts" },
  datasource: { url },
});
