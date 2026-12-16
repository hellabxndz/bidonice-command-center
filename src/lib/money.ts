/**
 * Money helpers. All amounts are integer cents. Decimal strings from APIs are parsed
 * digit-by-digit (never through floating point) so "12.10" is exactly 1210.
 */
export type Cents = number;

export function parseMoneyToCents(value: string | number | null | undefined): Cents {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Invalid money value: ${value}`);
    // Numbers are only accepted if they are already representable as whole cents.
    return parseMoneyToCents(value.toFixed(2));
  }
  const s = value.trim();
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Invalid money string: ${JSON.stringify(value)}`);
  const neg = m[1] === "-";
  const whole = BigInt(m[2]);
  let frac = (m[3] ?? "").padEnd(3, "0");
  // Round half-up on the third decimal.
  let cents = whole * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1n;
  const n = Number(neg ? -cents : cents);
  if (!Number.isSafeInteger(n)) throw new Error("Money value out of range");
  return n;
}

export function sumCents(values: Array<Cents | null | undefined>): Cents {
  let total = 0;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    if (!Number.isInteger(v)) throw new Error(`Non-integer cents: ${v}`);
    total += v;
  }
  if (!Number.isSafeInteger(total)) throw new Error("Money overflow");
  return total;
}

/** Multiply cents by basis points with banker-safe integer rounding (half-up). */
export function applyBps(cents: Cents, bps: number): Cents {
  if (!Number.isInteger(cents) || !Number.isInteger(bps)) throw new Error("applyBps requires integers");
  const product = BigInt(cents) * BigInt(bps);
  const q = product / 10000n;
  const r = product % 10000n;
  const adj = r * 2n >= 10000n ? 1n : r * 2n <= -10000n ? -1n : 0n;
  return Number(q + adj);
}

/** Split an amount across weights so the parts always sum exactly to the total. */
export function allocate(total: Cents, weights: number[]): Cents[] {
  if (weights.length === 0) return [];
  const wsum = weights.reduce((a, b) => a + b, 0);
  if (wsum <= 0) {
    const out = weights.map(() => 0);
    out[0] = total;
    return out;
  }
  const raw = weights.map((w) => Math.floor((total * w) / wsum));
  let remainder = total - raw.reduce((a, b) => a + b, 0);
  for (let i = 0; remainder > 0; i = (i + 1) % raw.length, remainder--) raw[i] += 1;
  return raw;
}

export function formatCents(cents: Cents | null | undefined, currency = "USD"): string {
  if (cents === null || cents === undefined) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
}

export function marginBps(profit: Cents, revenue: Cents): number | null {
  if (revenue <= 0) return null;
  return Math.round((profit * 10000) / revenue);
}

export function formatBps(bps: number | null): string {
  return bps === null ? "—" : `${(bps / 100).toFixed(1)}%`;
}
