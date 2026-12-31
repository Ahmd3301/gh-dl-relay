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

// ---- KV helpers -----------------------------------------------------------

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

function randomHex(bytes = 24) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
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
  const data = await response.json();
  return data.workflow_runs || [];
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
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await sleep(2000);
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

// ---- Exactly-once updates -------------------------------------------------
//
// The bot can be delivered the same update twice: once by Telegram's own
// server, once by the local Bot API server inside the runner. KV is
// eventually consistent, so a read there can miss a write from the other
// delivery and the message gets answered twice. A Durable Object is the one
// place that serialises the claim, so an update is handled exactly once.

export class Dedupe {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') || '';
    const ttl = Number(url.searchParams.get('ttl') || 900) * 1000;
    if (!key) return json(400, { error: 'key_required' });
    const now = Date.now();
    const seen = await this.storage.get(key);
    if (seen && now - Number(seen) < ttl) return json(200, { duplicate: true });
    await this.storage.put(key, now);
    if (!(await this.storage.getAlarm())) await this.storage.setAlarm(now + ttl);
    return json(200, { duplicate: false });
  }

  async alarm() {
    const now = Date.now();
    for (const [key, value] of await this.storage.list()) {
      if (now - Number(value) > 900000) await this.storage.delete(key);
    }
    if ((await this.storage.list({ limit: 1 })).size > 0) await this.storage.setAlarm(now + 900000);
  }
}

