#!/usr/bin/env bash
# Restores a backup into a DISPOSABLE database and verifies it, without touching production.
#   VERIFY_DATABASE_URL=postgresql://.../bidonice_restore_check scripts/restore-verify.sh backups/bidonice-....dump
set -euo pipefail
DUMP="${1:?path to .dump}"
TARGET="${VERIFY_DATABASE_URL:?set VERIFY_DATABASE_URL to a disposable database}"
if [[ "$TARGET" == "${DATABASE_URL:-}" || "$TARGET" == "${DIRECT_URL:-}" ]]; then echo "Refusing: target is the live database"; exit 1; fi
[[ -f "$DUMP.sha256" ]] && sha256sum -c "$DUMP.sha256"
pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$TARGET" "$DUMP"
psql "$TARGET" -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT 'migrations applied: ' || count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL;
SELECT 'orders: ' || count(*) FROM "Order";
SELECT 'packages: ' || count(*) FROM "Package";
SELECT 'inventory rows: ' || count(*) FROM "InventoryBalance";
SELECT 'inventory constraint violations: ' || count(*) FROM "InventoryBalance" WHERE "onHand" < 0 OR "reserved" > "onHand";
SELECT 'audit entries: ' || count(*) FROM "AuditLog";
SQL
echo "Restore verified into the disposable target database."
