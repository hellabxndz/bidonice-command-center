import Link from "next/link";
import { requireUser } from "@/lib/auth/server";
import { NAV, can } from "@/lib/auth/rbac";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { getSettings } from "@/server/automation/settings";
import { logout } from "../logout-action";
import { pauseAction } from "./pause-action";
import { Badge } from "@/components/ui";
import { ConfirmButton } from "@/components/confirm-button";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  if (user.role === "FULFILLMENT_PARTNER") redirect("/portal");
  const settings = await getSettings();
  const nav = NAV.filter((n) => can(user.role, n.permission));
  const unread = can(user.role, "notifications.view")
    ? await prisma.notification.count({ where: { readAt: null, severity: { in: ["WARNING", "CRITICAL"] }, audience: { has: user.role } } })
    : 0;
  const pendingApprovals = user.role === "OWNER" ? await prisma.approval.count({ where: { status: "PENDING" } }) : 0;

  const navList = (
    <nav className="flex flex-col gap-0.5">
      {nav.map((n) => (
        <Link key={n.href} href={n.href} className="rounded-lg px-3 py-2 text-sm text-silver hover:bg-ink-3 hover:text-paper">
          {n.label}
        </Link>
      ))}
    </nav>
  );

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[240px_1fr]">
      <aside className="hidden border-r hairline bg-ink-2 p-4 lg:flex lg:flex-col lg:gap-6">
        <Link href="/" className="px-3 pt-2">
          <div className="font-[family-name:var(--font-display)] text-2xl tracking-[0.1em] metal">BidOnIce</div>
          <div className="text-[10px] uppercase tracking-[0.35em] text-silver-2">Command Center</div>
        </Link>
        {navList}
        <div className="mt-auto space-y-2 px-3 text-xs text-mute">
          <div className="text-silver">{user.name}</div>
          <div>{user.role.replace("_", " ")}</div>
          <form action={logout}><button className="underline hover:text-paper">Sign out</button></form>
        </div>
      </aside>
      <div className="min-w-0">
        <header className="sticky top-0 z-20 flex items-center gap-2 border-b hairline bg-ink/90 px-4 py-3 backdrop-blur sm:px-6">
          <details className="relative lg:hidden">
            <summary className="rounded-lg border hairline px-3 py-1.5 text-sm" aria-label="Menu">Menu</summary>
            <div className="absolute left-0 top-11 w-64 rounded-xl border hairline bg-ink-2 p-2 shadow-2xl">
              {navList}
              <form action={logout} className="mt-2 border-t hairline px-3 pt-2"><button className="text-xs text-mute underline">Sign out ({user.name})</button></form>
            </div>
          </details>
          <span className="font-[family-name:var(--font-display)] text-lg metal lg:hidden">BidOnIce</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Link href="/settings" title="Automation mode"><Badge tone={settings.mode === "DEMO" ? "warn" : settings.mode === "AUTOPILOT" ? "ok" : "info"}>{settings.mode} MODE</Badge></Link>
            {settings.paused ? <Badge tone="bad">PAUSED</Badge> : null}
            {pendingApprovals > 0 ? <Link href="/shipping#approvals"><Badge tone="warn">{pendingApprovals} approval{pendingApprovals > 1 ? "s" : ""}</Badge></Link> : null}
            {unread > 0 ? <Link href="/#alerts"><Badge tone="bad">{unread} alert{unread > 1 ? "s" : ""}</Badge></Link> : null}
            {can(user.role, "emergency.pause") && !settings.paused ? (
              <form action={pauseAction}>
                <input type="hidden" name="reason" value="Emergency pause from header" />
                <ConfirmButton variant="danger" message="Stop all new label purchases and supplier dispatches now? Pending orders are kept and resume when the owner un-pauses.">Emergency pause</ConfirmButton>
              </form>
            ) : null}
          </div>
        </header>
        {settings.mode === "DEMO" ? (
          <div className="border-b border-warn/30 bg-warn/5 px-4 py-1.5 text-center text-xs text-warn sm:px-6">Demo Mode — every label purchase, supplier dispatch and TikTok write is simulated. Nothing real is bought or shipped.</div>
        ) : null}
        <main className="mx-auto max-w-7xl p-4 sm:p-6">{children}</main>
      </div>
    </div>
  );
}
