// Vercel build entry point.
// - Production: database migrations are required; a missing connection string fails the build loudly.
// - Preview / other: migrations run only against that environment's OWN database (never production's);
//   if none is configured the build continues without migrating, so a pull request can still be built and checked.
import { execSync } from "node:child_process";

const env = process.env.VERCEL_ENV ?? "local";
const hasDb = Boolean(process.env.DIRECT_URL || process.env.DATABASE_URL);
const run = (cmd) => execSync(cmd, { stdio: "inherit", env: process.env });

console.log(`[build] environment: ${env}; node ${process.version}`);
if (hasDb) {
  run("npx prisma migrate deploy");
} else if (env === "production") {
  console.error("[build] DATABASE_URL / DIRECT_URL are not set for production. Refusing to deploy without migrations.");
  process.exit(1);
} else {
  console.warn(`[build] No database configured for the "${env}" environment: skipping migrations. Pages that need the database will not work in this deployment.`);
}
run("npm run build");
