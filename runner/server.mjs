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
import { execFile, spawn } from 'node:child_process';
import { startSession, hasSession, session, screenFor, probe, runDownload, progressText as flowProgress, progressBlocks, BACK, parseLine, setThreadCount, getThreadCount, keyFault, markDone, advance, allSessions } from './flow.mjs';
import { statSync, createReadStream, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { wvttTrackFromMpd, readWvttTrack, cuesToVtt } from './wvtt.mjs';
import { ensureMp4decrypt } from './mp4decrypt.mjs';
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
const CF_API_TOKEN = process.env.CF_API_TOKEN || '';
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const CF_FREE_DAILY_REQUESTS = 100000;
const GH_REPO = process.env.GH_REPO_FULL || 'Ahmd3301/gh-dl-relay';
const WORKDIR = join(dirname(fileURLToPath(import.meta.url)), '..');
// Decode the vendored mp4decrypt at startup so it is on PATH before any
// download; a failure here is logged, not fatal.
try { ensureMp4decrypt(); } catch (error) { console.error(`mp4decrypt setup failed: ${error.message}`); }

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

// The failure detail outlives the flow session: pressing Details happens
// after the session is cleared, and the button must never be silent.
const SYS_SCRIPT = `python3 -c '
import glob, json, os, subprocess

def kb(name):
    for line in open("/proc/meminfo"):
        if line.startswith(name):
            return int(line.split()[1])
    return 0

st = os.statvfs("/")
total = st.f_blocks * st.f_frsize / 1e9
free = st.f_bavail * st.f_frsize / 1e9
load = open("/proc/loadavg").read().split()[:3]
uptime = float(open("/proc/uptime").read().split()[0])

def procs(pattern):
    pids = subprocess.run(["pgrep", "-f", pattern], capture_output=True, text=True).stdout.split()
    rows = []
    for pid in pids[:6]:
        try:
            stat = open("/proc/" + pid + "/stat").read().split()
            ticks = (int(stat[13]) + int(stat[14])) / os.sysconf("SC_CLK_TCK")
            info = {}
            for line in open("/proc/" + pid + "/status"):
                if line.startswith(("VmRSS", "Threads")):
                    info[line.split(":")[0]] = line.split()[1]
            cmd = open("/proc/" + pid + "/cmdline").read().replace(chr(0), " ").strip()[:110]
            rows.append({"pid": int(pid), "cpu_s": round(ticks, 1), "cpu_pct_avg": round(ticks / max(uptime, 1) * 100, 1), "rss_mb": round(int(info.get("VmRSS", 0)) / 1024, 1), "threads": int(info.get("Threads", 0)), "cmd": cmd})
        except Exception:
            pass
    return rows


dl = 0
for root_dir in glob.glob("/tmp/dl-*"):
    for base, _dirs, files in os.walk(root_dir):
        for name in files:
            try:
                dl += os.path.getsize(os.path.join(base, name))
            except Exception:
                pass
print(json.dumps({
    "cores": os.cpu_count(),
    "mem_total_mb": round(kb("MemTotal") / 1024),
    "mem_available_mb": round(kb("MemAvailable") / 1024),
    "load_1_5_15": load,
    "disk_total_gb": round(total, 1),
    "disk_free_gb": round(free, 1),
    "uptime_s": round(uptime),
    "server": procs("runner/server.mjs"),
    "downloader": procs("N_m3u8DL-RE"),
    "tunnel": procs("cloudflared tunnel"),
    "botapi": procs("telegram-bot-api"),
    "downloads_mb": round(dl / 1e6),
    "botapi_stats": subprocess.run(["docker", "stats", "--no-stream", "--format", "{{json .}}", "tgbotapi"], capture_output=True, text=True).stdout.strip()[:400],
    "tgdata_mb": round(sum(os.path.getsize(os.path.join(b, f)) for b, _d, fs in os.walk("/tmp/tgdata") for f in fs) / 1e6),
    "botapi_config": subprocess.run(["docker", "inspect", "--format", "{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Mounts}}", "tgbotapi"], capture_output=True, text=True).stdout.strip()[:900],
}))'`;

const lastDetails = new Map();
// The last upload this run sent, for the state endpoint below: it carries what
// Telegram recorded for the video, which is how the length is checked.
let lastUpload = null;
// The exact text of the progress message as it was last painted, so the state
// endpoint can show what the chat is showing.
let lastProgress = null;
let lastThumbAt = null;
let lastScreen = null;
let lastSubtitle = null;
// auto: path first, streaming as the fallback. path/stream: forced, for tests.
let uploadMode = 'stream';

async function editScreen(chatId, query, text, keyboard) {
  const messageId = query.message ? query.message.message_id : null;
  if (!messageId) return say(chatId, text, keyboard ? { reply_markup: keyboard } : {});
  return tg('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}

// The typed-answer steps each get their own message; the button screens edit
// the message they came from.
async function showStep(s, asNewMessage) {
  if (!asNewMessage) return paintScreen(s);
  const screen = screenFor(s);
  const sent = await tg('sendMessage', {
    chat_id: s.chatId,
    text: screen.text,
    disable_web_page_preview: true,
    reply_markup: screen.keyboard,
  });
  if (sent && sent.result) s.messageId = sent.result.message_id;
  return sent;
}

async function paintScreen(s) {
  const screen = screenFor(s);
  const payload = {
    chat_id: s.chatId,
    text: screen.text,
    disable_web_page_preview: true,
    reply_markup: screen.keyboard,
  };
  if (s.messageId) {
    const edited = await tg('editMessageText', { ...payload, message_id: s.messageId });
    if (edited && edited.ok) return edited;
    // The edit failed (the message was deleted, or Telegram refused it). Send
    // the screen instead of staying silent, and follow the new message.
    console.error(`screen edit failed: ${(edited && edited.description) || 'unknown'}`);
  }
  const sent = await tg('sendMessage', payload);
  if (sent && sent.result) s.messageId = sent.result.message_id;
  return sent;
}

async function handleFlowCallback(chatId, query, data) {
  const s = session(chatId);
  if (!s.step) return false;
  s.messageId = query.message ? query.message.message_id : s.messageId;
  s.chatId = chatId;

  if (data === 'del') {
    sessions_delete(chatId);
    await editScreen(chatId, query, 'Deleted.');
    return true;
  }
  if (data === 'nav:refresh') {
    if (['quality', 'audio', 'subs'].includes(s.step)) {
      try {
        await probe(s);
      } catch (error) {
        await editScreen(chatId, query, `Could not read the link: ${String(error.message || error)}`);
        return true;
      }
    }
    await paintScreen(s);
    return true;
  }
  if (data === 'nav:back') {
    const order = ['ua', 'referer', 'key', 'quality', 'audio', 'subs', 'confirm'];
    const index = order.indexOf(s.step);
    if (index > 0) s.step = order[index - 1];
    await paintScreen(s);
    return true;
  }
  if (data.startsWith('skip:')) {
    const which = data.split(':')[1];
    if (which === 'ua') {
      s.userAgent = '';
      markDone(s, 'ua');
      if (advance(s, 'ua') === 'quality') { await loadStreams(s, query, true); return true; }
      await showStep(s, true);
      return true;
    }
    if (which === 'referer') {
      s.referer = '';
      markDone(s, 'referer');
      if (advance(s, 'referer') === 'quality') { await loadStreams(s, query, true); return true; }
      await showStep(s, true);
      return true;
    }
    if (which === 'key') { s.key = ''; markDone(s, 'key'); s.step = 'quality'; await loadStreams(s, query); return true; }
    if (which === 'subs') { s.selectedSubs = null; s.step = 'confirm'; }
    await paintScreen(s);
    return true;
  }
  if (data.startsWith('q:')) {
    s.selectedQuality = Number(data.split(':')[1]);
    await paintScreen(s);
    return true;
  }
  if (data.startsWith('a:')) {
    s.selectedAudio = Number(data.split(':')[1]);
    await paintScreen(s);
    return true;
  }
  if (data.startsWith('s:')) {
    s.selectedSubs = Number(data.split(':')[1]);
    await paintScreen(s);
    return true;
  }
  if (data.startsWith('cont:')) {
    const which = data.split(':')[1];
    if (which === 'quality') {
      if (s.selectedQuality === null) {
        await tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Pick a quality first', show_alert: false });
        return true;
      }
      s.step = 'audio';
      await paintScreen(s);
      return true;
    }
    if (which === 'audio') { s.step = 'subs'; await paintScreen(s); return true; }
    if (which === 'subs') { s.step = 'confirm'; await paintScreen(s); return true; }
  }
  if (data === 'dl') {
    s.step = 'downloading';
    await editScreen(chatId, query, progressBlocks({ video: { pct: 0 } }));
    await runTheDownload(s);
    return true;
  }
  return true;
}

function sessions_delete(chatId) {
  const s = session(chatId);
  for (const key of Object.keys(s)) delete s[key];
}

// The key is the one answer with a shape worth checking before it is used, so
// the person is told plainly whether it was accepted or what is wrong with it.
async function takeKey(s, text) {
  const value = text.trim();
  const fault = keyFault(value);
  if (fault) {
    const sent = await tg('sendMessage', {
      chat_id: s.chatId,
      text: `That key is not in the right form. ${fault}\nA valid key is 32 hex characters, a colon, then 32 hex characters.\nSend it again, or press Skip.`,
      reply_markup: { inline_keyboard: [[{ text: 'Skip', callback_data: 'skip:key' }], [{ text: BACK, callback_data: 'nav:back' }]] },
    });
    if (sent && sent.result) s.messageId = sent.result.message_id;
    return;
  }
  s.key = value;
  markDone(s, 'key');
  s.step = 'quality';
  await loadStreams(s, null, true);
}

async function loadStreams(s, query, asNewMessage = false) {
  try {
    await probe(s);
  } catch (error) {
    const sent = await tg('sendMessage', {
      chat_id: s.chatId,
      text: `Could not read the link: ${String(error.message || error)}`,
    });
    if (sent && sent.result) s.messageId = sent.result.message_id;
    return;
  }
  s.step = 'quality';
  await showStep(s, asNewMessage);
}

// A failure is reported in plain words. The downloader's own output ends in a
// .NET stack trace, which is not an error message; the detail is kept for the
// Details button instead.
function plainReason(tail) {
  const text = String(tail || '');
  if (/\b403\b|Forbidden/i.test(text)) return 'The site refused the request (403). The Referer or the User-Agent is probably not what it wants.';
  if (/\b404\b|Not Found/i.test(text)) return 'The link answered 404: the address is wrong or the video is gone.';
  if (/\b401\b|Unauthorized/i.test(text)) return 'The link answered 401: it needs a valid key or header.';
  if (/mp4decrypt/i.test(text)) return 'It needs mp4decrypt to decrypt this stream, and the runner does not have it.';
  if (/decrypt|AES|CENC|Widevine/i.test(text)) return 'It downloaded but could not decrypt: the key does not match this stream.';
  if (/timeout|timed out/i.test(text)) return 'The download timed out before it finished.';
  if (/resolve|No such host|Name or service/i.test(text)) return 'The address could not be resolved.';
  if (/SSL|TLS|certificate/i.test(text)) return 'The connection failed its TLS check.';
  if (/no streams|Parsing streams|streams? not found/i.test(text)) return 'The link was read but it lists no streams to download.';
  return 'The downloader stopped before it produced a file.';
}

function detailLines(tail) {
  const lines = String(tail || '').split('\n').map((line) => line.trim()).filter(Boolean);
  return lines
    .filter((line) => !/^at\s/.test(line) && !/MoveNext/.test(line) && !/^---\s*End of/.test(line) && !/^tput:/.test(line))
    .slice(-6)
    .join('\n')
    .slice(0, 800) || 'no detail';
}

// A DASH subtitle track packaged as wvtt inside MP4 is read box by box here and
// muxed with the video and audio copied straight through.
const LANGUAGE_3 = { en: 'eng', ar: 'ara', ru: 'rus', fr: 'fra', de: 'deu', es: 'spa', tr: 'tur', it: 'ita', pt: 'por', hi: 'hin', fa: 'fas', ur: 'urd' };

function runFfmpeg(args) {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, error: 'ffmpeg timed out' });
    }, 300000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String(error.message || error) });
    });
  });
}

