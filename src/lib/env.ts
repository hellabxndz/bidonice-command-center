import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  APP_URL: z.string().url().default("http://localhost:3000"),
  // 32-byte key, base64. Generate: openssl rand -base64 32
  ENCRYPTION_KEY: z.string().min(40),
  // Secret used to HMAC buyer identifiers / IPs (no raw PII stored for grouping).
  HASH_SECRET: z.string().min(32),
  CRON_SECRET: z.string().min(24),
  TIKTOK_APP_KEY: z.string().optional(),
  TIKTOK_APP_SECRET: z.string().optional(),
  TIKTOK_SERVICE_ID: z.string().optional(),
  TIKTOK_API_BASE: z.string().url().default("https://open-api.tiktokglobalshop.com"),
  TIKTOK_AUTH_BASE: z.string().url().default("https://auth.tiktok-shops.com"),
  TIKTOK_AUTHORIZE_URL: z.string().url().default("https://services.us.tiktokshop.com/open/authorize"),
  STORAGE_DRIVER: z.enum(["s3", "local", "database"]).default("database"),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  ALERT_EMAIL_FROM: z.string().optional(),
  ALERT_EMAIL_TO: z.string().optional(),
});

export type Env = z.infer<typeof schema>;
let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid environment configuration: ${fields}`);
  }
  cached = parsed.data;
  return cached;
}

export function resetEnvCache() {
  cached = null;
}

export function tiktokConfigured(): boolean {
  const e = env();
  return Boolean(e.TIKTOK_APP_KEY && e.TIKTOK_APP_SECRET);
}
