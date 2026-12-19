/**
 * SIMULATED 12-hour LIVE with 240 sales against the sandbox TikTok gateway.
 * Runs ONLY against a dedicated, disposable database (SIMULATION_DATABASE_URL), which it wipes.
 * Writes docs/simulation-report.json and docs/SIMULATION_REPORT.md.
 * This is a simulation — never a live production test.
 */
import "dotenv/config";
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const url = process.env.SIMULATION_DATABASE_URL;
if (!url) {
  console.error("Set SIMULATION_DATABASE_URL to a disposable database (it will be wiped).");
  process.exit(1);
}
if (url === process.env.DATABASE_URL || url === process.env.DIRECT_URL) {
  console.error("Refusing: SIMULATION_DATABASE_URL must differ from DATABASE_URL.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.TIKTOK_APP_KEY ??= "simulation_app_key";
process.env.TIKTOK_APP_SECRET ??= "simulation_app_secret";
process.env.STORAGE_DRIVER = "database";

async function main() {
  execSync("npx prisma migrate deploy", { stdio: "inherit", env: process.env });
  const { prisma } = await import("../src/lib/db");
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  const { runLiveSimulation } = await import("../src/server/simulation/live-sim");
  const started = Date.now();
  const sales = Number(process.env.SIM_SALES ?? 240);
  const multiSupplier = process.env.SIM_MULTI === "1";
  const name = process.env.SIM_REPORT_NAME ?? "SIMULATION_REPORT";
  const report = await runLiveSimulation({ seed: Number(process.env.SIM_SEED ?? 24012), sales, multiSupplier, log: (m) => console.log(m) });
  mkdirSync("docs", { recursive: true });
  writeFileSync(`docs/${name.toLowerCase().replace(/_/g, "-")}.json`, JSON.stringify(report, null, 2));
  const money = (c: number) => `$${(c / 100).toFixed(2)}`;
  const md = [
    "# SIMULATED LIVE session report",
    "",
    "> **Simulation only.** Sandbox TikTok gateway, simulated suppliers and carrier scans. No real API calls, labels, purchases or shipments. This is not a live production test.",
    "",
    `Seed ${report.seed} · ${report.sales} sales · ${report.orders} orders · ${report.buyers} buyers · ${multiSupplier ? "2 suppliers (owned + dropship)" : "1 supplier (owned stock)"} · runtime ${((Date.now() - started) / 1000).toFixed(1)} s`,
    `Virtual timeline: LIVE ${report.timeline.liveStart} → ${report.timeline.liveEnd}, settled by ${report.timeline.finishedAt}`,
    "",
    "## Injected faults",
    ...Object.entries(report.injected).map(([k, v]) => `- ${k}: ${v}`),
    "",
    "## Outcomes",
    ...Object.entries(report.outcomes).map(([k, v]) => `- ${k}: ${v}`),
    "",
    "## Money (independently recomputed vs. reported)",
    ...Object.entries(report.money).map(([k, v]) => `- ${k.replace(/Cents$/, "")}: ${k.endsWith("Cents") ? money(v) : v}`),
    "",
    "## Invariant checks",
    "| Check | Result | Detail |",
    "|---|---|---|",
    ...report.checks.map((c) => `| ${c.name} | ${c.pass ? "PASS" : "**FAIL**"} | ${c.detail.replace(/\|/g, "/")} |`),
    "",
    `**Overall: ${report.passed ? "ALL CHECKS PASSED (simulation)" : "FAILURES PRESENT"}**`,
    "",
  ].join("\n");
  writeFileSync(`docs/${name}.md`, md);
  console.log(md);
  await prisma.$disconnect();
  process.exit(report.passed ? 0 : 2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
