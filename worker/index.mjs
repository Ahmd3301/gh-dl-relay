// Front door for the downloader relay.
//
//   GET  /            service banner (public)
//   GET  /health      proxies the runner's health through the tunnel (public)
//   GET  /status      current or last run (control key)
//   POST /start       starts the workflow if no run is active (control key)
//   POST /stop        asks the live runner to shut down cleanly (control key)
//   GET  /bot/config  bot token + api_id/api_hash for the runner (relay key)
//   POST /tg/webhook  Telegram updates (secret token header)
//
// Telegram delivers updates here and nowhere else: the local Bot API server in
// the runner never registers a webhook and never polls, it only sends files.
// That keeps one update path, so one message produces one answer.
//
// No secret is in this file. The GitHub token, control key, relay key and the
// Telegram bot settings live in Worker secrets and in the BOT KV namespace.

const GITHUB_API = 'https://api.github.com';
const TG_API = 'https://api.telegram.org';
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

// ---- KV -------------------------------------------------------------------

async function kvGet(env, key, fallback = null) {
  if (!env.BOT) return fallback;
  try {
    const value = await env.BOT.get(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

async function kvPut(env, key, value) {
  if (!env.BOT) throw new Error('BOT KV namespace is not bound');
  await env.BOT.put(key, String(value));
}

// ---- GitHub ---------------------------------------------------------------

async function gh(env, path, init = {}) {
  return fetch(`${GITHUB_API}${path}`, {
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
}

async function listRuns(env, cfg) {
  const response = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/runs?per_page=30`);
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`github runs list failed: ${response.status} ${detail.slice(0, 200)}`);
  }
  return (await response.json()).workflow_runs || [];
}

async function getRun(env, cfg, runId) {
  const response = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/runs/${runId}`);
  if (!response.ok) return null;
  return response.json();
}

async function runnerHealth(cfg) {
  if (!cfg.runnerUrl) return { ok: false, error: 'runner_url_not_configured' };
  try {
    const response = await fetch(`${cfg.runnerUrl}/health`, {
      headers: { 'cache-control': 'no-store' },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status >= 500) return { ok: false, error: 'runner_unreachable', upstream_status: response.status };
    const body = await response.json().catch(() => null);
    return body || { ok: false, error: 'bad_health_body' };
  } catch (error) {
    return { ok: false, error: 'runner_unreachable', detail: String(error.message || error) };
  }
}

async function startRun(env, cfg) {
  const before = await listRuns(env, cfg);
  const active = before.filter((run) => ACTIVE_STATES.has(run.status));
  if (active.length) return { started: false, already_running: true, run: summarize(active[0]) };
  const knownIds = new Set(before.map((run) => run.id));
  const dispatch = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: cfg.ref }),
  });
  if (!dispatch.ok && dispatch.status !== 204) {
    const detail = await dispatch.text();
    return { started: false, error: 'dispatch_failed', status: dispatch.status, detail: detail.slice(0, 300) };
  }
  let started = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await sleep(1500);
    const now = await listRuns(env, cfg);
    started = now.find((run) => !knownIds.has(run.id)) || null;
    if (started) break;
  }
  return { started: true, already_running: false, run: summarize(started) };
}

async function stopRun(env, cfg) {
  const runs = await listRuns(env, cfg);
  const active = runs.filter((run) => ACTIVE_STATES.has(run.status));
  if (!active.length) return { stopped: false, message: 'no active run', last: summarize(runs[0] || null) };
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
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await sleep(1500);
    const run = await getRun(env, cfg, target.id);
    if (run) latest = run;
    if (run && run.status === 'completed') break;
  }
  return {
    stopped: true,
    method,
    run_id: target.id,
    run: summarize(latest),
    runner,
    note: latest.status === 'completed' ? undefined : 'still finishing; check /status',
  };
}

// ---- Telegram -------------------------------------------------------------