function probeSubtitleStream(filePath) {
  return new Promise((resolve) => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 's', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', filePath]);
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(''); }, 20000);
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.on('close', () => { clearTimeout(timer); resolve(out.trim()); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

async function muxDashSubtitle(s, filePath, onStage) {
  // Every step is recorded as it happens and every failure is caught: a stuck
  // or broken subtitle must never hold the video hostage.
  lastSubtitle = { phase: 'start', at: new Date().toISOString() };
  try {
    return await muxDashSubtitleInner(s, filePath, onStage);
  } catch (error) {
    lastSubtitle = { ...(lastSubtitle || {}), phase: 'failed', error: String((error && error.message) || error).slice(0, 300) };
    return { path: filePath, muxSeconds: 0, cues: 0, skipped: `the subtitle step failed: ${String((error && error.message) || error).slice(0, 200)}` };
  }
}

async function muxDashSubtitleInner(s, filePath, onStage) {
  const sub = s.selectedSubs === null || s.selectedSubs === undefined ? null : s.subs[s.selectedSubs];
  if (!sub || sub.format !== 'dash' || !sub.id) return { path: filePath, muxSeconds: 0, cues: 0, skipped: 'no DASH subtitle chosen' };
  const startedAt = Date.now();
  let mpdText = '';
  try {
    const headers = { 'user-agent': s.userAgent || 'Mozilla/5.0' };
    if (s.referer) headers.referer = s.referer;
    const response = await fetch(s.url, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`manifest answered ${response.status}`);
    mpdText = await response.text();
  } catch (error) {
    return { path: filePath, muxSeconds: 0, cues: 0, skipped: `the manifest could not be read again: ${String(error.message || error)}` };
  }
  lastSubtitle = { ...(lastSubtitle || {}), phase: 'manifest read' };
  const track = wvttTrackFromMpd(mpdText, s.url, sub.id);
  if (!track || !track.entries.length) {
    return { path: filePath, muxSeconds: 0, cues: 0, skipped: 'the subtitle representation has no segment timeline' };
  }
  lastSubtitle = { ...(lastSubtitle || {}), phase: 'reading fragments', segments: track.entries.length, template: track.mediaTemplate };
  // The extraction has a hard budget: a slow host must not hold the delivery.
  const subHeaders = { 'user-agent': s.userAgent || 'Mozilla/5.0' };
  if (s.referer) subHeaders.referer = s.referer;
  const cues = await readWvttTrack(track, { onProgress: onStage, deadline: startedAt + 120000, headers: subHeaders });
  lastSubtitle = { ...(lastSubtitle || {}), phase: 'fragments read', cues: cues.length };
  if (!cues.length) return { path: filePath, muxSeconds: 0, cues: 0, skipped: 'the subtitle fragments held no text' };

  const vttPath = `${filePath}.vtt`;
  const muxedPath = `${filePath}.sub.mp4`;
  writeFileSync(vttPath, cuesToVtt(cues), 'utf8');
  const language = LANGUAGE_3[(sub.lang || '').toLowerCase()] || sub.lang || 'und';
  lastSubtitle = { ...(lastSubtitle || {}), phase: 'muxing' };
  const muxStarted = Date.now();
  // The subtitles are burned into the picture itself, not carried as a
  // player option: the video is re-encoded with the text rendered on it,
  // so it shows in every player including Telegram's. The Arabic font is
  // vendored in the repo and decoded here, because a bare runner has no
  // Arabic font and libass would draw boxes.
  const fontsDir = '/tmp/dl-fonts';
  try {
    mkdirSync(fontsDir, { recursive: true });
    const encoded = readFileSync(join(WORKDIR, 'tools', 'NotoSansArabic-Regular.ttf.b64'), 'utf8');
    writeFileSync(join(fontsDir, 'NotoSansArabic-Regular.ttf'), Buffer.from(encoded, 'base64'));
  } catch (error) {
    lastSubtitle = { ...(lastSubtitle || {}), fontError: String(error.message || error) };
  }
  const escapeFilterPath = (value) => value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const style = 'FontName=Noto Sans Arabic,FontSize=20,PrimaryColour=&HFFFFFF,OutlineColour=&H000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=24';
  const burnArgs = [
    '-y', '-i', filePath,
    '-vf', `subtitles=${escapeFilterPath(vttPath)}:fontsdir=${escapeFilterPath(fontsDir)}:force_style='${style}'`,
    '-map', '0:v', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-threads', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy',
    '-movflags', '+faststart',
    muxedPath,
  ];
  const result = await runFfmpeg(burnArgs);
  const muxSeconds = Math.round((Date.now() - muxStarted) / 1000);
  const verified = result.ok ? await probeSubtitleStream(muxedPath).catch(() => '') : '';
  if (!result.ok) return { path: filePath, muxSeconds, cues: cues.length, vttPath, skipped: `burning the subtitles in did not finish: ${String(result.stderr || result.error || result.code || '').split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)}` };
  lastSubtitle = { ...(lastSubtitle || {}), phase: 'burned in', stream: 'burned' };
  return { path: muxedPath, muxSeconds, cues: cues.length, vttPath, stream: 'burned into video', totalSeconds: Math.round((Date.now() - startedAt) / 1000) };
}

async function runTheDownload(s) {
  const workdir = `/tmp/dl-${Date.now()}`;
  // One message carries all three stages: the video download, the audio
  // download and the upload. Each block keeps its last figures while the next
  // stage runs, and a stage that never ran is simply absent.
  const state = { video: null, audio: null, subs: null, upload: null };
  let lastEdit = 0;
  let lastStage = null;
  const paint = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastEdit < 5000) return;
    lastEdit = now;
    const text = progressBlocks(state);
    lastProgress = text;
    await tg('editMessageText', { chat_id: s.chatId, message_id: s.messageId, text });
  };
  // Each stage keeps its own measured length: when its first figure arrived
  // and when it stopped being the current stage.
  const stageStart = {};
  const stageSeconds = {};
  const onStage = (status) => {
    if (!status || !status.stage) return;
    if (!stageStart[status.stage]) stageStart[status.stage] = Date.now();
    if (lastStage && lastStage !== status.stage) {
      if (state[lastStage]) state[lastStage].pct = 100;
      if (stageStart[lastStage]) stageSeconds[lastStage] = Math.round((Date.now() - stageStart[lastStage]) / 1000);
    }
    lastStage = status.stage;
    const previous = state[status.stage] || {};
    state[status.stage] = {
      pct: status.pct === null || status.pct === undefined ? previous.pct || 0 : status.pct,
      done: status.done === null || status.done === undefined ? previous.done : status.done,
      total: status.total === null || status.total === undefined ? previous.total : status.total,
      speed: status.speed === null || status.speed === undefined ? previous.speed : status.speed,
    };
    paint();
  };
  await paint(true);
  const result = await runDownload(s, workdir, onStage);
  // The last figures the tool drew can be a few seconds behind the end of the
  // download, so the stage that just finished is closed at 100% before the
  // upload block appears.
  if (lastStage && state[lastStage]) {
    state[lastStage].pct = 100;
    if (stageStart[lastStage] && stageSeconds[lastStage] === undefined) {
      stageSeconds[lastStage] = Math.round((Date.now() - stageStart[lastStage]) / 1000);
    }
    await paint(true);
  }
  lastScreen = result.screen || null;
  s.lastDetail = detailLines(result.tail);
  lastDetails.set(String(s.chatId), s.lastDetail);

  // A DASH subtitle is read and muxed here, after the download and before the
  // upload, so the file that goes out already carries the track.
  if (result.file) {
    const subtitle = await muxDashSubtitle(s, result.file.path, (done, total) => {
      if (done === 1 || done === total || done % 50 === 0) {
        state.subs = { pct: Math.round((done / total) * 100), done: null, total: null, speed: null };
        paint();
      }
    });
    lastSubtitle = subtitle;
    if (subtitle.path !== result.file.path) {
      result.file.path = subtitle.path;
      try {
        result.file.size = statSync(subtitle.path).size;
      } catch {
        // keep the size we had if the new file cannot be measured
      }
    }
    s.subtitleResult = subtitle;
    if (subtitle.skipped && s.selectedSubs !== null && s.selectedSubs !== undefined) {
      s.lastDetail = `${s.lastDetail}\nsubtitle: ${subtitle.skipped}`.slice(-1600);
      lastDetails.set(String(s.chatId), s.lastDetail);
    }
  }

  if (!result.file) {
    await tg('editMessageText', {
      chat_id: s.chatId, message_id: s.messageId,
      text: `Download failed.\n${plainReason(result.tail)}`,
      reply_markup: { inline_keyboard: [[{ text: 'Details', callback_data: 'err' }]] },
    });
    sessions_delete(s.chatId);
    return;
  }
  if (result.file.size > 2000 * 1024 * 1024) {
    await tg('editMessageText', {
      chat_id: s.chatId, message_id: s.messageId,
      text: `Downloaded ${formatBytes(result.file.size)}, which is over Telegram's 2000 MB limit for the local server. Pick a lower quality.`,
    });
    sessions_delete(s.chatId);
    return;
  }

  // The local server reads the file from disk itself, so there are no
  // byte-by-byte figures to show while it works; the block appears when the
  // send returns, with the real size and the measured average rate.
  lastEdit = 0;
  let uploaded = null;
  const media = await probeMedia(result.file.path);
  const thumb = await makeThumbnail(result.file.path, media && media.duration);
  lastUpload = { size: result.file.size, media, thumb: Boolean(thumb), at: new Date().toISOString() };
  try {
    const cfg = await botConfig();
    lastUpload.botUsername = cfg.bot_username || null;
  } catch {
    lastUpload.botUsername = null;
  }
  const sendStarted = Date.now();
  try {
    uploaded = await uploadVideo(s.chatId, result.file.path, null, thumb, media);
  } catch (error) {
    uploaded = { ok: false, description: String(error.message || error) };
  }
  const sendSeconds = Math.max(1, Math.round((Date.now() - sendStarted) / 1000));
  state.upload = { pct: 100, done: result.file.size, total: result.file.size, speed: Math.round(result.file.size / sendSeconds) };
  await paint(true);
  lastUpload.mode = (uploaded && uploaded.mode) || null;
  lastUpload.ok = Boolean(uploaded && uploaded.ok);
  lastUpload.description = (uploaded && uploaded.description) || null;
  lastUpload.messageId = uploaded && uploaded.result ? uploaded.result.message_id : null;
  lastUpload.sentVideo = uploaded && uploaded.result && uploaded.result.video
    ? { duration: uploaded.result.video.duration, width: uploaded.result.video.width, height: uploaded.result.video.height, fileSize: uploaded.result.video.file_size }
    : null;
  if (uploaded && uploaded.ok) {
    // The caption carries the whole run, so it is written after the send when
    // the finish time is known, and set with editMessageCaption.
    const finishedAt = Date.now();
    const messageId = uploaded.result ? uploaded.result.message_id : null;
    if (messageId) {
      const caption = buildCaption(s, result.file.size, state, stageSeconds, s.startedAt, finishedAt, sendSeconds);
      const edited = await tg('editMessageCaption', {
        chat_id: s.chatId,
        message_id: messageId,
        caption: caption.text,
        caption_entities: caption.entities,
      });
      lastUpload.caption = caption.text;
      lastUpload.captionOk = Boolean(edited && edited.ok);
      lastUpload.captionError = edited && edited.ok ? null : String((edited && edited.description) || 'unknown');
    }
    // The video replaces the progress message: no leftover "Uploading" line
    // behind it.
    await tg('deleteMessage', { chat_id: s.chatId, message_id: s.messageId });
  } else {
    await tg('editMessageText', {
      chat_id: s.chatId, message_id: s.messageId,
      text: `Upload failed after ${formatBytes(result.file.size)} (${result.file.size} bytes).\n---\n${(uploaded && uploaded.description) || 'unknown error'}`.slice(0, 400),
    });
  }
  sessions_delete(s.chatId);
}

