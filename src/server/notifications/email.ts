import { RetryableError } from "@/lib/errors";

/** Optional email delivery via the Resend HTTP API. No customer PII is ever included. */
export async function sendAlertEmail(subject: string, text: string) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.ALERT_EMAIL_FROM;
  const to = process.env.ALERT_EMAIL_TO;
  if (!key || !from || !to) return { skipped: true };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: to.split(",").map((s) => s.trim()), subject: `[BidOnIce] ${subject}`, text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new RetryableError(`Email provider returned ${res.status}`);
  return { skipped: false };
}
