#!/bin/sh
set -eu
case "${CODISCUSS_MODE:-}" in
  "") if [ -f "${DATABASE_PATH:-/data/discuss.sqlite3}" ]; then exec python server.py --no-demo; fi ;;
  site) exec python server.py --no-demo ;;
  entry) ;;
  *) echo "CODISCUSS_MODE must be site or entry / CODISCUSS_MODE 只能是 site 或 entry" >&2; exit 1 ;;
esac
exec codiscuss-entry start
