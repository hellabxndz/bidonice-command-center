// Test environment: an isolated Postgres database and throwaway secrets.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/bidonice_test";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.HASH_SECRET = "test-hash-secret-0123456789abcdefghijkl";
process.env.CRON_SECRET = "test-cron-secret-0123456789";
process.env.TIKTOK_APP_KEY = "test_app_key";
process.env.TIKTOK_APP_SECRET = "test_app_secret";
process.env.STORAGE_DRIVER = "database";
process.env.APP_URL = "https://bidonice.test";
process.env.LOG_SILENT = "1";
(process.env as Record<string, string>).NODE_ENV = "test";
