#!/usr/bin/env bash
# Starts the local Bot API server inside the runner and proves a file above
# 50 MB can be sent through it. Writes the result to $STATUS_FILE.
#
# Nothing here prints the bot token: it is read from the Worker, passed to
# docker through the environment, and masked in the log.
set -uo pipefail

FRONT_URL="${1:?front url required}"
STATUS_FILE="${2:-/tmp/tg-status.json}"
PORT="${TG_PORT:-8081}"
WORKDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

write_status() {
  python3 - "$STATUS_FILE" "$@" <<'PY'
import json, sys
path = sys.argv[1]
payload = json.loads(sys.argv[2])
with open(path, 'w') as handle:
    json.dump(payload, handle)
PY
}

CONFIG="$(curl -sS --max-time 30 -H "x-relay-key: ${RELAY_KEY}" "${FRONT_URL}/bot/config" || true)"
TOKEN="$(printf '%s' "$CONFIG" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("token",""))
except Exception: print("")')"
API_ID="$(printf '%s' "$CONFIG" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("api_id",""))
except Exception: print("")')"
API_HASH="$(printf '%s' "$CONFIG" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("api_hash",""))
except Exception: print("")')"
OWNER_CHAT="$(printf '%s' "$CONFIG" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("owner_chat_id",""))
except Exception: print("")')"
WEBHOOK_SECRET="$(printf '%s' "$CONFIG" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("webhook_secret",""))
except Exception: print("")')"

if [ -z "$TOKEN" ] || [ -z "$API_ID" ] || [ -z "$API_HASH" ]; then
  echo "telegram: bot settings are not saved in the Worker yet; skipping the local Bot API server"
  write_status '{"ok": false, "stage": "config", "error": "bot token, api_id or api_hash is not set"}'
  exit 0
fi

echo "::add-mask::$TOKEN"
echo "::add-mask::$API_HASH"
echo "telegram: bot settings loaded from the Worker"

mkdir -p /tmp/tgdata
IMAGE="${TG_IMAGE:-aiogram/telegram-bot-api:latest}"
echo "telegram: pulling $IMAGE"
if ! docker pull "$IMAGE" > tg-docker.log 2>&1; then
  echo "telegram: docker pull failed"
  tail -20 tg-docker.log
  write_status '{"ok": false, "stage": "docker_pull", "error": "could not pull the Bot API server image"}'
  exit 0
fi
docker rm -f tgbotapi >/dev/null 2>&1 || true
if ! docker run -d --name tgbotapi --network host \
  -e TELEGRAM_API_ID="$API_ID" \
  -e TELEGRAM_API_HASH="$API_HASH" \
  -v /tmp/tgdata:/var/lib/telegram-bot-api \
  "$IMAGE" \
  --local --http-port="$PORT" >> tg-docker.log 2>&1; then
  echo "telegram: docker run failed"
  tail -30 tg-docker.log
  write_status '{"ok": false, "stage": "docker", "error": "docker run failed"}'
  exit 0
fi

ME=""
for _ in $(seq 1 60); do
  ME="$(curl -sS --max-time 5 "http://127.0.0.1:${PORT}/bot${TOKEN}/getMe" 2>/dev/null || true)"
  printf '%s' "$ME" | grep -q '"ok":true' && break
  sleep 2
done
if ! printf '%s' "$ME" | grep -q '"ok":true'; then
  echo "telegram: local Bot API server did not answer getMe"
  docker logs --tail 40 tgbotapi 2>&1 | sed "s/${TOKEN}/<token>/g"
  write_status '{"ok": false, "stage": "getMe", "error": "local server did not answer getMe"}'
  exit 0
fi
echo "telegram: local Bot API server answered getMe"
BOT_USERNAME="$(printf '%s' "$ME" | python3 -c 'import json,sys
print((json.load(sys.stdin).get("result") or {}).get("username",""))')"

# Keep updates flowing to the Worker even if Telegram hands them to this
# session instead of the cloud one.
WEBHOOK_OK="false"
if [ -n "$WEBHOOK_SECRET" ]; then
  HOOK="$(curl -sS --max-time 20 -X POST "http://127.0.0.1:${PORT}/bot${TOKEN}/setWebhook" \
    -d "url=${FRONT_URL}/tg/webhook" -d "secret_token=${WEBHOOK_SECRET}" \
    -d 'allowed_updates=["message","callback_query"]' 2>/dev/null || true)"
  printf '%s' "$HOOK" | grep -q '"ok":true' && WEBHOOK_OK="true"
fi
echo "telegram: webhook set on the local server: ${WEBHOOK_OK}"

TEST_JSON='{"ok": false, "error": "no owner chat id yet: send /start to the bot once"}'
if [ -n "$OWNER_CHAT" ]; then
  TEST_JSON="$(bash "$WORKDIR/runner/tg-test.sh" "$TOKEN" "$OWNER_CHAT" 2>/dev/null || echo '{"ok": false, "error": "test script failed"}')"
fi
echo "telegram: big file test: $(printf '%s' "$TEST_JSON" | python3 -c 'import json,sys
d=json.load(sys.stdin); print(("ok" if d.get("ok") else "failed"), d.get("bytes"), d.get("error") or "")')"

STATUS="$(BOT_USERNAME="$BOT_USERNAME" WEBHOOK_OK="$WEBHOOK_OK" TEST_JSON="$TEST_JSON" python3 - <<'PY'
import json, os
print(json.dumps({
    'ok': True,
    'stage': 'ready',
    'bot_username': os.environ.get('BOT_USERNAME', ''),
    'webhook_on_local_server': os.environ.get('WEBHOOK_OK') == 'true',
    'test': json.loads(os.environ.get('TEST_JSON') or '{}'),
}))
PY
)"
write_status "$STATUS"
echo "telegram: setup finished"
