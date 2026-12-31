// Small control server that runs inside the GitHub Actions runner.
//
// It is reachable only through the Cloudflare Tunnel that this same
// run joins, and every mutating call must carry the shared relay key.
// Nothing here downloads or serves media: phase 1 is the control path
// only (start, health, clean stop).
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const PORT = Number(process.env.PORT || 8080);
const RELAY_KEY = process.env.RELAY_KEY || '';
const RUN_ID = process.env.GITHUB_RUN_ID || 'local';
const START_EPOCH = Number(process.env.START_EPOCH || Math.floor(Date.now() / 1000));
const RUNTIME_SECONDS = Number(process.env.RUNTIME_SECONDS || 19800);
const STOP_FLAG = process.env.STOP_FLAG || '/tmp/dl-stop-requested';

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
    return send(res, 404, { ok: false, error: 'not_found' });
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