async function claimUpdate(env, updateId) {
  if (!env.DEDUPE) return true;
  try {
    const stub = env.DEDUPE.get(env.DEDUPE.idFromName('updates'));
    const response = await stub.fetch(`https://dedupe.invalid/?key=${encodeURIComponent(String(updateId))}`);
    const data = await response.json();
    return !data.duplicate;
  } catch (error) {
    // A duplicate reply is better than a command that never answers.
    console.log(`dedupe claim failed: ${String(error.message || error)}`);
    return true;
  }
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

const MAIN_KEYBOARD = {
  inline_keyboard: [
    [{ text: 'My files', callback_data: 'files' }, { text: 'Account', callback_data: 'account' }],
    [{ text: 'Usage', callback_data: 'usage' }, { text: 'Settings', callback_data: 'settings' }],
  ],
};

const USAGE_KEYBOARD = {
  inline_keyboard: [
    [{ text: 'Cloudflare', callback_data: 'usage_cf' }, { text: 'GitHub', callback_data: 'usage_gh' }],
    [{ text: 'Back', callback_data: 'home' }],
  ],
};

const WELCOME = 'S Downloader Bot.\nSend the link or URL\nMPD###Key:KID';

const HELP = [
  'Commands',
  '/start - welcome and buttons',
  '/help - this list',
  '/On GitHub - start the GitHub relay',
  '/Off GitHub - stop it',
  '/testfile - send a 60 MB test file through the local Bot API server',
].join('\n');

async function send(env, chatId, text, extra = {}) {
  return tgCall(env, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}

async function claimOwner(env, chatId) {
  const owner = await kvGet(env, 'owner_chat_id');
  if (owner) return String(owner);
  await kvPut(env, 'owner_chat_id', String(chatId));
  return String(chatId);
}

async function waitForReady(env, cfg, chatId, runId) {
  for (let attempt = 0; attempt < 14; attempt += 1) {
    const health = await runnerHealth(cfg);
    if (health && health.ok) {
      await send(env, chatId, `GitHub workerd relay ready.\nRun ${runId}`);
      return;
    }
    await sleep(2000);
  }
  await send(env, chatId, `GitHub workerd relay is still starting (run ${runId}). It did not answer within 30 seconds; open the run to see why.`);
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
  ctx.waitUntil(waitForReady(env, cfg, chatId, runId));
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

async function handleTestFile(env, ctx, chatId) {
  const cfg = config(env);
  if (!cfg.runnerUrl) {
    await send(env, chatId, 'The runner address is not configured.');
    return;
  }
  await send(env, chatId, 'Sending a 60 MB test file through the local Bot API server…');
  ctx.waitUntil((async () => {
    try {
      const response = await fetch(`${cfg.runnerUrl}/tg/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-relay-key': String(env.RELAY_KEY || '') },
        body: JSON.stringify({ chat_id: String(chatId) }),
        signal: AbortSignal.timeout(120000),
      });
      const body = await response.json().catch(() => ({}));
      if (body.ok) {
        await send(env, chatId, `Test file sent: ${body.bytes} bytes, Telegram message ${body.message_id}, ${body.seconds}s.`);
      } else {
        await send(env, chatId, `Test file failed: ${body.error || response.status}.`);
      }
    } catch (error) {
      await send(env, chatId, `Test file failed: ${String(error.message || error)}.`);
    }
  })());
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
  const minutes = Math.round(seconds / 60);
  return `GitHub usage this month\nRuns: ${counted}\nRunner minutes used: about ${minutes} of 2000 on the free plan`;
}

async function handleCallback(env, ctx, query) {
  const data = query.data || '';
  const chatId = query.message ? query.message.chat.id : null;
  if (chatId === null) return;
  const owner = await claimOwner(env, chatId);
  if (String(chatId) !== String(owner)) return;
  await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
  const cfg = config(env);

  if (data === 'files') {
    await send(env, chatId, 'My files is not built yet. Downloading and delivery come in the next phase.');
    return;
  }
  if (data === 'account') {
    await send(env, chatId, `Account\nPrivate bot, one owner.\nChat id: ${chatId}`);
    return;
  }
  if (data === 'usage') {
    await send(env, chatId, 'Usage', { reply_markup: USAGE_KEYBOARD });
    return;
  }
  if (data === 'usage_cf') {
    await send(env, chatId, 'Cloudflare usage is not connected yet. The Worker and the tunnel run on the free plan.');
    return;
  }
  if (data === 'usage_gh') {
    await send(env, chatId, await githubUsage(env, cfg));
    return;
  }
  if (data === 'settings') {
    const botUsername = await kvGet(env, 'bot_username');
    await send(env, chatId, `Settings are held in the Worker, not on a page.\nBot: ${botUsername ? '@' + botUsername : 'not set'}\napi_id and api_hash: ${(await kvGet(env, 'api_id')) ? 'saved' : 'not set'}\nChange them through the vault link I send you.`);
    return;
  }
  if (data === 'home') {
    await send(env, chatId, WELCOME, { reply_markup: MAIN_KEYBOARD });
  }
}

async function handleMessage(env, ctx, message) {
  const chatId = message.chat.id;
  const text = (message.text || '').trim();
  if (!text) return;
  const owner = await claimOwner(env, chatId);
  if (String(chatId) !== String(owner)) return;

  const lower = text.toLowerCase();
  if (lower.startsWith('/start')) {
    await send(env, chatId, WELCOME, { reply_markup: MAIN_KEYBOARD });
    return;
  }
  if (lower.startsWith('/help')) {
    await send(env, chatId, HELP);
    return;
  }
  if (/^\/on(\s|@|$)/i.test(text)) {
    await handleOnGithub(env, ctx, chatId);
    return;
  }
  if (/^\/off(\s|@|$)/i.test(text)) {
    await handleOffGithub(env, ctx, chatId);
    return;
  }
  if (lower.startsWith('/testfile')) {
    await handleTestFile(env, ctx, chatId);
    return;
  }
  await send(env, chatId, 'Send a link, or use /help for the commands.');
}

async function handleUpdate(env, ctx, update) {
  // Telegram retries a webhook it thinks failed, and the local Bot API server
  // in the runner may deliver the same update as Telegram's own server. Both
  // collapse into one handling here.
  if (!(await claimUpdate(env, update.update_id))) return undefined;

  if (update.message) return handleMessage(env, ctx, update.message);
  if (update.callback_query) return handleCallback(env, ctx, update.callback_query);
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

    if (route === '/health' && request.method === 'GET') {
      const health = await runnerHealth(cfg);
      if (!health.ok) return json(502, health);
      return json(200, health);
    }

    if (route === '/tg/webhook' && request.method === 'POST') {
      const expected = await kvGet(env, 'webhook_secret');
      const provided = request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!expected || !keyMatches(expected, provided)) return json(401, { ok: false, error: 'unauthorized' });
      const update = await request.json().catch(() => null);
      if (!update) return json(400, { ok: false, error: 'bad_json' });
      try {
        await handleUpdate(env, ctx, update);
      } catch (error) {
        console.log(`update ${update.update_id} failed: ${String(error.message || error)}`);
      }
      return json(200, { ok: true });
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
        const result = await startRun(env, cfg);
        return json(200, { ok: true, ...result });
      }

      if (route === '/stop') {
        if (request.method !== 'POST') return json(405, { ok: false, error: 'use_post' });
        const result = await stopRun(env, cfg);
        return json(200, { ok: true, ...result });
      }

      return json(404, { ok: false, error: 'not_found' });
    } catch (error) {
      return json(500, { ok: false, error: 'internal', detail: String(error.message || error) });
    }
  },
};
