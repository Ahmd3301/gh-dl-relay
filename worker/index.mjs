// Front door for the downloader relay.
//
//   GET  /         service banner (public)
//   GET  /health   proxies the runner's health through the tunnel (public)
//   GET  /status   current or last run (needs the control key)
//   POST /start    starts the workflow if no run is active (needs the control key)
//   POST /stop     asks the live runner to shut down cleanly (needs the control key)
//
// No secret is in this file: the GitHub token, the control key and the
// relay key are Worker secrets.

const GITHUB_API = 'https://api.github.com';
const ACTIVE_STATES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyMatches(expected, actual) {
  if (!expected || !actual || expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return diff === 0;
}

function summarize(run) {
  if (!run) return null;
  return {
    id: run.id,
    number: run.run_number,
    status: run.status,
    conclusion: run.conclusion,
    created_at: run.created_at,
    updated_at: run.updated_at,
    html_url: run.html_url,
  };
}

function config(env) {
  return {
    owner: env.GH_OWNER || 'Ahmd3301',
    repo: env.GH_REPO || 'gh-dl-relay',
    workflow: env.GH_WORKFLOW || 'dl-relay.yml',
    ref: env.GH_REF || 'main',
    runnerUrl: String(env.RUNNER_URL || '').replace(/\/+$/, ''),
  };
}

async function gh(env, path, init = {}) {
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'gh-dl-relay-worker',
      'x-github-api-version': '2022-11-28',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  return response;
}

async function listRuns(env, cfg) {
  const response = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/runs?per_page=30`);
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`github runs list failed: ${response.status} ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  return data.workflow_runs || [];
}

async function getRun(env, cfg, runId) {
  const response = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/runs/${runId}`);
  if (!response.ok) return null;
  return response.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cfg = config(env);
    const route = url.pathname.replace(/\/+$/, '') || '/';

    if (route === '/' || route === '') {
      return json(200, {
        service: 'gh-dl-relay',
        hostname: url.hostname,
        repo: `https://github.com/${cfg.owner}/${cfg.repo}`,
        endpoints: ['GET /health', 'GET /status?key=…', 'POST /start?key=…', 'POST /stop?key=…'],
      });
    }

    if (route === '/health' && request.method === 'GET') {
      if (!cfg.runnerUrl) return json(500, { ok: false, error: 'runner_url_not_configured' });
      try {
        const response = await fetch(`${cfg.runnerUrl}/health`, {
          headers: { 'cache-control': 'no-store' },
          signal: AbortSignal.timeout(8000),
        });
        const body = await response.text();
        // A Cloudflare edge error (tunnel down) comes back as a 5xx response,
        // not a thrown error, so say plainly that the runner is not there.
        if (response.status >= 500) {
          return json(502, { ok: false, error: 'runner_unreachable', upstream_status: response.status });
        }
        return new Response(body, {
          status: response.status,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        });
      } catch (error) {
        return json(502, { ok: false, error: 'runner_unreachable', detail: String(error.message || error) });
      }
    }

    const provided = request.headers.get('x-dl-key') || url.searchParams.get('key') || '';
    if (!keyMatches(String(env.CONTROL_KEY || ''), provided)) {
      return json(401, { ok: false, error: 'unauthorized' });
    }

    try {
      if (route === '/status' && request.method === 'GET') {
        const runs = await listRuns(env, cfg);
        const active = runs.filter((run) => ACTIVE_STATES.has(run.status));
        return json(200, {
          ok: true,
          running: active.length > 0,
          active: summarize(active[0] || null),
          last: summarize(runs[0] || null),
        });
      }

      if (route === '/start') {
        if (request.method !== 'POST') return json(405, { ok: false, error: 'use_post' });
        const before = await listRuns(env, cfg);
        const active = before.filter((run) => ACTIVE_STATES.has(run.status));
        if (active.length) {
          return json(200, {
            ok: true,
            started: false,
            already_running: true,
            message: 'a run is already active',
            run: summarize(active[0]),
          });
        }
        const knownIds = new Set(before.map((run) => run.id));
        const dispatch = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`, {
          method: 'POST',
          body: JSON.stringify({ ref: cfg.ref }),
        });
        if (!dispatch.ok && dispatch.status !== 204) {
          const detail = await dispatch.text();
          return json(502, { ok: false, error: 'dispatch_failed', status: dispatch.status, detail: detail.slice(0, 300) });
        }
        let started = null;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await sleep(1500);
          const now = await listRuns(env, cfg);
          started = now.find((run) => !knownIds.has(run.id)) || null;
          if (started) break;
        }
        return json(200, {
          ok: true,
          started: true,
          already_running: false,
          run: summarize(started),
          note: started ? undefined : 'dispatched; GitHub had not listed the run yet',
        });
      }

      if (route === '/stop') {
        if (request.method !== 'POST') return json(405, { ok: false, error: 'use_post' });
        const runs = await listRuns(env, cfg);
        const active = runs.filter((run) => ACTIVE_STATES.has(run.status));
        if (!active.length) {
          return json(200, { ok: true, stopped: false, message: 'no active run', last: summarize(runs[0] || null) });
        }
        const target = active[0];
        let method = 'runner';
        let runner = null;
        if (cfg.runnerUrl) {
          try {
            const response = await fetch(`${cfg.runnerUrl}/stop`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-relay-key': String(env.RELAY_KEY || '') },
              body: JSON.stringify({ run_id: target.id }),
              signal: AbortSignal.timeout(8000),
            });
            const text = await response.text();
            runner = { status: response.status, body: text.slice(0, 300) };
            if (!response.ok) method = 'cancel';
          } catch (error) {
            method = 'cancel';
            runner = { error: String(error.message || error) };
          }
        } else {
          method = 'cancel';
          runner = { error: 'runner_url_not_configured' };
        }
        if (method === 'cancel') {
          await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/runs/${target.id}/cancel`, { method: 'POST' });
        }
        let latest = target;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await sleep(2000);
          const run = await getRun(env, cfg, target.id);
          if (run) latest = run;
          if (run && run.status === 'completed') break;
        }
        return json(200, {
          ok: true,
          stopped: true,
          method,
          run_id: target.id,
          run: summarize(latest),
          runner,
          note: latest.status === 'completed' ? undefined : 'still finishing; check /status',
        });
      }

      return json(404, { ok: false, error: 'not_found' });
    } catch (error) {
      return json(500, { ok: false, error: 'internal', detail: String(error.message || error) });
    }
  },
};