async function handleCallback(query) {
  const chatId = query.message ? query.message.chat.id : null;
  if (chatId === null) return;
  const config = await botConfig();
  if (config.owner_chat_id && String(chatId) !== String(config.owner_chat_id)) return;
  const data = query.data || '';
  if (data === 'err') {
    const detail = lastDetails.get(String(chatId));
    await tg('answerCallbackQuery', { callback_query_id: query.id });
    await tg('sendMessage', {
      chat_id: chatId,
      text: detail ? `Detail:\n${detail}` : 'No detail was captured for that failure.',
    });
    return;
  }
  if (await handleFlowCallback(chatId, query, data)) {
    await tg('answerCallbackQuery', { callback_query_id: query.id });
    return;
  }
  await tg('answerCallbackQuery', { callback_query_id: query.id });

  if (data === 'files') return editScreen(chatId, query, 'My files is not built yet. Downloading and delivery come in the next phase.');
  if (data === 'account') return editScreen(chatId, query, `Account\nPrivate bot, one owner.\nChat id: ${chatId}`);
  if (data === 'usage') return editScreen(chatId, query, 'Usage', USAGE_KEYBOARD);
  if (data === 'usage_cf') return editScreen(chatId, query, await cloudflareScreen());
  if (data === 'usage_gh') return editScreen(chatId, query, await githubScreen());
  if (data === 'settings') {
    return editScreen(chatId, query, `Settings are held in the Worker, not on a page.\nBot: ${config.bot_username ? '@' + config.bot_username : 'set'}\napi_id and api_hash: ${config.api_id ? 'saved' : 'not set'}\nChange them through the vault link I send you.`);
  }
  if (data === 'home') return editScreen(chatId, query, WELCOME, MAIN_KEYBOARD);
  return undefined;
}

