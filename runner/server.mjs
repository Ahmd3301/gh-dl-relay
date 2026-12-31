// Control server for the GitHub Actions runner.
//
// It is reached two ways:
//   - through the Cloudflare Tunnel, by the Worker (stop, big-file test)
//   - by the local Bot API server, which delivers Telegram updates to
//     http://127.0.0.1:8080/tg/update
//
// The runner is the bot while it is alive: it answers every command and every
// button except /On and /Off, which belong to the Worker. It also does the
// downloads and uploads in the next phase.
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
const TG_PORT = Number(process.env.TG_PORT || 8081);
const GH_TOKEN = process.env.GH_RUNNER_TOKEN || '';
const GH_REPO = process.env.GH_REPO_FULL || 'Ahmd3301/gh-dl-relay';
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

// ---- bot settings from the Worker ------------------------------------------

let configCache = { at: 0, data: null };

async function botConfig(force = false) {
  if (!force && configCache.data && Date.now() - configCache.at < 300000) return configCache.data;
  try {
    const response = await fetch(`${FRONT_URL}/bot/config`, { headers: { 'x-relay-key': RELAY_KEY } });
    const data = await response.json();
    configCache = { at: Date.now(), data };
    return data;
  } catch {
    return configCache.data || {};
  }
}

async function tg(method, payload) {
  const config = await botConfig();
  if (!config.token) return { ok: false, description: 'no bot token' };
  try {
    const response = await fetch(`http://127.0.0.1:${TG_PORT}/bot${config.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return await response.json();
  } catch (error) {
    return { ok: false, description: String(error.message || error) };
  }
}

// ---- the bot the runner runs ----------------------------------------------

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

const WELCOME = 'S Downloader Bot.\n\u00a9 BIN LAB 2026 \u2022 TestTestTestTest';

const HELP = [
  'Commands',
  '/start - welcome and buttons',
  '/help - this list',
  '/On GitHub - start the GitHub relay',
  '/Off GitHub - stop it',
  '/testfile60 - send a 60 MB test file through the local Bot API server',
  '/testfile100 - send a 100 MB test file',
  '/testfile200 - send a 200 MB test file',
].join('\n');

const say = (chatId, text, extra = {}) => tg('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...extra });

async function githubUsage() {
  if (!GH_TOKEN) return 'GitHub usage is unavailable: the runner has no token.';
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  try {
    const response = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/runs?per_page=100`, {
      headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'gh-dl-relay-runner' },
    });
    if (!response.ok) return `GitHub usage: could not read runs (${response.status}).`;
    const runs = (await response.json()).workflow_runs || [];
    let seconds = 0;
    let counted = 0;
    for (const run of runs) {
      if (new Date(run.created_at) < monthStart) continue;
      counted += 1;
      if (run.status === 'completed') seconds += Math.max(0, (new Date(run.updated_at) - new Date(run.created_at)) / 1000);
    }
    return `GitHub usage this month\nRuns: ${counted}\nRunner minutes used: about ${Math.round(seconds / 60)} of 2000 on the free plan`;
  } catch (error) {
    return `GitHub usage: ${String(error.message || error)}`;
  }
}

async function runTestFile(chatId, sizeMb) {
  // The script needs the bot token in its environment: the control server is
  // the only place that has it, and it must never appear on a command line.
  const config = await botConfig();
  if (!config.token) return { ok: false, error: 'no bot token in the Worker config' };
  return new Promise((resolve) => {
    execFile(
      'bash',
      [join(WORKDIR, 'runner', 'tg-test.sh'), '', String(chatId)],
      { env: { ...process.env, TG_TOKEN: config.token, TG_TEST_MB: String(sizeMb) }, timeout: 900000 },
      (error, stdout, stderr) => {
        if (error) return resolve({ ok: false, error: String(stderr || error.message).slice(0, 400) });
        try {
          return resolve(JSON.parse(stdout.trim().split('\n').pop()));
        } catch {
          return resolve({ ok: false, error: stdout.slice(0, 400) });
        }
      },
    );
  });
}

