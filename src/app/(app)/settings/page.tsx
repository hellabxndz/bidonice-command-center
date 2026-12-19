import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { env } from "@/lib/env";
import { getSettings } from "@/server/automation/settings";
import { autopilotReadiness } from "@/server/automation/readiness";
import { CAPABILITIES } from "@/server/tiktok/capabilities";
import { unverifiedEndpoints } from "@/server/tiktok/endpoints";
import { AUCTION_POLICY_SOURCE } from "@/server/products/auction-policy";
import { Card, PageHeader, Table, Td, Flash, Input, Select, Button, Badge, StatusBadge, LinkButton, fmtDate } from "@/components/ui";
import { ConfirmButton } from "@/components/confirm-button";
import { markNotificationsRead } from "../notifications-action";
import { auctionAccountAction, confirmE2eAction, deleteCustomerDataAction, retryJobAction, runJobsNowAction, sandboxOrdersAction, sandboxShopAction, saveLimitsAction, setModeAction, shopJobAction } from "./actions";

export const dynamic = "force-dynamic";
const d = (c: number) => (c / 100).toFixed(2);

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("settings.view");
  const sp = await searchParams;
  const owner = can(user.role, "automation.manage");
  const [s, readiness, shops, jobCounts, deadJobs, notifications, webhookFails] = await Promise.all([
    getSettings(),
    autopilotReadiness(),
    prisma.tikTokShop.findMany({ include: { capabilities: true }, orderBy: { createdAt: "asc" } }),
    prisma.job.groupBy({ by: ["status"], _count: true }),
    prisma.job.findMany({ where: { status: "DEAD" }, orderBy: { runAt: "desc" }, take: 20 }),
    prisma.notification.findMany({ where: { audience: { has: user.role } }, orderBy: { createdAt: "desc" }, take: 25 }),
    prisma.webhookEvent.count({ where: { status: "FAILED" } }),
  ]);
  const unverified = unverifiedEndpoints();
  const emailConfigured = Boolean(env().RESEND_API_KEY && env().ALERT_EMAIL_TO);

  return (
    <>
      <PageHeader title="Settings" subtitle="Automation mode, safety limits, integrations and data policies." />
      <Flash params={sp} />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Automation mode">
          <div className="mb-3 flex flex-wrap items-center gap-2"><StatusBadge status={s.mode} />{s.paused ? <Badge tone="bad">PAUSED — {s.pauseReason}</Badge> : <Badge tone="ok">Running</Badge>}</div>
          <ul className="mb-3 space-y-1 text-xs text-silver-2">
            <li><b className="text-paper">DEMO</b> — sandbox only: no TikTok writes, no paid labels, no supplier messages.</li>
            <li><b className="text-paper">APPROVAL</b> — real integrations; every label purchase and supplier release waits for owner approval.</li>
            <li><b className="text-paper">AUTOPILOT</b> — acts automatically within limits. Locked until every readiness check passes.</li>
          </ul>
          {owner ? (
            <form action={setModeAction} className="grid gap-2 sm:grid-cols-3 sm:items-end">
              <Select name="mode" label="Mode" defaultValue={s.mode} options={[{ value: "DEMO", label: "Demo" }, { value: "APPROVAL", label: "Approval" }, { value: "AUTOPILOT", label: "Autopilot" }]} />
              <Input name="confirm" label='Type "LIVE" to leave Demo' autoComplete="off" />
              <ConfirmButton message="Change the automation mode?">Set mode</ConfirmButton>
            </form>
          ) : null}
          <h4 className="mt-4 mb-2 text-xs uppercase tracking-widest text-mute">Autopilot readiness</h4>
          <ul className="space-y-1 text-sm">
            {readiness.map((c) => <li key={c.key} className="flex gap-2"><span className={c.ok ? "text-ok" : "text-bad"}>{c.ok ? "✓" : "✗"}</span><span>{c.label}{c.detail ? <span className="block text-xs text-mute">{c.detail}</span> : null}</span></li>)}
          </ul>
          {owner ? (
            <form action={confirmE2eAction} className="mt-3 flex flex-wrap items-end gap-2">
              {s.e2eTestsConfirmedAt ? (
                <><input type="hidden" name="statement" value="" /><input type="hidden" name="revoke" value="on" /><span className="text-xs text-silver-2">E2E confirmed {fmtDate(s.e2eTestsConfirmedAt)}</span><Button variant="ghost">Revoke</Button></>
              ) : (
                <><Input name="statement" label='Type: "I completed end-to-end testing with real accounts"' className="w-80" autoComplete="off" /><Button variant="ghost">Confirm</Button></>
              )}
            </form>
          ) : null}
        </Card>

        <Card title="Limits & fulfillment policy">
          <form action={saveLimitsAction} className="grid gap-2 sm:grid-cols-2">
            <Input name="maxLabelCostPerPackage" label="Max label cost / package $ (autopilot)" defaultValue={d(s.maxLabelCostPerPackageCents)} disabled={!owner} />
            <Input name="maxDailyLabelSpend" label="Max label spend / day $ (autopilot)" defaultValue={d(s.maxDailyLabelSpendCents)} disabled={!owner} />
            <Input name="maxPackagesPerHour" label="Max packages / hour (autopilot)" defaultValue={String(s.maxPackagesPerHour)} disabled={!owner} />
            <Input name="restockBudget" label="Restock budget $ (auto-approve POs ≤)" defaultValue={d(s.restockBudgetCents)} disabled={!owner} />
            <label className="flex items-center gap-2 text-xs text-silver-2"><input type="checkbox" name="consolidationEnabled" defaultChecked={s.consolidationEnabled} disabled={!owner} /> Consolidate orders per buyer during LIVE</label>
            <Input name="finalizeAfterLiveMinutes" label="Finalize packages N min after LIVE ends" defaultValue={String(s.finalizeAfterLiveMinutes)} disabled={!owner} />
            <Input name="shipDeadlineSafetyHours" label="Ship-by safety margin (hours)" defaultValue={String(s.shipDeadlineSafetyHours)} disabled={!owner} />
            <Input name="supplierAckTimeoutMinutes" label="Supplier acknowledgement timeout (min)" defaultValue={String(s.supplierAckTimeoutMinutes)} disabled={!owner} />
            <Input name="estReferralFeeBps" label="Est. TikTok referral fee (bps)" defaultValue={String(s.estReferralFeeBps)} disabled={!owner} />
            <Input name="estTransactionFeeBps" label="Est. transaction fee (bps)" defaultValue={String(s.estTransactionFeeBps)} disabled={!owner} />
            <Input name="lowMarginThresholdBps" label="Low-margin warning (bps)" defaultValue={String(s.lowMarginThresholdBps)} disabled={!owner} />
            <Input name="minProfitPerOrder" label="Minimum profit per order $ (pricing)" defaultValue={d(s.minProfitPerOrderCents)} disabled={!owner} />
            <Input name="estLabelCost" label="Typical TikTok label cost $ (pricing)" defaultValue={d(s.estLabelCostCents)} disabled={!owner} />
            <Input name="estFixedFeePerOrder" label="Fixed fee per order $ (pricing, if any)" defaultValue={d(s.estFixedFeePerOrderCents)} disabled={!owner} />
            <Input name="dropshipMaxStockAgeHours" label="Dropship: stop selling if supplier stock older than (hours, 0 = never)" defaultValue={String(s.dropshipMaxStockAgeHours)} disabled={!owner} />
            <Input name="piiRetentionDays" label="Customer address retention (days after delivery)" defaultValue={String(s.piiRetentionDays)} disabled={!owner} />
            <Input name="labelRetentionDays" label="Label file retention (days)" defaultValue={String(s.labelRetentionDays)} disabled={!owner} />
            <Input name="webhookRetentionDays" label="Webhook payload retention (days)" defaultValue={String(s.webhookRetentionDays)} disabled={!owner} />
            {owner ? <div className="sm:col-span-2"><Button>Save</Button></div> : null}
          </form>
        </Card>
      </div>

      <Card title="TikTok Shop" className="mt-4" actions={can(user.role, "integrations.manage") ? <div className="flex gap-2">{env().TIKTOK_APP_KEY ? <LinkButton href="/api/tiktok/oauth/start">Connect TikTok Shop</LinkButton> : <Badge tone="warn">TIKTOK_APP_KEY not configured</Badge>}</div> : null}>
        <Table head={["Shop", "Status", "Token expires", "Scopes", ...(can(user.role, "integrations.manage") ? ["Actions"] : [])]} empty="No shop connected.">
          {shops.map((sh) => (
            <tr key={sh.id}>
              <Td>{sh.shopName} {sh.isMock ? <Badge tone="warn">SANDBOX</Badge> : null}<div className="font-mono text-[11px] text-mute">{sh.shopId}</div></Td>
              <Td><StatusBadge status={sh.status} />{sh.lastError ? <div className="text-[11px] text-bad">{sh.lastError}</div> : null}</Td>
              <Td className="text-xs">{fmtDate(sh.accessTokenExpiresAt)}<div className="text-mute">refresh: {fmtDate(sh.refreshTokenExpiresAt)}</div></Td>
              <Td className="max-w-xs text-[11px] text-mute">{sh.grantedScopes.join(", ") || "—"}</Td>
              {can(user.role, "integrations.manage") ? (
                <Td className="space-x-2 text-xs">
                  {(["capabilities", "products", "warehouses", "inventory"] as const).map((j) => (
                    <form key={j} action={shopJobAction} className="inline"><input type="hidden" name="shopId" value={sh.id} /><input type="hidden" name="job" value={j} /><button className="underline">{j === "capabilities" ? "Check capabilities" : j === "inventory" ? "Push inventory" : `Sync ${j}`}</button></form>
                  ))}
                </Td>
              ) : null}
            </tr>
          ))}
        </Table>
        {shops.map((sh) => sh.capabilities.length ? (
          <div key={sh.id} className="mt-4">
            <h4 className="mb-2 text-xs uppercase tracking-widest text-mute">Capabilities — {sh.shopName}</h4>
            <Table head={["Capability", "Status", "Detail", "Checked"]}>
              {CAPABILITIES.map((c) => {
                const r = sh.capabilities.find((x) => x.capability === c.key);
                return <tr key={c.key}><Td>{c.label}</Td><Td>{r ? <StatusBadge status={r.status} /> : <Badge tone="mute">not checked</Badge>}</Td><Td className="text-xs text-silver-2">{r?.detail ?? (c.inferredFrom ? `inferred from ${c.inferredFrom} (write call not probed)` : "")}</Td><Td className="text-xs">{fmtDate(r?.checkedAt)}</Td></tr>;
              })}
            </Table>
          </div>
        ) : null)}
        <p className="mt-3 text-xs text-warn">{unverified.length} TikTok endpoint definitions are unverified against your Partner Center API reference ({unverified.slice(0, 6).join(", ")}{unverified.length > 6 ? ", …" : ""}). Verify each in sandbox before leaving DEMO — see docs/TIKTOK_API_SETUP.md.</p>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="LIVE auctions">
          <p className="mb-2 text-xs text-silver-2">Fixed-price LIVE selling is always available. Auctions require (1) account eligibility confirmed in Seller Center, (2) auctions enabled here, and (3) per-product category eligibility. Moissanite and other diamond simulants (incl. CZ, rhinestone, crystal) are blocked. Source: {AUCTION_POLICY_SOURCE}</p>
          <form action={auctionAccountAction} className="space-y-2">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirmAccount" defaultChecked={Boolean(s.auctionAccountEligibilityConfirmedAt)} disabled={!can(user.role, "auction.confirm")} /> I verified in TikTok Seller Center that this account is eligible for LIVE auctions {s.auctionAccountEligibilityConfirmedAt ? `(${fmtDate(s.auctionAccountEligibilityConfirmedAt)})` : ""}</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="auctionsEnabled" defaultChecked={s.auctionsEnabled} disabled={!can(user.role, "auction.confirm")} /> Enable auction workflow</label>
            {can(user.role, "auction.confirm") ? <Button variant="ghost">Save</Button> : null}
          </form>
        </Card>

        <Card title="Background jobs" actions={owner ? <form action={runJobsNowAction}><button className="text-xs underline">Run due jobs now</button></form> : null}>
          <div className="mb-3 flex flex-wrap gap-2">{jobCounts.map((j) => <Badge key={j.status} tone={j.status === "DEAD" ? "bad" : "mute"}>{j.status}: {j._count}</Badge>)}{webhookFails ? <Badge tone="bad">Failed webhooks: {webhookFails}</Badge> : null}</div>
          <Table head={["Dead-lettered job", "Attempts", "Last error", ...(owner ? [""] : [])]} empty="No dead-lettered jobs.">
            {deadJobs.map((j) => <tr key={j.id}><Td className="font-mono text-xs">{j.type}</Td><Td>{j.attempts}</Td><Td className="max-w-xs truncate text-xs text-bad">{j.lastError}</Td>{owner ? <Td><form action={retryJobAction}><input type="hidden" name="id" value={j.id} /><button className="text-xs underline">Retry</button></form></Td> : null}</tr>)}
          </Table>
        </Card>

        <Card title="Notifications" actions={<form action={markNotificationsRead}><button className="text-xs underline">Mark all read</button></form>}>
          <p className="mb-2 text-xs text-mute">Email alerts: {emailConfigured ? "configured (critical alerts + daily report)" : "not configured — set RESEND_API_KEY, ALERT_EMAIL_FROM, ALERT_EMAIL_TO"}</p>
          <ul className="max-h-96 space-y-2 overflow-y-auto text-sm">
            {notifications.map((n) => (
              <li key={n.id} className={n.readAt ? "opacity-60" : ""}>
                <Badge tone={n.severity === "CRITICAL" ? "bad" : n.severity === "WARNING" ? "warn" : "mute"}>{n.severity}</Badge> <b>{n.title}</b> <span className="text-xs text-mute">{fmtDate(n.createdAt)}</span>
                <div className="text-xs text-silver-2">{n.body}</div>
              </li>
            ))}
            {notifications.length === 0 ? <li className="text-mute">No notifications.</li> : null}
          </ul>
        </Card>

        <Card title="Demo data & privacy">
          {can(user.role, "integrations.manage") ? (
            <div className="space-y-3">
              <p className="text-xs text-silver-2">Simulated data is flagged everywhere and excluded from real financial reports. It never calls TikTok or suppliers.</p>
              <form action={sandboxShopAction}><Button variant="ghost">Create sandbox shop</Button></form>
              <form action={sandboxOrdersAction} className="flex items-end gap-2"><Input name="count" label="Simulated orders (DEMO mode)" defaultValue="5" className="w-24" /><Button variant="ghost" disabled={s.mode !== "DEMO"}>Generate</Button></form>
            </div>
          ) : null}
          {owner ? (
            <form action={deleteCustomerDataAction} className="mt-4 flex items-end gap-2">
              <Input name="tiktokOrderId" label="Delete customer personal data for TikTok order id" />
              <ConfirmButton variant="danger" message="Permanently delete this customer's stored address and name?">Delete</ConfirmButton>
            </form>
          ) : null}
        </Card>
      </div>
    </>
  );
}
