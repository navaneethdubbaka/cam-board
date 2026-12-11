#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$ROOT/data/backups"
NAME="whiteboard-$(date -u +%Y%m%dT%H%M%SZ).db"
DEST="$ROOT/data/backups/$NAME"
# Use SQLite's backup API; never copy a live WAL database.
docker compose -f "$ROOT/docker-compose.yml" exec -T whiteboard-api sh -c "mkdir -p /data/backups && sqlite3 /data/whiteboard.db \".backup '/data/backups/$NAME'\"" || sqlite3 "$ROOT/data/whiteboard.db" ".backup '$DEST'"
echo "$DEST"
