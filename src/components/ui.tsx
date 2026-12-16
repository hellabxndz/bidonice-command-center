import Link from "next/link";
import type { ReactNode } from "react";

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h1 className="font-[family-name:var(--font-display)] text-3xl tracking-wide metal">{title}</h1>
        {subtitle ? <p className="mt-1 text-sm text-silver-2">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

export function Card({ title, children, className = "", actions }: { title?: string; children: ReactNode; className?: string; actions?: ReactNode }) {
  return (
    <section className={`rounded-xl border hairline bg-ink-2 p-4 sm:p-5 ${className}`}>
      {title ? (
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-[0.18em] text-silver-2">{title}</h2>
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "ok" | "warn" | "bad" | "mute" }) {
  const color = tone === "ok" ? "text-ok" : tone === "warn" ? "text-warn" : tone === "bad" ? "text-bad" : tone === "mute" ? "text-mute" : "text-paper";
  return (
    <div className="rounded-xl border hairline bg-ink-2 p-4">
      <div className="text-[11px] uppercase tracking-[0.16em] text-silver-2">{label}</div>
      <div className={`num mt-1 text-2xl font-light ${color}`}>{value}</div>
      {hint ? <div className="mt-1 text-xs text-mute">{hint}</div> : null}
    </div>
  );
}

const TONES: Record<string, string> = {
  ok: "border-ok/40 text-ok",
  warn: "border-warn/40 text-warn",
  bad: "border-bad/40 text-bad",
  info: "border-silver/40 text-silver",
  mute: "border-line text-mute",
};
const STATUS_TONE: Record<string, keyof typeof TONES> = {
  READY_TO_FULFILL: "info", IN_FULFILLMENT: "info", SHIPPED: "ok", DELIVERED: "ok", COMPLETED: "ok", CANCELLED: "mute", NEEDS_ATTENTION: "bad", AWAITING_PAYMENT: "warn", ON_HOLD: "warn",
  OPEN: "mute", FINALIZED: "info", LABEL_PENDING_APPROVAL: "warn", LABEL_PURCHASED: "info", SUPPLIER_NOTIFIED: "info", SUPPLIER_ACKNOWLEDGED: "info", PACKING: "info", PACKED: "info", AWAITING_COLLECTION: "info", IN_TRANSIT: "ok", DELAYED: "warn", LOST: "bad", RETURNED: "warn", EXCEPTION: "bad",
  PENDING: "warn", APPROVED: "ok", REJECTED: "bad", CONSUMED: "mute", SENT: "info", ACKNOWLEDGED: "info", HANDED_OFF: "ok", FAILED: "bad",
  ACTIVE: "ok", SANDBOX: "warn", NOT_CONFIGURED: "mute", PENDING_AUTHORIZATION: "warn", SUSPENDED: "bad",
  CONNECTED: "ok", TOKEN_EXPIRING: "warn", TOKEN_EXPIRED: "bad", DEAUTHORIZED: "bad", ERROR: "bad", NOT_CONNECTED: "mute",
  MISSING: "bad", UNTESTED: "warn", DEAD: "bad", RUNNING: "info", SUCCEEDED: "ok",
  CRITICAL: "bad", WARNING: "warn", INFO: "info", LIVE: "ok", ENDED: "mute", SCHEDULED: "info",
  DEMO: "warn", APPROVAL: "info", AUTOPILOT: "ok", PURCHASED: "ok", NONE: "mute", IN_FLIGHT: "warn", NEEDS_VERIFICATION: "bad",
  AWAITING_OWNER: "warn", AWAITING_TIKTOK: "info", AWAITING_RETURN: "info", RESOLVED: "ok",
  CONFIRMED_ELIGIBLE: "ok", NOT_ELIGIBLE: "bad", UNVERIFIED: "warn",
};

export function Badge({ children, tone = "info" }: { children: ReactNode; tone?: keyof typeof TONES }) {
  return <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium tracking-wide ${TONES[tone]}`}>{children}</span>;
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONE[status] ?? "mute"}>{status.replace(/_/g, " ")}</Badge>;
}

export function SimBadge({ show }: { show: boolean }) {
  return show ? <Badge tone="warn">SIMULATED</Badge> : null;
}

export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: string }) {
  const hasRows = Array.isArray(children) ? children.length > 0 : Boolean(children);
  return (
    <div className="-mx-4 overflow-x-auto sm:mx-0">
      <table className="w-full min-w-[640px] text-sm">
        <thead>
          <tr className="border-b hairline text-left text-[11px] uppercase tracking-[0.14em] text-silver-2">
            {head.map((h, i) => <th key={i} className="px-3 py-2 font-medium">{h}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
      {!hasRows ? <p className="px-3 py-6 text-center text-sm text-mute">{empty ?? "Nothing here yet."}</p> : null}
    </div>
  );
}

export function Td({ children, className = "" }: { children?: ReactNode; className?: string }) {
  return <td className={`px-3 py-2 align-top ${className}`}>{children}</td>;
}

const btn = "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-40";
export const buttonClass = {
  primary: `${btn} bg-paper text-ink hover:bg-silver`,
  ghost: `${btn} border hairline text-paper hover:bg-ink-3`,
  danger: `${btn} border border-bad/50 text-bad hover:bg-bad/10`,
};

export function Button({ children, variant = "primary", ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof buttonClass }) {
  return <button {...rest} className={`${buttonClass[variant]} ${rest.className ?? ""}`}>{children}</button>;
}

export function LinkButton({ href, children, variant = "ghost" }: { href: string; children: ReactNode; variant?: keyof typeof buttonClass }) {
  return <Link href={href} className={buttonClass[variant]}>{children}</Link>;
}

const field = "w-full rounded-lg border hairline bg-ink px-3 py-2 text-sm text-paper placeholder:text-mute focus:border-silver";
export function Input(props: React.InputHTMLAttributes<HTMLInputElement> & { label?: string }) {
  const { label, ...rest } = props;
  return (
    <label className="block text-xs text-silver-2">
      {label ? <span className="mb-1 block">{label}</span> : null}
      <input {...rest} className={`${field} ${rest.className ?? ""}`} />
    </label>
  );
}
export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement> & { label?: string; options: Array<{ value: string; label: string }> }) {
  const { label, options, ...rest } = props;
  return (
    <label className="block text-xs text-silver-2">
      {label ? <span className="mb-1 block">{label}</span> : null}
      <select {...rest} className={field}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}
export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { label?: string }) {
  const { label, ...rest } = props;
  return (
    <label className="block text-xs text-silver-2">
      {label ? <span className="mb-1 block">{label}</span> : null}
      <textarea {...rest} className={field} />
    </label>
  );
}

export function Flash({ params }: { params: { ok?: string; error?: string } }) {
  if (!params.ok && !params.error) return null;
  return (
    <div role="status" className={`mb-4 rounded-lg border px-4 py-2 text-sm ${params.error ? "border-bad/50 text-bad" : "border-ok/50 text-ok"}`}>
      {params.error ?? params.ok}
    </div>
  );
}

export function Unavailable({ label, reason }: { label: string; reason: string }) {
  return (
    <div className="rounded-xl border border-dashed hairline p-4">
      <div className="text-[11px] uppercase tracking-[0.16em] text-silver-2">{label}</div>
      <div className="mt-1 text-sm text-mute">Unavailable — {reason}</div>
    </div>
  );
}

export function fmtDate(d: Date | null | undefined) {
  if (!d) return "—";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}
