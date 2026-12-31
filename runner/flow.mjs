// The download conversation.
//
// One message carries the whole flow: every step edits that same message, and
// every screen has inline Back and Refresh buttons. Nothing here sends a new
// message for a step.
//
// Steps: User-Agent -> Referer -> KEY:IV -> quality -> audio -> subtitles ->
// Download or Delete. The headers and key feed N_m3u8DL-RE directly.
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, statSync } from 'node:fs';

const TICK = '✅';
const CROSS = '❌';
export const BACK = '⬅️ Back';
const REFRESH = '🔄 Refresh';

const sessions = new Map();

// The three steps that are answered by typing. A pasted line can answer any
// of them, so the flow asks only for the ones still open, in this order.
export const STEP_ORDER = ['ua', 'referer', 'key'];

const KEY_SHAPE = /^[0-9a-fA-F]{32}:[0-9a-fA-F]{32}$/;

// Null when the key is usable, otherwise the fault in plain words.
export function keyFault(value) {
  const text = String(value || '').trim();
  if (KEY_SHAPE.test(text)) return null;
  const parts = text.split(':');
  if (parts.length !== 2) return `It has ${parts.length === 1 ? 'no colon' : `${parts.length} parts`} where there should be one colon.`;
  if (/[^0-9a-fA-F]/.test(parts[0] + parts[1])) return 'It contains characters that are not hex (0-9 and a-f).';
  return `It has ${parts[0].length} characters before the colon and ${parts[1].length} after; both halves must be 32.`;
}

// One line can carry the whole setup: URL - UserAgent - Referer - Key:KID.
// " - " is the separator because a URL and a user agent both contain plain
// dashes. Parts are positional: what is given is kept in order, and a part
// left empty (or written as skip) counts as skipped.
export function parseLine(text) {
  const raw = String(text || '').trim();
  if (!raw.includes(' - ')) return null;
  // Split on the literal separator so an empty part ("URL -  - Referer")
  // still lands in its own slot.
  const parts = raw.split(' - ');
  while (parts.length && !parts[parts.length - 1].trim()) parts.pop();
  if (parts.length < 2) return null;
  if (!/^https?:\/\/\S+$/i.test(parts[0].trim())) return null;
  // undefined: the line did not carry this part, so it is still to be asked.
  // '': the part was written as skip, so that step is answered with nothing.
  const at = (index) => {
    if (parts[index] === undefined) return undefined;
    const value = parts[index].trim();
    if (!value) return undefined;
    if (/^(skip|none|-)$/i.test(value)) return '';
    return value;
  };
  return { url: parts[0].trim(), userAgent: at(1), referer: at(2), key: at(3), count: parts.length };
}

export function markDone(s, step) {
  s.done = s.done || {};
  s.done[step] = true;
}

// The next step that has no answer yet, starting after fromStep (or from the
// first step when fromStep is omitted).
export function advance(s, fromStep) {
  const start = fromStep ? STEP_ORDER.indexOf(fromStep) + 1 : 0;
  for (let i = Math.max(0, start); i < STEP_ORDER.length; i += 1) {
    if (!(s.done && s.done[STEP_ORDER[i]])) {
      s.step = STEP_ORDER[i];
      return s.step;
    }
  }
  s.step = 'quality';
  return 'quality';
}

export function allSessions() {
  return Object.fromEntries(sessions);
}

function session(chatId) {
  const key = String(chatId);
  if (!sessions.has(key)) sessions.set(key, {});
  return sessions.get(key);
}

export function hasSession(chatId) {
  const s = sessions.get(String(chatId));
  return Boolean(s && s.step);
}

export function startSession(chatId, url) {
  const s = session(chatId);
  for (const key of Object.keys(s)) delete s[key];
  s.url = url;
  s.step = 'ua';
  s.userAgent = '';
  s.referer = '';
  s.key = '';
  s.selectedQuality = null;
  s.selectedAudio = null;
  s.selectedSubs = null;
  s.done = {};
  s.qualities = [];
  s.audio = [];
  s.subs = [];
  return s;
}