// One line can carry the whole setup: URL - UserAgent - Referer - Key:KID.
// What the line carries is taken as it is; the questions only continue from
// the first part the line left open, and a part that is malformed is named
// instead of being used.
async function startFromLine(chatId, line) {
  if (line.count > 4) {
    return say(chatId, 'That line has more than four parts. The shape is:\nURL - UserAgent - Referer - Key:KID\nLeave a part empty, or write skip, to skip it.');
  }
  const fresh = startSession(chatId, line.url);
  fresh.chatId = chatId;
  fresh.startedAt = Date.now();
  if (line.userAgent !== undefined) {
    fresh.userAgent = line.userAgent;
    markDone(fresh, 'ua');
  }
  // A Referer is a header that has to be an address, so a stray word in that
  // slot is named rather than sent as a header.
  if (line.referer && !/^https?:\/\/\S+$/i.test(line.referer)) {
    fresh.step = 'referer';
    return say(chatId, `The Referer part is not an address: ${line.referer}\nIt should start with http:// or https://.\nSend the Referer, or press Skip.`, {
      reply_markup: { inline_keyboard: [[{ text: 'Skip', callback_data: 'skip:referer' }]] },
    });
  }
  if (line.referer !== undefined) {
    fresh.referer = line.referer;
    markDone(fresh, 'referer');
  }
  const fault = line.key ? keyFault(line.key) : null;
  if (fault) {
    fresh.step = 'key';
    return say(chatId, `The key in that line is not in the right form. ${fault}\nA valid key is 32 hex characters, a colon, then 32 hex characters.\nSend the key again, or press Skip.`, {
      reply_markup: { inline_keyboard: [[{ text: 'Skip', callback_data: 'skip:key' }]] },
    });
  }
  if (line.key !== undefined) {
    fresh.key = line.key;
    markDone(fresh, 'key');
  }
  if (advance(fresh) === 'quality') {
    await loadStreams(fresh, null, true);
    return undefined;
  }
  return showStep(fresh, true);
}

