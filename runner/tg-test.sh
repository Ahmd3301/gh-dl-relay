#!/usr/bin/env bash
# Sends one file larger than Telegram's 50 MB cloud limit through the local
# Bot API server, and prints a JSON result. The file is generated, not media.
set -euo pipefail

TOKEN="${1:-${TG_TOKEN:-}}"
if [ -z "$TOKEN" ]; then echo '{"ok": false, "error": "no bot token"}'; exit 0; fi
CHAT_ID="${2:?chat id required}"
PORT="${TG_PORT:-8081}"
SIZE_MB="${TG_TEST_MB:-60}"
FILE="${TG_TEST_FILE:-/tmp/tgtest-${SIZE_MB}mb.bin}"

if [ ! -f "$FILE" ]; then
  head -c $((SIZE_MB * 1024 * 1024)) /dev/urandom > "$FILE"
fi
BYTES="$(stat -c %s "$FILE")"

START="$(date +%s)"
RESPONSE="$(curl -sS --max-time 600 \
  -F "chat_id=${CHAT_ID}" \
  -F "document=@${FILE}" \
  -F "caption=${SIZE_MB} MB test file sent through the local Bot API server" \
  "http://127.0.0.1:${PORT}/bot${TOKEN}/sendDocument" 2>&1 || true)"
SECONDS_TAKEN="$(( $(date +%s) - START ))"

RESPONSE="$RESPONSE" BYTES="$BYTES" SECONDS_TAKEN="$SECONDS_TAKEN" python3 - <<'PY'
import json, os
raw = os.environ.get('RESPONSE', '')
try:
    data = json.loads(raw)
except Exception:
    print(json.dumps({'ok': False, 'bytes': int(os.environ['BYTES']), 'error': raw[:400]}))
    raise SystemExit(0)
result = data.get('result') or {}
print(json.dumps({
    'ok': bool(data.get('ok')),
    'bytes': int(os.environ['BYTES']),
    'seconds': int(os.environ['SECONDS_TAKEN']),
    'message_id': result.get('message_id'),
    'document_file_id': (result.get('document') or {}).get('file_id'),
    'error': None if data.get('ok') else str(data.get('description') or data)[:400],
}))
PY
