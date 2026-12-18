import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { logout } from "../logout-action";

export const dynamic = "force-dynamic";

/** Fulfillment partner portal: only this supplier's assignments. No revenue, margins, payroll or other suppliers. */
export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const user = await requirePage("portal.access");
  const supplier = user.supplierId ? await prisma.supplier.findUnique({ where: { id: user.supplierId }, select: { name: true } }) : null;
  return (
    <div className="min-h-screen">
      <header className="flex items-center justify-between border-b hairline bg-ink-2 px-4 py-3">
        <Link href="/portal">
          <span className="font-[family-name:var(--font-display)] text-xl tracking-[0.1em] metal">BidOnIce</span>
          <span className="ml-3 text-xs uppercase tracking-[0.3em] text-silver-2">Fulfillment portal</span>
        </Link>
        <nav className="flex gap-3 text-xs text-silver-2 sm:gap-4">
          <Link href="/portal" className="hover:text-paper">Assignments</Link>
          <Link href="/portal/stock" className="hover:text-paper">Stock</Link>
        </nav>
        <div className="flex items-center gap-3 text-xs text-silver-2">
          <span>{supplier?.name ?? "Unlinked account"} · {user.name}</span>
          <form action={logout}><button className="underline">Sign out</button></form>
        </div>
      </header>
      <main className="mx-auto max-w-5xl p-4 sm:p-6">{children}</main>
    </div>
  );
}