async function handleMessage(message) {
  const chatId = message.chat.id;
  const text = (message.text || '').trim();
  if (!text) return;
  const config = await botConfig();
  if (config.owner_chat_id && String(chatId) !== String(config.owner_chat_id)) return;

  // A step of the download flow takes the next message as its answer, and
  // that includes a value that looks like a URL: the Referer is usually one.
  // A new flow only starts when no step is waiting.
  const active = session(chatId);
  // A whole setup on one line (URL - UserAgent - Referer - Key:KID) is taken
  // as it comes: it starts a fresh flow and only the parts that are missing
  // are asked for.
  const line = parseLine(text);
  if (line) { await startFromLine(chatId, line); return; }
  const looksLikeLink = DOWNLOAD_RE.test(text);
  // A URL is the Referer's own answer, because the Referer usually is one.
  // At any other step a URL is a new link: it starts a fresh flow and a fresh
  // message, and the old screen is left alone.
  const takesAsAnswer = active.step && !text.startsWith('/') && (!looksLikeLink || active.step === 'referer');
  if (takesAsAnswer) {
    active.messageId = active.messageId || null;
    if (active.step === 'ua') {
      active.userAgent = text;
      markDone(active, 'ua');
      if (advance(active, 'ua') === 'quality') { await loadStreams(active, null, true); return; }
      await showStep(active, true);
      return;
    }
    if (active.step === 'referer') {
      active.referer = text;
      markDone(active, 'referer');
      if (advance(active, 'referer') === 'quality') { await loadStreams(active, null, true); return; }
      await showStep(active, true);
      return;
    }
    if (active.step === 'key') { await takeKey(active, text); return; }
    await paintScreen(active);
    return;
  }

  const mode = text.match(/^\/uploadmode(?:@\w+)?\s+(auto|path|stream)$/i);
  if (mode) {
    uploadMode = mode[1].toLowerCase();
    return say(chatId, `Upload mode: ${uploadMode}`);
  }

  // Two thread settings can be compared back to back without a redeploy.
  const threads = text.match(/^\/threads(?:@\w+)?\s+(\d+)$/i);
  if (threads) {
    const value = setThreadCount(threads[1]);
    return say(chatId, `Download threads: ${value}`);
  }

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
      ? `Test file sent: ${result.bytes} bytes (${formatBytes(result.bytes)}), Telegram message ${result.message_id}, ${result.seconds}s.`
      : `Test file failed: ${result.error || 'unknown error'}.`);
  }
  if (DOWNLOAD_RE.test(text)) {
    const fresh = startSession(chatId, text);
    fresh.chatId = chatId;
    fresh.startedAt = Date.now();
    const screen = screenFor(fresh);
    const sent = await tg('sendMessage', { chat_id: chatId, text: screen.text, reply_markup: screen.keyboard });
    fresh.messageId = sent && sent.result ? sent.result.message_id : null;
    return;
  }
  return say(chatId, 'Send a link, or use /help for the commands.');
}

async function handleTelegramUpdate(update) {
  if (update.message) return handleMessage(update.message);
  if (update.callback_query) return handleCallback(update.callback_query);
  return undefined;
}


// ---- live screens ----------------------------------------------------------

function bar(pct) {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return '■'.repeat(filled) + '□'.repeat(10 - filled);
}

function progressText(stage, pct) {
  return `${stage}\n---\n[${bar(pct)}] ${Math.round(pct)}%\n---`;
}

async function editMessage(chatId, messageId, text) {
  return tg('editMessageText', { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// ---- runner resources ------------------------------------------------------

function readFileOr(path, fallback = '') {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return fallback;
  }
}

function cpuTimes() {
  const line = readFileOr('/proc/stat').split('\n')[0] || '';
  const parts = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (parts[3] || 0) + (parts[4] || 0);
  const total = parts.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
  return { idle, total };
}

function netTotals() {
  let down = 0;
  let up = 0;
  for (const line of readFileOr('/proc/net/dev').split('\n')) {
    const match = line.match(/^\s*[^:]+:\s*(.+)$/);
    if (!match) continue;
    const fields = match[1].trim().split(/\s+/).map(Number);
    down += fields[0] || 0;
    up += fields[8] || 0;
  }
  return { down, up };
}

function memory() {
  const info = readFileOr('/proc/meminfo');
  const totalKb = Number((info.match(/MemTotal:\s+(\d+)/) || [])[1] || 0);
  const availableKb = Number((info.match(/MemAvailable:\s+(\d+)/) || [])[1] || 0);
  return { totalMb: Math.round(totalKb / 1024), usedMb: Math.round((totalKb - availableKb) / 1024) };
}

function processCount() {
  try {
    return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).length;
  } catch {
    return 0;
  }
}

function processStats(name) {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const comm = readFileOr(`/proc/${entry}/comm`).trim();
    if (comm !== name) continue;
    const stat = readFileOr(`/proc/${entry}/stat`).trim().split(/\s+/);
    const rssPages = Number(stat[23] || 0);
    const utime = Number(stat[13] || 0);
    const stime = Number(stat[14] || 0);
    return { pid: Number(entry), rssMb: Math.round((rssPages * 4096) / 1024 / 1024), ticks: utime + stime };
  }
  return null;
}