function bar(pct) {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return '■'.repeat(filled) + '□'.repeat(10 - filled);
}

function progressText(stage, pct) {
  return `${stage}\n---\n[${bar(pct)}] ${Math.round(pct)}%\n---`;
}

// Screens that wait for a typed answer carry Back only: there is nothing to
// refresh before the link has been read.
function navRow(extra = [], refresh = true) {
  return [...extra, refresh
    ? [{ text: BACK, callback_data: 'nav:back' }, { text: REFRESH, callback_data: 'nav:refresh' }]
    : [{ text: BACK, callback_data: 'nav:back' }]];
}

function screenFor(s) {
  if (s.step === 'ua') {
    return {
      text: 'Send the User-Agent header, or skip it.',
      keyboard: { inline_keyboard: navRow([[{ text: 'Skip', callback_data: 'skip:ua' }]], false) },
    };
  }
  if (s.step === 'referer') {
    return {
      text: 'Send the Referer header, or skip it.',
      keyboard: { inline_keyboard: navRow([[{ text: 'Skip', callback_data: 'skip:referer' }]], false) },
    };
  }
  if (s.step === 'key') {
    return {
      text: 'Key:KEYID',
      keyboard: { inline_keyboard: navRow([[{ text: 'Skip', callback_data: 'skip:key' }]], false) },
    };
  }
  if (s.step === 'quality') {
    const rows = s.qualities.map((q, index) => [{
      text: `${q.label} ${s.selectedQuality === index ? TICK : CROSS}`,
      callback_data: `q:${index}`,
    }]);
    rows.push([{ text: 'Continue', callback_data: 'cont:quality' }, { text: 'Delete', callback_data: 'del' }]);
    rows.push([{ text: BACK, callback_data: 'nav:back' }, { text: REFRESH, callback_data: 'nav:refresh' }]);
    return {
      text: s.qualities.length ? 'Pick one quality.' : 'No qualities could be read from the link. Refresh, or send another link.',
      keyboard: { inline_keyboard: rows },
    };
  }
  if (s.step === 'audio') {
    const rows = s.audio.map((a, index) => [{
      text: `${a.label} ${s.selectedAudio === index ? TICK : CROSS}`,
      callback_data: `a:${index}`,
    }]);
    rows.push([{ text: 'Continue', callback_data: 'cont:audio' }, { text: 'Delete', callback_data: 'del' }]);
    rows.push([{ text: BACK, callback_data: 'nav:back' }, { text: REFRESH, callback_data: 'nav:refresh' }]);
    return { text: s.audio.length ? 'Pick one audio track.' : 'No audio tracks were listed.', keyboard: { inline_keyboard: rows } };
  }
  if (s.step === 'subs') {
    const rows = s.subs.map((sub, index) => [{
      text: `${sub.label} ${s.selectedSubs === index ? TICK : CROSS}`,
      callback_data: `s:${index}`,
    }]);
    rows.push([{ text: 'Skip', callback_data: 'skip:subs' }, { text: 'Continue', callback_data: 'cont:subs' }]);
    rows.push([{ text: BACK, callback_data: 'nav:back' }, { text: REFRESH, callback_data: 'nav:refresh' }]);
    return { text: s.subs.length ? 'Pick a caption track, or skip.' : 'No captions were listed.', keyboard: { inline_keyboard: rows } };
  }
  if (s.step === 'confirm') {
    const q = s.qualities[s.selectedQuality];
    const a = s.audio[s.selectedAudio];
    const sub = s.selectedSubs === null ? null : s.subs[s.selectedSubs];
    return {
      text: [
        'Ready.',
        `Quality: ${q ? q.label : 'default'}`,
        `Audio: ${a ? a.label : 'default'}`,
        `Captions: ${sub ? sub.label : 'none'}`,
        `Headers: ${s.userAgent ? 'user agent set' : 'no user agent'}, ${s.referer ? 'referer set' : 'no referer'}`,
        `Key: ${s.key ? 'set' : 'none'}`,
      ].join('\n'),
      keyboard: {
        inline_keyboard: [
          [{ text: 'Download', callback_data: 'dl' }, { text: 'Delete', callback_data: 'del' }],
          [{ text: BACK, callback_data: 'nav:back' }, { text: REFRESH, callback_data: 'nav:refresh' }],
        ],
      },
    };
  }
  return { text: 'Send a link to start.', keyboard: { inline_keyboard: [] } };
}

