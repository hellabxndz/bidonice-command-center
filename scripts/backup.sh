#!/usr/bin/env bash
# Logical backup of the BidOnIce database (complements Neon point-in-time restore).
#   DIRECT_URL=postgresql://... scripts/backup.sh [output-dir]
# Produces a compressed custom-format dump. The dump contains encrypted customer data; store it
# in private, access-controlled storage and keep ENCRYPTION_KEY separately (it is NOT in the dump).
set -euo pipefail
URL="${DIRECT_URL:-${DATABASE_URL:?set DIRECT_URL or DATABASE_URL}}"
OUT_DIR="${1:-./backups}"
mkdir -p "$OUT_DIR"
FILE="$OUT_DIR/bidonice-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump --format=custom --compress=9 --no-owner --no-privileges --file="$FILE" "$URL"
sha256sum "$FILE" > "$FILE.sha256"
echo "Backup written: $FILE ($(du -h "$FILE" | cut -f1))"