const resourceSampler = { at: 0, cpu: null, net: null, cpuPeak: 0, ramPeak: 0, cpuSamples: [], proc: {} };

function sampleResources() {
  const now = Date.now();
  const cpu = cpuTimes();
  const net = netTotals();
  let cpuPct = null;
  let downRate = null;
  let upRate = null;
  if (resourceSampler.cpu && now > resourceSampler.at) {
    const totalDelta = cpu.total - resourceSampler.cpu.total;
    const idleDelta = cpu.idle - resourceSampler.cpu.idle;
    if (totalDelta > 0) cpuPct = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
    const seconds = (now - resourceSampler.at) / 1000;
    downRate = Math.max(0, (net.down - resourceSampler.net.down) / seconds);
    upRate = Math.max(0, (net.up - resourceSampler.net.up) / seconds);
  }
  resourceSampler.at = now;
  resourceSampler.cpu = cpu;
  resourceSampler.net = net;
  const mem = memory();
  if (cpuPct !== null) {
    resourceSampler.cpuSamples.push(cpuPct);
    if (resourceSampler.cpuSamples.length > 60) resourceSampler.cpuSamples.shift();
    resourceSampler.cpuPeak = Math.max(resourceSampler.cpuPeak, cpuPct);
  }
  resourceSampler.ramPeak = Math.max(resourceSampler.ramPeak, mem.usedMb);
  return {
    cpuPct,
    cpuAvg: resourceSampler.cpuSamples.length
      ? resourceSampler.cpuSamples.reduce((a, b) => a + b, 0) / resourceSampler.cpuSamples.length
      : null,
    cpuPeak: resourceSampler.cpuPeak,
    ramUsed: mem.usedMb,
    ramTotal: mem.totalMb,
    ramPeak: resourceSampler.ramPeak,
    downRate,
    upRate,
    netDown: net.down,
    netUp: net.up,
    processes: processCount(),
  };
}

function usageBar(pct, label) {
  return `[${bar(pct)}] ${pct.toFixed(1)}% - ${label}`;
}

// ---- Cloudflare usage ------------------------------------------------------

async function cloudflareUsage() {
  if (!CF_API_TOKEN || !CF_ACCOUNT_ID) {
    return { ok: false, error: 'the runner has no Cloudflare token configured' };
  }
  const query = `query {
    viewer {
      accounts(filter: {accountTag: "${CF_ACCOUNT_ID}"}) {
        workersInvocationsAdaptive(limit: 100, filter: {datetime_geq: "${new Date(Date.now() - 86400000).toISOString()}", datetime_leq: "${new Date().toISOString()}"}) {
          sum { requests subrequests errors }
          dimensions { scriptName }
        }
      }
    }
  }`;
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${CF_API_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const data = await response.json();
    const rows = (((data.data || {}).viewer || {}).accounts || [{}])[0]?.workersInvocationsAdaptive || [];
    if (!rows.length) return { ok: false, error: `Cloudflare returned no rows${data.errors ? ': ' + JSON.stringify(data.errors).slice(0, 200) : ''}` };
    return { ok: true, rows };
  } catch (error) {
    return { ok: false, error: String(error.message || error) };
  }
}

async function cloudflareScreen() {
  const result = await cloudflareUsage();
  const lines = ['Usage dashboard', 'Cloudflare and relay usage from official live numbers.', 'It shows how close you are to the free limits before service stops.', 'Live official numbers, no storage', '', 'Cloudflare (...)'];
  if (!result.ok) {
    lines.push('---', `Could not read the live numbers: ${result.error}`);
    return lines.join('\n');
  }
  const rows = result.rows
    .map((row) => ({
      name: (row.dimensions && row.dimensions.scriptName) || 'unknown',
      requests: (row.sum && row.sum.requests) || 0,
      subrequests: (row.sum && row.sum.subrequests) || 0,
      errors: (row.sum && row.sum.errors) || 0,
    }))
    .sort((a, b) => b.requests - a.requests);
  let total = 0;
  lines.push('---Last 24 hours:');
  for (const row of rows) {
    total += row.requests;
    lines.push(`(${row.name}): ${row.requests.toLocaleString('en-US')} req, ${row.subrequests.toLocaleString('en-US')} subreq, ${row.errors.toLocaleString('en-US')} err`);
  }
  const pct = (total / CF_FREE_DAILY_REQUESTS) * 100;
  const label = pct < 50 ? 'Safe' : pct < 80 ? 'Watch it' : 'Close to the limit';
  lines.push('---Daily total: (' + total.toLocaleString('en-US') + ' / ' + CF_FREE_DAILY_REQUESTS.toLocaleString('en-US') + ')');
  lines.push(usageBar(pct, label));
  return lines.join('\n');
}

// ---- GitHub usage ----------------------------------------------------------

