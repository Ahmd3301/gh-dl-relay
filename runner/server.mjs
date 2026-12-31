// Small control server that runs inside the GitHub Actions runner.
//
// It is reachable only through the Cloudflare Tunnel that this same
// run joins, and every mutating call must carry the shared relay key.
// Nothing here downloads or serves media: phase 1 is the control path
// only (start, health, clean stop).
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { writeFileSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const PORT = Number(process.env.PORT || 8080);
const RELAY_KEY = process.env.RELAY_KEY || '';
const RUN_ID = process.env.GITHUB_RUN_ID || 'local';
const START_EPOCH = Number(process.env.START_EPOCH || Math.floor(Date.now() / 1000));
const RUNTIME_SECONDS = Number(process.env.RUNTIME_SECONDS || 19800);
const STOP_FLAG = process.env.STOP_FLAG || '/tmp/dl-stop-requested';
const TG_STATUS = process.env.TG_STATUS || '/tmp/tg-status.json';
const FRONT_URL = String(process.env.FRONT_URL || '').replace(/\/+$/, '');
const WORKDIR = join(dirname(fileURLToPath(import.meta.url)), '..');

function keyMatches(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

const state = { stopRequested: false, stopAt: null };

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const now = Math.floor(Date.now() / 1000);

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (url.pathname === '/health' || url.pathname === '/') {
      return send(res, 200, {
        ok: true,
        service: 'gh-dl-relay',
        run_id: RUN_ID,
        started_at: new Date(START_EPOCH * 1000).toISOString(),
        expires_at: new Date((START_EPOCH + RUNTIME_SECONDS) * 1000).toISOString(),
        uptime_seconds: now - START_EPOCH,
        stop_requested: state.stopRequested,
      });
    }
    // Diagnostic: what Telegram has queued for the local session. It should
    // stay at zero, because that server must never be the update target.
    if (url.pathname === '/tg/pending') {
      if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      (async () => {
        try {
          const configResponse = await fetch(`${FRONT_URL}/bot/config`, { headers: { 'x-relay-key': RELAY_KEY } });
          const config = await configResponse.json();
          const response = await fetch(`http://127.0.0.1:8081/bot${config.token}/getWebhookInfo`);
          const data = await response.json();
          const result = data.result || {};
          send(res, 200, { ok: true, pending: result.pending_update_count, webhook_url: result.url || '' });
        } catch (error) {
          send(res, 500, { ok: false, error: String(error.message || error) });
        }
      })();
      return undefined;
    }

    // Telegram side: what the local Bot API server setup found. Behind the
    // relay key, because it names the bot and a Telegram file id.
    if (url.pathname === '/tg/status') {
      if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      try {
        return send(res, 200, JSON.parse(readFileSync(TG_STATUS, 'utf8')));
      } catch {
        return send(res, 200, { ok: false, stage: 'none', error: 'no telegram status yet' });
      }
    }

    return send(res, 404, { ok: false, error: 'not_found' });
  }

  if (req.method === 'POST' && url.pathname === '/tg/test') {
    if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', async () => {
      let chatId = '';
      try {
        chatId = String(JSON.parse(body || '{}').chat_id || '');
      } catch {
        chatId = '';
      }
      if (!chatId) return send(res, 400, { ok: false, error: 'chat_id required' });
      try {
        const configResponse = await fetch(`${FRONT_URL}/bot/config`, {
          headers: { 'x-relay-key': RELAY_KEY },
          signal: AbortSignal.timeout(15000),
        });
        const config = await configResponse.json();
        if (!config.token) return send(res, 400, { ok: false, error: 'no bot token saved in the Worker' });
        execFile(
          'bash',
          [join(WORKDIR, 'runner', 'tg-test.sh'), '', chatId],
          { env: { ...process.env, TG_TOKEN: config.token }, timeout: 600000 },
          (error, stdout, stderr) => {
            if (error) return send(res, 500, { ok: false, error: String(stderr || error.message).slice(0, 400) });
            try {
              return send(res, 200, JSON.parse(stdout.trim().split('\n').pop()));
            } catch {
              return send(res, 500, { ok: false, error: stdout.slice(0, 400) });
            }
          },
        );
      } catch (error) {
        return send(res, 500, { ok: false, error: String(error.message || error) });
      }
    });
    return undefined;
  }

  if (req.method === 'POST' && url.pathname === '/stop') {
    if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      let requestedRun = null;
      try {
        requestedRun = JSON.parse(body || '{}').run_id ?? null;
      } catch {
        requestedRun = null;
      }
      if (requestedRun && String(requestedRun) !== String(RUN_ID)) {
        return send(res, 409, { ok: false, error: 'run_id_mismatch', run_id: RUN_ID });
      }
      if (state.stopRequested) {
        return send(res, 200, { ok: true, already: true, run_id: RUN_ID });
      }
      state.stopRequested = true;
      state.stopAt = new Date().toISOString();
      try {
        writeFileSync(STOP_FLAG, `${state.stopAt}\n`);
      } catch (error) {
        console.error(`could not write stop flag: ${error.message}`);
      }
      send(res, 202, { ok: true, stopping: true, run_id: RUN_ID, requested_at: state.stopAt });
      console.log(`stop requested at ${state.stopAt} for run ${RUN_ID}`);
    });
    return undefined;
  }

  return send(res, 405, { ok: false, error: 'method_not_allowed' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`gh-dl-relay control server on 127.0.0.1:${PORT} (run ${RUN_ID})`);
});
