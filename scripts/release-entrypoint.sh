#!/bin/sh
set -eu
test "${NODE_ENV:-}" = production && test "${RELEASE_ID:-}" = "$(cat /srv/rag/RELEASE)" || { echo 'Release identity mismatch' >&2; exit 1; }
case "${1:-}" in
  api) exec node --import tsx apps/api/src/server.ts ;;
  worker) exec node --import tsx apps/api/src/worker.ts ;;
  migrate) exec node --import tsx packages/database/src/migrate.ts ;;
  web) test "$(cat apps/web/.next/BUILD_ID)" = "$RELEASE_ID" || { echo 'Web build identity mismatch' >&2; exit 1; }
       exec node apps/web/node_modules/next/dist/bin/next start apps/web --hostname "${WEB_BIND_HOST:-127.0.0.1}" --port "${WEB_PORT:-3000}" ;;
  *) echo 'Select web, api, worker or migrate' >&2; exit 1 ;;
esac