async function githubRun() {
  if (!GH_TOKEN) return null;
  const response = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/runs?per_page=10`, {
    headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'gh-dl-relay-runner' },
  });
  if (!response.ok) return null;
  const runs = (await response.json()).workflow_runs || [];
  return runs.find((run) => ['in_progress', 'queued', 'waiting', 'requested', 'pending'].includes(run.status)) || null;
}

function cairoTime(iso) {
  return new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Africa/Cairo', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
  }).replace(',', '').replace(/\b(am|pm)\b/i, (m) => m.toUpperCase());
}

function elapsed(startIso) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(startIso).getTime()) / 1000));
  const hh = String(Math.floor(seconds / 3600)).padStart(2, '0');
  const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

async function githubScreen() {
  const run = await githubRun();
  if (!run) {
    return ['GitHub usage (current session)', 'Cloudflare and relay usage from official live numbers.', 'It shows how close you are to the free limits before service stops.', '', 'Action stopped.'].join('\n');
  }
  const r = sampleResources();
  const node = processStats('node');
  const cloudflared = processStats('cloudflared');
  const fmtRate = (v) => (v === null ? 'n/a' : `${formatBytes(Math.round(v))}/s`);
  const pct = (v) => (v === null ? 'n/a' : `${v.toFixed(1)}%`);
  const cpuBar = r.cpuPct === null ? '[□□□□□□□□□□] n/a' : `[${bar(r.cpuPct)}] ${r.cpuPct.toFixed(1)}%`;
  const netPct = r.upRate === null ? 0 : Math.min(100, ((r.upRate + r.downRate) / (1024 * 1024)) * 100);
  return [
    'GitHub Action — running',
    `Action started: ${cairoTime(run.created_at)} (Cairo) | elapsed ${elapsed(run.created_at)}`,
    `Run: ${run.id} | GitHub: ${run.status}`,
    '---',
    'Runner resources',
    `CPU: ${pct(r.cpuPct)} (avg ${pct(r.cpuAvg)}, peak ${pct(r.cpuPeak)})`,
    `RAM: ${r.ramUsed.toLocaleString('en-US')} / ${r.ramTotal.toLocaleString('en-US')} MB (peak ${r.ramPeak.toLocaleString('en-US')} MB)`,
    `Net now: down ${fmtRate(r.downRate)} up ${fmtRate(r.upRate)}`,
    `Net session: down ${formatBytes(r.netDown)} up ${formatBytes(r.netUp)}`,
    'Disk: read 0 B/s, write 0 B/s',
    `Processes: ${r.processes}`,
    `node: CPU ${pct(r.cpuPct === null ? null : r.cpuPct)} , RSS ${node ? node.rssMb : 0} MB`,
    `cloudflared: RSS ${cloudflared ? cloudflared.rssMb : 0} MB`,
    '---',
    `CPU ${cpuBar}`,
    `Net [${bar(netPct)}] ${Math.round(netPct)}%`,
  ].join('\n');
}

// ---- download flow ---------------------------------------------------------

const DOWNLOAD_RE = /^https?:\/\/\S+$/i;

function newestFile(dir) {
  try {
    const files = readdirSync(dir)
      .map((name) => ({ name, path: join(dir, name) }))
      .filter((entry) => !entry.name.endsWith('.part'))
      .map((entry) => ({ ...entry, size: statSync(entry.path).size }))
      .sort((a, b) => b.size - a.size);
    return files[0] || null;
  } catch {
    return null;
  }
}

function probeMedia(filePath) {
  return new Promise((resolve) => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', filePath]);
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, 15000);
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const data = JSON.parse(out);
        const stream = (data.streams || [])[0] || {};
        const duration = Number(data.format && data.format.duration);
        const width = Number(stream.width);
        const height = Number(stream.height);
        if (!duration || !width || !height) return resolve(null);
        return resolve({ duration: Math.max(1, Math.round(duration)), width, height });
      } catch {
        return resolve(null);
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function grabFrame(filePath, at, thumb) {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-y', '-ss', String(at), '-i', filePath, '-frames:v', '1', '-vf', 'scale=320:-2', thumb], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, 15000);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve(code === 0 && statSync(thumb).size > 0 ? thumb : null);
      } catch {
        resolve(null);
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

// The frame that shows the video best is halfway through it: one seek and one
// decoded frame, no scanning. Without a duration it falls back to the first
// second, which is what it did before.
async function makeThumbnail(filePath, duration) {
  const thumb = `${filePath}.thumb.jpg`;
  if (duration && duration > 2) {
    const at = Math.floor(duration / 2);
    const middle = await grabFrame(filePath, at, thumb);
    if (middle) {
      lastThumbAt = at;
      return middle;
    }
  }
  lastThumbAt = 1;
  return grabFrame(filePath, 1, thumb);
}

// Three ways to hand the file over, best first:
//   1. a form field carrying a file:// path - the local server reads the file
//      itself, so node never holds it;
//   2. the same field with a bare path, for builds that want it that way;
//   3. streaming the bytes through node, which always works but copies the
//      file through memory.
// The path forms only work when the server runs in local mode and the file is
// visible inside its container.
// The caption: one plain line with the quality and the file size, then a real
// Telegram blockquote holding the detail. The quote is an entity, not a ">"
// character, and the numbers are the same measurements the progress bars used.
function clockIn(ms) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

function captionSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = Math.max(0, Number(bytes) || 0);
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(units[index] === 'B' || units[index] === 'KB' ? 0 : (value < 10 ? 1 : 0))}${units[index]}`;
}

function buildCaption(s, fileSize, state, stageSeconds, startedAt, finishedAt, uploadSeconds) {
  const quality = (s.qualities && s.qualities[s.selectedQuality] && s.qualities[s.selectedQuality].label) || 'video';
  const head = `${quality} • ${captionSize(fileSize)}`;
  const video = state.video || {};
  const audio = state.audio || {};
  const parts = [`Video ${captionSize(video.done || fileSize)} (${stageSeconds.video || 0}s)`];
  if (audio.done) parts.push(`Audio ${captionSize(audio.done)} (${stageSeconds.audio || 0}s)`);
  const subResult = s.subtitleResult;
  if (subResult && subResult.stream) parts.push(`Subtitles ${subResult.cues} lines (${subResult.stream})`);
  else if (subResult && subResult.skipped) parts.push('Subtitles failed');
  const lines = [
    `Downloaded: ${parts.join(' | ')}`,
    `Uploaded: ${captionSize(fileSize)} (${uploadSeconds}s)`,
    `Started: ${clockIn(startedAt || finishedAt)} | Finish: ${clockIn(finishedAt)}`,
    `Total time: ${Math.max(0, Math.round((finishedAt - (startedAt || finishedAt)) / 1000))}s`,
    `@${(lastUpload && lastUpload.botUsername) || 'EgyBestSportsBot'}`,
  ];
  const text = `${head}\n${lines.join('\n')}`;
  return { text, entities: [{ type: 'blockquote', offset: head.length + 1, length: text.length - head.length - 1 }] };
}

