/**
 * Redacts secrets and customer PII before anything is logged or written to the audit log.
 */
const SENSITIVE_KEY = /(token|secret|password|authorization|cookie|sign$|signature|recipient|address|phone|email|name_on|first_name|last_name|full_name|buyer_message|doc_url|label_url|postal|zip)/i;

export function redact<T>(value: T, depth = 0): T {
  if (depth > 8) return "[depth]" as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

type Level = "debug" | "info" | "warn" | "error";
function emit(level: Level, msg: string, meta?: Record<string, unknown>) {
  if (process.env.NODE_ENV === "test" && level === "debug") return;
  if (process.env.LOG_SILENT === "1") return;
  const line = JSON.stringify({ level, msg, ...(meta ? { meta: redact(meta) } : {}), t: new Date().toISOString() });
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
}

export const log = {
  debug: (m: string, meta?: Record<string, unknown>) => emit("debug", m, meta),
  info: (m: string, meta?: Record<string, unknown>) => emit("info", m, meta),
  warn: (m: string, meta?: Record<string, unknown>) => emit("warn", m, meta),
  error: (m: string, meta?: Record<string, unknown>) => emit("error", m, meta),
};
