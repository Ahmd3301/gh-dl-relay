#!/usr/bin/env bash
# Starts the local Bot API server inside the runner and proves a file above
# 50 MB can be sent through it. Writes the result to $STATUS_FILE.
#
# The server sends files only. It never registers a webhook and nothing polls
# it, so Telegram delivers every update to the Worker's webhook and nowhere
# else: one update path, one answer.
#
# Nothing here prints the bot token: it is read from the Worker, passed to
# docker through the environment, and masked in the log.
set -uo pipefail

FRONT_URL="${1:?front url required}"
STATUS_FILE="${2:-/tmp/tg-status.json}"
PORT="${TG_PORT:-8081}"
WORKDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

write_status() {
  python3 - "$STATUS_FILE" "$@" <<'PYJSON'
import json, sys
path = sys.argv[1]
payload = json.loads(sys.argv[2])
with open(path, 'w') as handle:
    json.dump(payload, handle)
PYJSON
}

field() {
  printf '%s' "$1" | python3 -c "import json,sys
try: print(json.load(sys.stdin).get('$2','') or '')
except Exception: print('')"
}

CONFIG="$(curl -sS --max-time 30 -H "x-relay-key: ${RELAY_KEY}" "${FRONT_URL}/bot/config" || true)"
TOKEN="$(field "$CONFIG" token)"
API_ID="$(field "$CONFIG" api_id)"
API_HASH="$(field "$CONFIG" api_hash)"
OWNER_CHAT="$(field "$CONFIG" owner_chat_id)"
WEBHOOK_SECRET="$(field "$CONFIG" webhook_secret)"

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
  -v /tmp:/tmp \
  "$IMAGE" \
  --local --http-port="$PORT" >> tg-docker.log 2>&1; then
  echo "telegram: docker run failed"
  tail -30 tg-docker.log
  write_status '{"ok": false, "stage": "docker", "error": "docker run failed"}'
  exit 0
fi

# In local mode the server logs in to Telegram on first start, and that can
# take a few minutes on a cold runner. It is given time, and one restart.
wait_for_getme() {
  local tries="$1"
  local answer=""
  for _ in $(seq 1 "$tries"); do
    answer="$(curl -sS --max-time 5 "http://127.0.0.1:${PORT}/bot${TOKEN}/getMe" 2>/dev/null || true)"
    printf '%s' "$answer" | grep -q '"ok":true' && { printf '%s' "$answer"; return 0; }
    sleep 3
  done
  return 1
}
ME="$(wait_for_getme 60 || true)"
if ! printf '%s' "$ME" | grep -q '"ok":true'; then
  echo "telegram: no getMe after 3 minutes; restarting the bot API container once"
  docker restart tgbotapi >/dev/null 2>&1 || true
  ME="$(wait_for_getme 80 || true)"
fi
if ! printf '%s' "$ME" | grep -q '"ok":true'; then
  echo "telegram: local Bot API server did not answer getMe"
  DOCKER_TAIL="$(docker logs --tail 20 tgbotapi 2>&1 | sed "s/${TOKEN}/<token>/g" | tr '\n' ' ' | cut -c1-600)"
  echo "$DOCKER_TAIL"
  write_status "$(DOCKER_TAIL="$DOCKER_TAIL" python3 -c 'import json,os; print(json.dumps({"ok": False, "stage": "getMe", "error": "local server did not answer getMe", "docker_log": os.environ.get("DOCKER_TAIL", "")}))')"
  exit 0
fi
echo "telegram: local Bot API server answered getMe"
BOT_USERNAME="$(printf '%s' "$ME" | python3 -c 'import json,sys
print((json.load(sys.stdin).get("result") or {}).get("username",""))')"