async function uploadVideo(chatId, filePath, onProgress, thumbPath, media) {
  const config = await botConfig();
  const url = `http://127.0.0.1:${TG_PORT}/bot${config.token}/sendVideo`;

  const byField = async (videoValue, thumbValue) => {
    const boundary = `----dlrelay${Math.random().toString(16).slice(2)}`;
    const fields = { chat_id: String(chatId), supports_streaming: 'true', video: videoValue };
    if (media && media.duration) {
      fields.duration = String(media.duration);
      fields.width = String(media.width);
      fields.height = String(media.height);
    }
    if (thumbValue) fields.thumbnail = thumbValue;
    let body = '';
    for (const [name, value] of Object.entries(fields)) {
      body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    }
    body += `--${boundary}--\r\n`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    return response.json();
  };

  if (uploadMode !== 'stream') {
    const uriAttempt = await byField(`file://${filePath}`, thumbPath ? `file://${thumbPath}` : null);
    if (uriAttempt && uriAttempt.ok) return { ...uriAttempt, mode: 'file-uri' };
    if (uploadMode === 'path') return { ...uriAttempt, mode: 'file-uri-failed' };
    const pathAttempt = await byField(filePath, thumbPath || null);
    if (pathAttempt && pathAttempt.ok) return { ...pathAttempt, mode: 'path' };
  }

  const boundary = `----dlrelay${Math.random().toString(16).slice(2)}`;
  const size = statSync(filePath).size;
  const name = filePath.split('/').pop();
  const meta = media && media.duration
    ? `--${boundary}\r\nContent-Disposition: form-data; name="duration"\r\n\r\n${media.duration}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="width"\r\n\r\n${media.width}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="height"\r\n\r\n${media.height}\r\n`
    : '';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="supports_streaming"\r\n\r\ntrue\r\n` +
    meta +
    `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${name}"\r\nContent-Type: video/mp4\r\n\r\n`,
  );
  const thumbHead = thumbPath
    ? Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="thumbnail"; filename="thumb.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`)
    : Buffer.alloc(0);
  const thumbBody = thumbPath ? readFileSync(thumbPath) : Buffer.alloc(0);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const total = head.length + size + thumbHead.length + thumbBody.length + tail.length;
  let sent = 0;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(head);
      sent += head.length;
      const reader = createReadStream(filePath);
      reader.on('data', (chunk) => {
        sent += chunk.length;
        controller.enqueue(chunk);
        if (onProgress) onProgress(sent, total);
      });
      reader.on('end', () => {
        if (thumbPath) {
          controller.enqueue(thumbHead);
          controller.enqueue(thumbBody);
          sent += thumbHead.length + thumbBody.length;
        }
        controller.enqueue(tail);
        controller.close();
      });
      reader.on('error', (error) => controller.error(error));
    },
  });
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: stream,
    duplex: 'half',
  });
  return { ...(await response.json()), mode: 'stream' };
}

async function downloadFlow(chatId, url) {
  const sent = await tg('sendMessage', { chat_id: chatId, text: progressText('Downloading', 0) });
  const messageId = sent && sent.result ? sent.result.message_id : null;
  const dir = `/tmp/dl-${Date.now()}`;
  mkdirSync(dir, { recursive: true });

  let percent = 0;
  let lastEdit = 0;
  const paint = async (stage, pct, force = false) => {
    if (!messageId) return;
    const now = Date.now();
    if (!force && now - lastEdit < 5000) return;
    lastEdit = now;
    await editMessage(chatId, messageId, progressText(stage, Math.max(0, Math.min(100, pct))));
  };

  const args = ['-f', 'bv*+ba/b', '--merge-output-format', 'mp4', '--no-playlist', '--newline', '-o', `${dir}/%(title).80s.%(ext)s`, url];
  const child = spawn('yt-dlp', args, { env: { ...process.env } });
  let stderrTail = '';
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      const match = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (match) {
        percent = Number(match[1]);
        paint('Downloading', percent);
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-400);
  });

  const code = await new Promise((resolve) => child.on('close', resolve));
  const file = newestFile(dir);
  if (code !== 0 || !file) {
    if (messageId) await editMessage(chatId, messageId, `Download failed.\n---\n${stderrTail.split('\n').filter(Boolean).slice(-3).join('\n').slice(0, 300)}`);
    return;
  }
  await paint('Downloading', 100, true);
  await editMessage(chatId, messageId, progressText('Uploading', 0));

  const result = await uploadVideo(chatId, file.path, (sentBytes, totalBytes) => {
    paint('Uploading', (sentBytes / totalBytes) * 100);
  });
  if (result && result.ok) {
    await editMessage(chatId, messageId, `${progressText('Uploading', 100)}\n${formatBytes(file.size)} sent.`);
  } else {
    await editMessage(chatId, messageId, `Upload failed.\n---\n${(result && result.description) || 'unknown error'}`.slice(0, 400));
  }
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
    // What this runner actually has and what it is using right now, read from
    // the machine itself rather than from a published spec.
    if (url.pathname === '/sys') {
      if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      execFile('bash', ['-c', SYS_SCRIPT], { timeout: 20000 }, (error, stdout, stderr) => {
        if (error) return send(res, 500, { ok: false, error: String(stderr || error.message).slice(0, 300) });
        try {
          return send(res, 200, { ok: true, ...JSON.parse(stdout) });
        } catch {
          return send(res, 200, { ok: true, raw: String(stdout).slice(0, 1000) });
        }
      });
      return undefined;
    }

    // What is inside the newest finished file of a download directory: used to
    // confirm a muxed subtitle track really is in the delivered file.
    if (url.pathname === '/probe') {
      if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      const asked = String(url.searchParams.get('dir') || '');
      if (asked && !/^\/tmp\/dl-[0-9]+$/.test(asked)) {
        return send(res, 400, { ok: false, error: 'dir must be a /tmp/dl-<timestamp> directory' });
      }
      const script = asked
        ? `f=$(ls -S "${asked}"/*.mp4 2>/dev/null | head -1)`
        : 'f=$(ls -t /tmp/dl-*/*.mp4 2>/dev/null | head -1)';
      execFile('bash', ['-c', `${script}; [ -n "$f" ] || exit 3; echo "$f"; ffprobe -v error -show_entries stream=index,codec_type,codec_name:stream_tags=language,title -of json "$f"`], { timeout: 20000 }, (error, stdout) => {
        if (error) return send(res, 500, { ok: false, error: String(error.message).slice(0, 200) });
        const [file, ...rest] = String(stdout).split('\n');
        try {
          const data = JSON.parse(rest.join('\n'));
          return send(res, 200, { ok: true, file, streams: data.streams || [] });
        } catch {
          return send(res, 200, { ok: true, file, raw: rest.join('\n').slice(0, 600) });
        }
      });
      return undefined;
    }

    if (url.pathname === '/tg/state') {
      if (!keyMatches(RELAY_KEY, req.headers['x-relay-key'])) {
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      const sessions = {};
      for (const [chatId, s] of Object.entries(allSessions())) {
        sessions[chatId] = {
          step: s.step || null,
          url: s.url || null,
          userAgent: s.userAgent || '',
          referer: s.referer || '',
          keySet: Boolean(s.key),
          done: s.done || {},
          qualities: (s.qualities || []).map((q) => q.label),
          audio: (s.audio || []).map((a) => a.label),
          subs: (s.subs || []).map((x) => x.label),
          messageId: s.messageId || null,
        };
      }
      return send(res, 200, { ok: true, sessions, lastUpload, progress: lastProgress, thumbAt: lastThumbAt, screen: lastScreen, subtitle: lastSubtitle });
    }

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
        // Updates queued while the runner was off are delivered in a burst
        // at startup: an old link or an old Download press must not start
        // a download by itself. Only fresh updates are acted on.
        const stamp = update.message?.date || update.callback_query?.message?.date || 0;
        if (stamp && stamp < START_EPOCH - 120) {
          console.log(`dropping stale telegram update from ${stamp} (runner started ${START_EPOCH})`);
          return undefined;
        }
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