// ---- manifest reading ------------------------------------------------------

// HLS writes some attributes unquoted (RESOLUTION=224x100, TYPE=AUDIO) and
// some quoted (LANGUAGE="en"); both have to be read, or the manifest looks
// empty and every quality collapses to 0k.
function attributes(tag) {
  const out = {};
  for (const match of tag.matchAll(/([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    const raw = match[2];
    out[match[1]] = raw.startsWith('"') ? raw.slice(1, -1) : raw.trim();
  }
  return out;
}

async function readManifest(url, headers) {
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok) throw new Error(`manifest answered ${response.status}`);
  const text = await response.text();
  return { text, base: response.url || url };
}

function parseMpd(text) {
  const qualities = [];
  const audio = [];
  const subs = [];
  for (const match of text.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)) {
    const setAttrs = attributes(match[1]);
    const body = match[2];
    let kind = (setAttrs.contentType || '').toLowerCase();
    const lang = setAttrs.lang || '';
    // Some manifests leave contentType off; read the kind from the bodies.
    if (!kind) {
      if (/mimeType="audio|codecs="(mp4a|opus|ac-3|ec-3|vorbis)/i.test(body)) kind = 'audio';
      else if (/mimeType="(text|application\/ttml|application\/mp4)"[^>]*codecs="(stpp|wvtt)/i.test(body) || /mimeType="text/i.test(body)) kind = 'text';
      else if (/height=|<Representation[^>]*width=/.test(body)) kind = 'video';
    }
    if (kind === 'video' || (!kind && /<Representation[^>]*height=/.test(body))) {
      for (const rep of body.matchAll(/<Representation\b([^>]*)\/?>/g)) {
        const a = attributes(rep[1]);
        const height = Number(a.height || 0);
        const bandwidth = Number(a.bandwidth || 0);
        if (height) qualities.push({ label: `${height}p`, id: a.id || '', height, bandwidth });
      }
    } else if (kind === 'audio' || /mimeType="audio/.test(body)) {
      for (const rep of body.matchAll(/<Representation\b([^>]*)\/?>/g)) {
        const a = attributes(rep[1]);
        audio.push({ label: lang ? `${lang}` : 'audio', id: a.id || '', lang });
      }
      if (!audio.length) audio.push({ label: lang || 'audio', id: '', lang });
    } else if (kind === 'text' || /mimeType="(text|application\/ttml)/.test(body)) {
      subs.push({ label: lang || 'captions', id: '', lang });
    }
  }
  const unique = (list, keyFn) => {
    const seen = new Set();
    return list.filter((item) => {
      const k = keyFn(item);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  return {
    qualities: unique(qualities, (q) => q.label).sort((a, b) => b.height - a.height),
    audio: unique(audio, (a) => a.label),
    subs: unique(subs, (s) => s.label),
  };
}

function parseHls(text) {
  const qualities = [];
  const audio = [];
  const subs = [];
  for (const match of text.matchAll(/#EXT-X-STREAM-INF:([^\n]+)\n([^\n#]+)/g)) {
    const a = attributes(match[1]);
    const resolution = a.RESOLUTION || '';
    const height = Number((resolution.split('x')[1] || 0));
    // A variant with no resolution is audio-only; it is not a quality choice.
    if (!height) continue;
    qualities.push({ label: `${height}p`, id: match[2].trim(), height, bandwidth: Number(a.BANDWIDTH || 0) });
  }
  for (const match of text.matchAll(/#EXT-X-MEDIA:([^\n]+)/g)) {
    const a = attributes(match[1]);
    if ((a.TYPE || '').toUpperCase() === 'AUDIO') {
      const name = a.NAME || a.LANGUAGE || 'audio';
      const group = a['GROUP-ID'] || '';
      audio.push({ label: group ? `${name} (${group})` : name, id: group, lang: a.LANGUAGE || '' });
    }
    if ((a.TYPE || '').toUpperCase() === 'SUBTITLES') subs.push({ label: a.LANGUAGE || a.NAME || 'captions', id: a['GROUP-ID'] || '', lang: a.LANGUAGE || '' });
  }
  const unique = (list, keyFn) => {
    const seen = new Set();
    return list.filter((item) => {
      const k = keyFn(item);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  return {
    qualities: unique(qualities, (q) => q.label).sort((a, b) => b.height - a.height),
    audio: unique(audio, (a) => a.label),
    subs: unique(subs, (s) => s.label),
  };
}

export async function probe(s) {
  const headers = { 'user-agent': s.userAgent || 'Mozilla/5.0' };
  if (s.referer) headers.referer = s.referer;
  const { text } = await readManifest(s.url, headers);
  const parsed = text.includes('<MPD') ? parseMpd(text) : parseHls(text);
  s.qualities = parsed.qualities;
  // Never leave the audio step empty: if the manifest did not name a track,
  // offer the default one, which is what the downloader uses anyway.
  s.audio = parsed.audio.length ? parsed.audio : [{ label: 'default (not listed)', id: '', lang: '' }];
  s.subs = parsed.subs;
  return parsed;
}

// ---- the download itself ---------------------------------------------------

function newestFile(dir) {
  try {
    return readdirSync(dir)
      .map((name) => ({ name, path: `${dir}/${name}` }))
      .filter((entry) => !entry.name.endsWith('.part'))
      .map((entry) => ({ ...entry, size: statSync(entry.path).size }))
      .sort((a, b) => b.size - a.size)[0] || null;
  } catch {
    return null;
  }
}

export function buildArgs(s) {
  const name = `dl-${Date.now()}`;
  const args = [s.url, '--save-name', name, '-H', 'DNT: 1', '-H', 'Sec-GPC: 1', '-H', 'accept: /, application/vnd.t1c.int-1164'];
  if (s.userAgent) args.push('-H', `User-Agent: ${s.userAgent}`);
  if (s.referer) args.push('-H', `Referer: ${s.referer}`);
  if (s.key) args.push('--key', s.key);
  const audio = s.audio[s.selectedAudio];
  // This build of N_m3u8DL-RE has no --audio-language; audio is chosen with
  // -sa, the same way video and subtitles are. Passing the other spelling
  // made it print its usage and exit without downloading anything.
  if (audio && audio.lang) args.push('-sa', `lang=${audio.lang}`);
  const sub = s.selectedSubs === null ? null : s.subs[s.selectedSubs];
  args.push('--sub-format', 'SRT');
  const skipSub = !sub;
  args.push('-M', `format=mp4:skip_sub=${skipSub}`);
  const quality = s.qualities[s.selectedQuality];
  if (quality && quality.height) args.push('-sv', `res=${quality.height}`);
  if (sub && sub.lang) args.push('-ss', `lang=${sub.lang}`);
  return { args, name };
}

export function runDownload(s, workdir, onProgress) {
  mkdirSync(workdir, { recursive: true });
  const { args } = buildArgs(s);
  return new Promise((resolve) => {
    const child = spawn('N_m3u8DL-RE', args, { cwd: workdir, env: { ...process.env } });
    let tail = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-800);
      for (const match of text.matchAll(/(\d+(?:\.\d+)?)%/g)) {
        onProgress(Number(match[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      tail = (tail + chunk.toString()).slice(-800);
    });
    child.on('close', (code) => {
      const file = newestFile(workdir);
      resolve({ code, file, tail });
    });
    child.on('error', (error) => resolve({ code: -1, file: null, tail: String(error.message || error) }));
  });
}

export { progressText, screenFor, session };
