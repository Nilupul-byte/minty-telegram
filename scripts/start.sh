#!/bin/sh
# Railway entrypoint: one repo, two services. RAILWAY_SERVICE_NAME is set by Railway;
# MINTY_ROLE overrides it. MINTY_HOLD=1 keeps the container idle (data migration).
set -e
if [ "${MINTY_HOLD:-}" = "1" ]; then echo "[start] MINTY_HOLD=1, idling"; exec sleep infinity; fi
role="${MINTY_ROLE:-${RAILWAY_SERVICE_NAME:-}}"
case "$role" in
  signer) exec npx tsx src/signer/server.ts ;;
  bot) exec npx tsx src/bot.ts ;;
  *) echo "[start] set MINTY_ROLE to signer or bot (got '$role')"; exit 1 ;;
esac
