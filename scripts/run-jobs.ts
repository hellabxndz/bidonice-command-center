/**
 * Local / self-hosted worker. On Vercel the cron route drives the queue instead.
 *   npm run jobs:run            # one pass
 *   npm run jobs:run -- --loop  # keep running every 15 s
 */
import "dotenv/config";
import { prisma } from "../src/lib/db";
import { scheduleTick } from "../src/server/jobs/schedule";
import { runJobs } from "../src/server/jobs/runner";

async function pass() {
  const scheduled = await scheduleTick();
  const r = await runJobs({ budgetMs: 50_000 });
  console.log(new Date().toISOString(), JSON.stringify({ scheduled: scheduled.length, ...r }));
}

async function main() {
  if (!process.argv.includes("--loop")) return pass();
  let stop = false;
  process.on("SIGINT", () => (stop = true));
  process.on("SIGTERM", () => (stop = true));
  while (!stop) {
    await pass().catch((e) => console.error("worker pass failed:", e instanceof Error ? e.message : e));
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

main().then(() => prisma.$disconnect()).catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