async function tgCall(env, method, payload) {
  const token = await kvGet(env, 'token');
  if (!token) return { ok: false, description: 'no bot token saved' };
  try {
    const response = await fetch(`${TG_API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(15000),
    });
    return await response.json();
  } catch (error) {
    return { ok: false, description: String(error.message || error) };
  }
}

async function send(env, chatId, text, extra = {}) {
  return tgCall(env, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}

async function claimOwner(env, chatId) {
  const owner = await kvGet(env, 'owner_chat_id');
  if (owner) return String(owner);
  await kvPut(env, 'owner_chat_id', String(chatId));
  return String(chatId);
}

async function githubUsage(env, cfg) {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const response = await gh(env, `/repos/${cfg.owner}/${cfg.repo}/actions/runs?per_page=100`);
  if (!response.ok) return `GitHub usage: could not read runs (${response.status}).`;
  const runs = (await response.json()).workflow_runs || [];
  let seconds = 0;
  let counted = 0;
  for (const run of runs) {
    if (new Date(run.created_at) < monthStart) continue;
    counted += 1;
    if (run.status === 'completed') {
      seconds += Math.max(0, (new Date(run.updated_at) - new Date(run.created_at)) / 1000);
    }
  }
  return `GitHub usage this month\nRuns: ${counted}\nRunner minutes used: about ${Math.round(seconds / 60)} of 2000 on the free plan`;
}

async function handleOnGithub(env, ctx, chatId) {
  const cfg = config(env);
  const result = await startRun(env, cfg);
  if (result.already_running) {
    await send(env, chatId, `A GitHub Action is already running (run ${result.run ? result.run.id : 'unknown'}).`);
    return;
  }
  if (!result.started) {
    await send(env, chatId, `Could not start the GitHub Action: ${result.error || 'unknown error'}.`);
    return;
  }
  const runId = result.run ? result.run.id : 'unknown';
  await send(env, chatId, `Starting GitHub workerd relay (run ${runId})…`);
  ctx.waitUntil((async () => {
    for (let attempt = 0; attempt < 14; attempt += 1) {
      const health = await runnerHealth(cfg);
      if (health && health.ok) {
        await send(env, chatId, `GitHub workerd relay ready.\nRun ${runId}`);
        return;
      }
      await sleep(2000);
    }
    await send(env, chatId, `GitHub workerd relay is still starting (run ${runId}). It did not answer within 30 seconds; open the run to see why.`);
  })());
}

async function handleOffGithub(env, ctx, chatId) {
  const cfg = config(env);
  await send(env, chatId, 'Stop requested. Waiting for workerd, the tunnel, and cleanup to finish safely.');
  ctx.waitUntil((async () => {
    const result = await stopRun(env, cfg);
    if (!result.stopped) {
      await send(env, chatId, `No GitHub Action is running. Last run: ${result.last ? result.last.id : 'none'}.`);
      return;
    }
    const conclusion = result.run ? result.run.conclusion : null;
    let text = `GitHub workerd relay stopped (run ${result.run_id}).`;
    if (conclusion && conclusion !== 'success') {
      text += `\nThe Action ended ${conclusion}. No reason reported by the Action; open the run for the log.`;
    } else if (!conclusion) {
      text += '\nNo reason reported by the Action; try Test Workerd for the GitHub status.';
    }
    await send(env, chatId, text);
  })());
}

// The Worker answers /On and /Off and nothing else. Every other message is
// the runner's business: the local Bot API server delivers the same update to
// the runner, which answers it. Dropping it here is what keeps one reply per
// message.
async function handleCallback() {
  return undefined;
}

async function handleMessage(env, ctx, message) {
  const chatId = message.chat.id;
  const text = (message.text || '').trim();
  if (!text) return;
  const owner = await claimOwner(env, chatId);
  if (String(chatId) !== String(owner)) return;

  if (/^\/on(\s|@|$)/i.test(text)) {
    await handleOnGithub(env, ctx, chatId);
    return;
  }
  if (/^\/off(\s|@|$)/i.test(text)) {
    await handleOffGithub(env, ctx, chatId);
    return;
  }
  // Not ours: the runner answers it. Nothing is forwarded.
  return undefined;
}

// ---- HTTP -----------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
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

    if (route === '/tg/webhook' && request.method === 'POST') {
      const expected = await kvGet(env, 'webhook_secret');
      const provided = request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!expected || !keyMatches(expected, provided)) return json(401, { ok: false, error: 'unauthorized' });
      const update = await request.json().catch(() => null);
      if (!update) return json(400, { ok: false, error: 'bad_json' });
      // Answer Telegram at once and do the slow work (starting a run, waiting
      // for the tunnel) after the acknowledgement, so Telegram never retries
      // and never sends the same update a second time.
      const work = update.message
        ? handleMessage(env, ctx, update.message)
        : update.callback_query
          ? handleCallback(env, ctx, update.callback_query)
          : Promise.resolve();
      ctx.waitUntil(work.catch((error) => console.log(`update ${update.update_id} failed: ${String(error.message || error)}`)));
      return json(200, { ok: true });
    }

    if (route === '/health' && request.method === 'GET') {
      const health = await runnerHealth(cfg);
      if (!health.ok) return json(502, health);
      return json(200, health);
    }

    // The runner reads the bot settings it needs from here, over the tunnel.
    if (route === '/bot/config' && request.method === 'GET') {
      if (!keyMatches(String(env.RELAY_KEY || ''), request.headers.get('x-relay-key') || '')) {
        return json(401, { ok: false, error: 'unauthorized' });
      }
      return json(200, {
        ok: true,
        token: await kvGet(env, 'token', ''),
        api_id: await kvGet(env, 'api_id', ''),
        api_hash: await kvGet(env, 'api_hash', ''),
        owner_chat_id: await kvGet(env, 'owner_chat_id', ''),
        webhook_secret: await kvGet(env, 'webhook_secret', ''),
        front_url: String(env.FRONT_URL || ''),
      });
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
        return json(200, { ok: true, ...(await startRun(env, cfg)) });
      }
      if (route === '/stop') {
        if (request.method !== 'POST') return json(405, { ok: false, error: 'use_post' });
        return json(200, { ok: true, ...(await stopRun(env, cfg)) });
      }
      return json(404, { ok: false, error: 'not_found' });
    } catch (error) {
      return json(500, { ok: false, error: 'internal', detail: String(error.message || error) });
    }
  },
};
