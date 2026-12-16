import { redirect } from "next/navigation";
import { attemptLogin } from "@/lib/auth/login";
import { clientIpHash, getCurrentUser, setSessionCookie } from "@/lib/auth/server";
import { homeFor } from "@/lib/auth/rbac";
import { headers } from "next/headers";
import type { Role } from "@/generated/prisma/enums";

async function login(formData: FormData) {
  "use server";
  const email = String(formData.get("email") ?? "").slice(0, 200);
  const password = String(formData.get("password") ?? "").slice(0, 200);
  const r = await attemptLogin(email, password, await clientIpHash(), (await headers()).get("user-agent") ?? undefined);
  if (!r.ok) redirect(`/login?error=${encodeURIComponent(r.error)}`);
  await setSessionCookie(r.token, r.expiresAt);
  redirect(homeFor(r.role as Role));
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const user = await getCurrentUser();
  if (user) redirect(homeFor(user.role));
  const { error } = await searchParams;
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <div className="font-[family-name:var(--font-display)] text-4xl tracking-[0.12em] metal">BidOnIce</div>
          <div className="mt-2 text-[11px] uppercase tracking-[0.35em] text-silver-2">Command Center</div>
        </div>
        <form action={login} className="space-y-4 rounded-xl border hairline bg-ink-2 p-6">
          {error ? <p role="alert" className="rounded-lg border border-bad/50 px-3 py-2 text-sm text-bad">{error}</p> : null}
          <label className="block text-xs text-silver-2">
            <span className="mb-1 block">Email</span>
            <input name="email" type="email" autoComplete="username" required className="w-full rounded-lg border hairline bg-ink px-3 py-2 text-sm" />
          </label>
          <label className="block text-xs text-silver-2">
            <span className="mb-1 block">Password</span>
            <input name="password" type="password" autoComplete="current-password" required minLength={12} className="w-full rounded-lg border hairline bg-ink px-3 py-2 text-sm" />
          </label>
          <button className="w-full rounded-lg bg-paper py-2 text-sm font-medium text-ink hover:bg-silver">Sign in</button>
        </form>
        <p className="mt-4 text-center text-xs text-mute">Access is invitation-only. Contact the owner for an account.</p>
      </div>
    </main>
  );
}