async function handleCallback(query) {
  const chatId = query.message ? query.message.chat.id : null;
  if (chatId === null) return;
  const config = await botConfig();
  if (config.owner_chat_id && String(chatId) !== String(config.owner_chat_id)) return;
  await tg('answerCallbackQuery', { callback_query_id: query.id });
  const data = query.data || '';

  if (data === 'files') return say(chatId, 'My files is not built yet. Downloading and delivery come in the next phase.');
  if (data === 'account') return say(chatId, `Account\nPrivate bot, one owner.\nChat id: ${chatId}`);
  if (data === 'usage') return say(chatId, 'Usage', { reply_markup: USAGE_KEYBOARD });
  if (data === 'usage_cf') return say(chatId, 'Cloudflare usage is not connected yet. The Worker and the tunnel run on the free plan.');
  if (data === 'usage_gh') return say(chatId, await githubUsage());
  if (data === 'settings') {
    return say(chatId, `Settings are held in the Worker, not on a page.\nBot: ${config.bot_username ? '@' + config.bot_username : 'set'}\napi_id and api_hash: ${config.api_id ? 'saved' : 'not set'}\nChange them through the vault link I send you.`);
  }
  if (data === 'home') return say(chatId, WELCOME, { reply_markup: MAIN_KEYBOARD });
  return undefined;
}

async function handleMessage(message) {
  const chatId = message.chat.id;
  const text = (message.text || '').trim();
  if (!text) return;
  const config = await botConfig();
  if (config.owner_chat_id && String(chatId) !== String(config.owner_chat_id)) return;

  const lower = text.toLowerCase();
  // /On and /Off belong to the Worker; the runner must stay silent on them so
  // the person gets exactly one answer.
  if (/^\/on(\s|@|$)/i.test(text) || /^\/off(\s|@|$)/i.test(text)) return;

  if (lower.startsWith('/start')) return say(chatId, WELCOME, { reply_markup: MAIN_KEYBOARD });
  if (lower.startsWith('/help')) return say(chatId, HELP);
  const test = text.match(/^\/testfile(60|100|200)(@\w+)?$/i);
  if (test) {
    const sizeMb = Number(test[1]);
    await say(chatId, `Sending a ${sizeMb} MB test file through the local Bot API server…`);
    const result = await runTestFile(chatId, sizeMb);
    return say(chatId, result.ok
      ? `Test file sent: ${result.bytes} bytes, Telegram message ${result.message_id}, ${result.seconds}s.`
      : `Test file failed: ${result.error || 'unknown error'}.`);
  }
  return say(chatId, 'Send a link, or use /help for the commands.');
}

async function handleTelegramUpdate(update) {
  if (update.message) return handleMessage(update.message);
  if (update.callback_query) return handleCallback(update.callback_query);
  return undefined;
}

// ---- HTTP -----------------------------------------------------------------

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

    // What the local Bot API server setup found.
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

    // What Telegram has queued for the local session: it should stay at zero,
    // because the local session delivers through its webhook, not a queue.
    if (url.pathname === '/tg/pending') {
      if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      (async () => {
        try {
          const config = await botConfig();
          const response = await fetch(`http://127.0.0.1:${TG_PORT}/bot${config.token}/getWebhookInfo`);
          const data = await response.json();
          const result = data.result || {};
          send(res, 200, { ok: true, pending: result.pending_update_count, webhook_url: result.url || '' });
        } catch (error) {
          send(res, 500, { ok: false, error: String(error.message || error) });
        }
      })();
      return undefined;
    }

    return send(res, 404, { ok: false, error: 'not_found' });
  }

  // Telegram updates, delivered by the local Bot API server on 127.0.0.1.
  if (req.method === 'POST' && url.pathname === '/tg/update') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1048576) req.destroy();
    });
    req.on('end', async () => {
      const config = await botConfig();
      const expected = config.webhook_secret || '';
      const provided = req.headers['x-telegram-bot-api-secret-token'] || '';
      if (!expected || !keyMatches(expected, provided)) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      send(res, 200, { ok: true });
      try {
        const update = JSON.parse(body || '{}');
        await handleTelegramUpdate(update);
      } catch (error) {
        console.error(`update failed: ${error.message}`);
      }
    });
    return undefined;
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
      const result = await runTestFile(chatId);
      return send(res, 200, result);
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
      if (state.stopRequested) return send(res, 200, { ok: true, already: true, run_id: RUN_ID });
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