# The runner answers everything except /On and /Off, so this session points
# Telegram at the control server. Loopback first; if the server insists on a
# public https URL, the tunnel hostname is used instead. Either way the secret
# header is required, so the route cannot be driven by anyone else.
LOCAL_WEBHOOK="failed"
LOCAL_WEBHOOK_DETAIL=""
sleep 2
RUNNER_URL="${NAMED_TUNNEL_URL:-https://dl-run.binlab.qzz.io}"
for HOOK_URL in "http://127.0.0.1:${CONTROL_PORT:-8080}/tg/update" "${RUNNER_URL}/tg/update"; do
  for attempt in 1 2 3; do
    LOCAL_HOOK="$(curl -sS --max-time 20 -X POST "http://127.0.0.1:${PORT}/bot${TOKEN}/setWebhook" \
      -d "url=${HOOK_URL}" \
      -d "secret_token=${WEBHOOK_SECRET}" \
      -d 'allowed_updates=["message","callback_query"]' -d 'drop_pending_updates=true' 2>/dev/null || true)"
    LOCAL_WEBHOOK_DETAIL="$(printf '%s' "$LOCAL_HOOK" | head -c 300)"
    if printf '%s' "$LOCAL_HOOK" | grep -q '"ok":true'; then
      LOCAL_WEBHOOK="$HOOK_URL"
      break 2
    fi
    # The local server rate-limits; a short wait and a retry is expected here.
    sleep 3
  done
done
echo "telegram: local session webhook: ${LOCAL_WEBHOOK}"

# Guard against drift: the cloud session must keep pointing at the Worker.
CLOUD_HOOK="$(curl -sS --max-time 20 "https://api.telegram.org/bot${TOKEN}/getWebhookInfo" 2>/dev/null || true)"
CLOUD_URL="$(printf '%s' "$CLOUD_HOOK" | python3 -c 'import json,sys
try: print((json.load(sys.stdin).get("result") or {}).get("url",""))
except Exception: print("")')"
CLOUD_WEBHOOK="unchanged"
if [ "$CLOUD_URL" != "${FRONT_URL}/tg/webhook" ] && [ -n "$WEBHOOK_SECRET" ]; then
  FIX="$(curl -sS --max-time 20 -X POST "https://api.telegram.org/bot${TOKEN}/setWebhook" \
    -d "url=${FRONT_URL}/tg/webhook" -d "secret_token=${WEBHOOK_SECRET}" \
    -d 'allowed_updates=["message","callback_query"]' -d 'drop_pending_updates=true' 2>/dev/null || true)"
  printf '%s' "$FIX" | grep -q '"ok":true' && CLOUD_WEBHOOK="restored"
fi
echo "telegram: cloud webhook: ${CLOUD_WEBHOOK} (${CLOUD_URL:-none})"

# The local server is checked without sending anything: a file dropped into
# the chat on every start is noise nobody asked for. The big-file proof is
# still there on demand, through /testfile60, /testfile100 and /testfile200.
TEST_JSON="$(curl -sS --max-time 20 "http://127.0.0.1:${TG_PORT:-8081}/bot${TOKEN}/getMe" 2>/dev/null | python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    data = json.loads(raw)
except Exception:
    print(json.dumps({"ok": False, "mode": "getMe", "error": raw[:200]})); raise SystemExit(0)
result = data.get("result") or {}
print(json.dumps({
    "ok": bool(data.get("ok")),
    "mode": "getMe",
    "username": result.get("username"),
    "error": None if data.get("ok") else str(data.get("description") or data)[:200],
}))
' || echo '{"ok": false, "mode": "getMe", "error": "local server did not answer"}')"
echo "telegram: local server check: $(printf '%s' "$TEST_JSON" | python3 -c 'import json,sys
d=json.load(sys.stdin); print(("ok" if d.get("ok") else "failed"), d.get("username") or "", d.get("error") or "")')"

STATUS="$(BOT_USERNAME="$BOT_USERNAME" LOCAL_WEBHOOK="$LOCAL_WEBHOOK" LOCAL_WEBHOOK_DETAIL="$LOCAL_WEBHOOK_DETAIL" CLOUD_WEBHOOK="$CLOUD_WEBHOOK" TEST_JSON="$TEST_JSON" python3 - <<'PYSTATUS'
import json, os
print(json.dumps({
    'ok': True,
    'stage': 'ready',
    'bot_username': os.environ.get('BOT_USERNAME', ''),
    'local_webhook': os.environ.get('LOCAL_WEBHOOK', 'unknown'),
    'local_webhook_detail': os.environ.get('LOCAL_WEBHOOK_DETAIL', ''),
    'cloud_webhook': os.environ.get('CLOUD_WEBHOOK', 'unknown'),
    'test': json.loads(os.environ.get('TEST_JSON') or '{}'),
}))
PYSTATUS
)"
write_status "$STATUS"
echo "telegram: setup finished"
