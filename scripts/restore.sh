#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then echo "Usage: $0 /path/to/backup.db" >&2; exit 64; fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "Stop whiteboard-api before restore. Restoring through SQLite backup API."
sqlite3 "$1" ".backup '$ROOT/data/whiteboard.db'"
