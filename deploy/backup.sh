#!/usr/bin/env bash
# Safe, zero-downtime online backup for Entmoot SQLite WAL DB + photo media store.
# Uses Node's built-in node:sqlite `VACUUM INTO` (no sqlite3 CLI required).
#
# Suggested daily cron (/etc/cron.d/entmoot-backup):
#   15 3 * * * entmoot /opt/entmoot/deploy/backup.sh /opt/entmoot/data/entmoot /var/backups/entmoot
set -euo pipefail

DATA_DIR="${1:-/opt/entmoot/data/entmoot}"
BACKUP_DIR="${2:-/var/backups/entmoot}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

DB_PATH="$DATA_DIR/entmoot.sqlite"
MEDIA_DIR="$DATA_DIR/media"

if [[ ! -f "$DB_PATH" ]]; then
  echo "ERROR: SQLite database not found at $DB_PATH" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"

SNAPSHOT_DB="$BACKUP_DIR/entmoot-$STAMP.sqlite"
echo "==> Creating atomic online SQLite snapshot at $SNAPSHOT_DB..."
node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
db.prepare("VACUUM INTO ?").run(process.argv[2]);
db.close();
' "$DB_PATH" "$SNAPSHOT_DB"
gzip -f "$SNAPSHOT_DB"

if [[ -d "$MEDIA_DIR" ]]; then
  MEDIA_ARCHIVE="$BACKUP_DIR/media-$STAMP.tar.gz"
  echo "==> Archiving photo store at $MEDIA_ARCHIVE..."
  tar -czf "$MEDIA_ARCHIVE" -C "$DATA_DIR" media
fi

echo "==> Pruning backups older than $KEEP_DAYS days..."
find "$BACKUP_DIR" -type f \( -name 'entmoot-*.sqlite.gz' -o -name 'media-*.tar.gz' \) -mtime +"$KEEP_DAYS" -delete

echo "==> Backup complete: $BACKUP_DIR"
