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
import { ensureMp4decrypt } from './mp4decrypt.mjs';

const TICK = '✅';
const CROSS = '❌';
export const BACK = '⬅️ Back';
const REFRESH = '🔄 Refresh';

const sessions = new Map();

// How many segments the downloader fetches at once. The tool's own default is
// one; a runner has the bandwidth for many more.
let threadCount = 16;

export function setThreadCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1 || number > 64) return threadCount;
  threadCount = Math.round(number);
  return threadCount;
}

export function getThreadCount() {
  return threadCount;
}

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
    // An empty list has to be the manifest's word, not the reader's: say what
    // the manifest does have when it has no separate subtitle track.
    const emptyText = s.subsNote ? `The manifest lists no subtitle tracks.\n${s.subsNote}` : 'The manifest lists no subtitle tracks.';
    return { text: s.subs.length ? 'Pick a caption track, or skip.' : emptyText, keyboard: { inline_keyboard: rows } };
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

// ---- the progress display --------------------------------------------------

function unitSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, Number(bytes) || 0);
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return [value, units[index]];
}

function sizeText(bytes) {
  const [value, unit] = unitSize(bytes);
  return `${value.toFixed(unit === 'B' || unit === 'KB' ? 0 : 1)}${unit}`;
}

// "62/80MB" when both sides share a unit, otherwise each side keeps its own.
function sizePair(done, total) {
  if (!done && !total) return '';
  if (!total) return sizeText(done);
  const [doneValue, doneUnit] = unitSize(done);
  const [totalValue, totalUnit] = unitSize(total);
  const round = (value, unit) => value.toFixed(unit === 'B' || unit === 'KB' ? 0 : (value < 10 ? 1 : 0));
  if (doneUnit === totalUnit) return `${round(doneValue, doneUnit)}/${round(totalValue, totalUnit)}${totalUnit}`;
  return `${sizeText(done)}/${sizeText(total)}`;
}

const STAGE_LABEL = {
  video: 'Downloading Video',
  audio: 'Downloading Audio',
  subs: 'Downloading Subtitles',
  upload: 'Uploading',
};
const STAGE_ORDER = ['video', 'audio', 'subs', 'upload'];

// The three stages share one message: each block stays behind at its last
// figure while the next one runs, and a stage that never ran is left out
// instead of being shown at zero.
export function progressBlocks(state) {
  const blocks = [];
  for (const stage of STAGE_ORDER) {
    const entry = state[stage];
    if (!entry) continue;
    const pct = Math.max(0, Math.min(100, Math.round(Number(entry.pct) || 0)));
    const parts = [`${pct}%`];
    const pair = sizePair(entry.done, entry.total);
    if (pair) parts.push(pair);
    if (entry.speed) parts.push(`${stage === 'upload' ? 'up' : 'down'} ${sizeText(entry.speed)}/s`);
    blocks.push(`${STAGE_LABEL[stage]} ---\n[${bar(pct)}] ${parts.join(' • ')}\n---`);
  }
  return blocks.length ? blocks.join('\n\n') : 'Working…';
}

// ---- reading the downloader's screen ---------------------------------------

// N_m3u8DL-RE draws its progress only when it is attached to a terminal, and
// it draws by moving the cursor, so what arrives is a stream of fragments.
// This rebuilds the screen, which is how the real percentage, byte count and
// speed are read. The pty is given 200 columns so nothing wraps.
function createScreen(rows = 30, cols = 200) {
  const blank = () => ' '.repeat(cols).split('');
  const buf = Array.from({ length: rows }, blank);
  let row = 0;
  let col = 0;
  const scroll = () => {
    buf.shift();
    buf.push(blank());
    row = rows - 1;
  };
  return {
    feed(text) {
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '\u001b') {
          const match = text.slice(i).match(/^\u001b\[([0-9;?]*)([A-Za-z])/);
          if (!match) {
            i += 1;
            continue;
          }
          const params = match[1];
          const code = match[2];
          const n = Number((params.split(';')[0] || '1').replace('?', '')) || 1;
          if (code === 'A') row -= n;
          else if (code === 'B') row += n;
          else if (code === 'C') col += n;
          else if (code === 'D') col -= n;
          else if (code === 'G') col = n - 1;
          else if (code === 'K') {
            if (params === '2') buf[Math.min(row, rows - 1)].fill(' ');
            else for (let k = Math.max(0, col); k < cols; k += 1) buf[Math.min(row, rows - 1)][k] = ' ';
          } else if (code === 'J' && params === '2') {
            for (const line of buf) line.fill(' ');
          }
          if (row < 0) row = 0;
          if (row >= rows) scroll();
          i += match[0].length - 1;
          continue;
        }
        if (ch === '\r') {
          col = 0;
          continue;
        }
        if (ch === '\n') {
          row += 1;
          if (row >= rows) scroll();
          continue;
        }
        if (row < 0) row = 0;
        if (row >= rows) scroll();
        if (col >= 0 && col < cols) buf[row][col] = ch;
        col += 1;
      }
    },
    text() {
      return buf.map((line) => line.join('').replace(/\s+$/, '')).join('\n');
    },
  };
}

const STATUS_LINE = /^(Vid|Aud|Sub)\b[^\n]*/gm;

function toBytes(value, unit) {
  const scale = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[unit] || 1;
  return Math.round(Number(value) * scale);
}

// What the tool says right now, in the shape the display wants. The stage
// comes from the status line, but the figures are taken from the whole screen:
// on a narrow terminal the tool wraps the line and splits them apart, and they
// are still the tool's own numbers.
function readStatus(text) {
  const lines = [...text.matchAll(STATUS_LINE)];
  if (!lines.length) return null;
  const stage = { Vid: 'video', Aud: 'audio', Sub: 'subs' }[lines[lines.length - 1][1]];
  const percent = [...text.matchAll(/([\d.]+)%/g)].pop();
  const size = [...text.matchAll(/([\d.]+)([KMGT]?B)\/([\d.]+)([KMGT]?B)/g)].pop();
  const speed = [...text.matchAll(/([\d.]+)([KMGT]?B)ps/g)].pop();
  if (!percent && !size) return null;
  return {
    stage,
    pct: percent ? Number(percent[1]) : null,
    done: size ? toBytes(size[1], size[2]) : null,
    total: size ? toBytes(size[3], size[4]) : null,
    speed: speed ? toBytes(speed[1], speed[2]) : null,
  };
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
    // mimeType and codecs may sit on the AdaptationSet itself, on its
    // representations, or both: read the set's own attributes together with
    // the body, or a wvtt set declared only on the set looks like nothing.
    const setMime = (setAttrs.mimeType || '').toLowerCase();
    const setCodecs = (setAttrs.codecs || '').toLowerCase();
    if (!kind) {
      if (setMime.startsWith('audio/') || /mimeType="audio|codecs="(mp4a|opus|ac-3|ec-3|vorbis)/i.test(body)) kind = 'audio';
      else if (/^(stpp|wvtt)/.test(setCodecs)
        || setMime.startsWith('text/') || setMime === 'application/ttml+xml'
        || /mimeType="(text\/|application\/ttml|application\/mp4)[^"]*"[^>]*codecs="(stpp|wvtt)/i.test(body)
        || /mimeType="text\//i.test(body)
        || /codecs="(stpp|wvtt)/i.test(body)
        || /<Role[^>]*value="(subtitle|caption|forced-subtitle)"/i.test(body)
        || /<ContentComponent[^>]*contentType="text"/i.test(body)) kind = 'text';
      else if (setMime.startsWith('video/') || /height=|<Representation[^>]*width=/.test(body)) kind = 'video';
    }
    if (kind === 'video' || (!kind && /<Representation[^>]*height=/.test(body))) {
      for (const rep of body.matchAll(/<Representation\b([^>]*)\/?>/g)) {
        const a = attributes(rep[1]);
        const height = Number(a.height || 0);
        const bandwidth = Number(a.bandwidth || 0);
        if (height) qualities.push({ label: `${height}p`, id: a.id || '', height, bandwidth });
      }
    } else if (kind === 'audio' || setMime.startsWith('audio/') || /mimeType="audio/.test(body)) {
      // A Label names the track in words ("English", "Irish"); the language
      // code alone is not much use to a person picking one.
      const audioLabel = ((body.match(/<Label[^>]*>([^<]*)<\/Label>/i) || [])[1] || '').trim();
      for (const rep of body.matchAll(/<Representation\b([^>]*)\/?>/g)) {
        const a = attributes(rep[1]);
        const label = audioLabel ? (lang ? `${audioLabel} (${lang})` : audioLabel) : (lang || 'audio');
        audio.push({ label, id: a.id || '', lang });
      }
      if (!audio.length) audio.push({ label: audioLabel || lang || 'audio', id: '', lang });
    } else if (kind === 'text'
      || /mimeType="(text\/|application\/ttml)/i.test(body)
      || /codecs="(stpp|wvtt)/i.test(body)
      || /<Role[^>]*value="(subtitle|caption|forced-subtitle)"/i.test(body)) {
      // DASH names the language on the set or on a Label element, and every
      // representation is its own track with its own id and template.
      const labelLang = (body.match(/<Label[^>]*lang="([^"]*)"/i) || [])[1] || '';
      const labelText = ((body.match(/<Label[^>]*>([^<]*)<\/Label>/i) || [])[1] || '').trim();
      const trackLang = lang || labelLang || '';
      const baseName = (setAttrs.label || labelText || trackLang || 'captions').trim();
      const formatOf = (codecs, mime) => {
        const text = `${codecs || ''} ${mime || ''}`.toLowerCase();
        if (/wvtt/.test(text)) return 'wvtt';
        if (/stpp|ttml/.test(text)) return 'ttml';
        if (/text\/vtt/.test(text)) return 'vtt';
        return '';
      };
      const reps = [...body.matchAll(/<Representation\b([^>]*)\/?>/g)];
      if (!reps.length) {
        const format = formatOf(setAttrs.codecs, setAttrs.mimeType);
        subs.push({ label: format ? `${baseName} (${format})` : baseName, id: setAttrs.id || '', lang: trackLang, name: baseName, uri: '', format: 'dash' });
      }
      for (const rep of reps) {
        const a = attributes(rep[1]);
        const format = formatOf(a.codecs || setAttrs.codecs, a.mimeType || setAttrs.mimeType);
        subs.push({
          label: format ? `${baseName} (${format})` : baseName,
          id: a.id || setAttrs.id || '',
          lang: trackLang,
          name: baseName,
          uri: '',
          format: 'dash',
        });
      }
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
  const subtitleGroups = new Set();
  let embeddedCaptions = '';
  for (const match of text.matchAll(/#EXT-X-MEDIA:([^\n]+)/g)) {
    const a = attributes(match[1]);
    const type = (a.TYPE || '').toUpperCase();
    if (type === 'AUDIO') {
      const name = a.NAME || a.LANGUAGE || 'audio';
      const group = a['GROUP-ID'] || '';
      audio.push({ label: group ? `${name} (${group})` : name, id: group, lang: a.LANGUAGE || '' });
    }
    // Subtitles are declared as their own rendition: the URI is the playlist
    // that holds them, and the language or the name is what the person sees.
    if (type === 'SUBTITLES') {
      const group = a['GROUP-ID'] || '';
      if (group) subtitleGroups.add(group);
      subs.push({
        label: a.LANGUAGE || a.NAME || 'captions',
        id: group,
        lang: a.LANGUAGE || '',
        uri: a.URI || '',
        name: a.NAME || '',
        format: 'hls',
      });
    }
    // Closed captions live inside the video stream, not in a separate track.
    if (type === 'CLOSED-CAPTIONS' && !embeddedCaptions) {
      embeddedCaptions = a.INSTREAM-ID || a.NAME || 'CC';
    }
  }
  // A variant can reference a subtitle group without the group being declared
  // here; that is still a subtitle signal and is worth naming.
  const referencedGroups = new Set();
  for (const match of text.matchAll(/#EXT-X-STREAM-INF:([^\n]+)/g)) {
    const a = attributes(match[1]);
    if (a.SUBTITLES) for (const group of a.SUBTITLES.split(',')) referencedGroups.add(group.trim());
  }
  const undeclaredGroups = [...referencedGroups].filter((group) => group && !subtitleGroups.has(group));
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
    subsNote: subs.length
      ? ''
      : embeddedCaptions
        ? `The video stream carries closed captions (${embeddedCaptions}); they are not a separate track.`
        : undeclaredGroups.length
          ? `The variants point at a subtitle group (${undeclaredGroups.join(', ')}) that this manifest does not declare.`
          : '',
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
  s.subsNote = parsed.subsNote || '';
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
  if (s.key) {
    args.push('--key', s.key);
    // Decryption needs the vendored mp4decrypt decoded and on PATH before
    // the tool starts; without this it exits with "mp4decrypt not found".
    try { args.push('--decryption-binary-path', ensureMp4decrypt()); } catch { /* PATH copy may still serve */ }
  }
  const audio = s.audio[s.selectedAudio];
  // This build of N_m3u8DL-RE has no --audio-language; audio is chosen with
  // -sa, the same way video and subtitles are. Passing the other spelling
  // made it print its usage and exit without downloading anything.
  if (audio && audio.lang) args.push('-sa', `lang=${audio.lang}`);
  const sub = s.selectedSubs === null ? null : s.subs[s.selectedSubs];
  args.push('--sub-format', 'SRT');
  // For DASH the subtitle is muxed here after the download, so the tool is
  // told to skip its own subtitle handling.
  const skipSub = !sub || sub.format === 'dash';
  args.push('-M', `format=mp4:skip_sub=${skipSub}`);
  // Segments are fetched in parallel: the tool's default is one at a time,
  // which leaves the runner's bandwidth unused.
  args.push('--thread-count', String(threadCount));
  const quality = s.qualities[s.selectedQuality];
  if (quality && quality.height) args.push('-sv', `res=${quality.height}`);
  // A DASH subtitle is not fetched by the downloader: its fragments are read
  // and muxed here, so the download keeps skip_sub=true and no -ss is passed.
  if (sub && sub.format !== 'dash') {
    if (sub.lang) args.push('-ss', `lang=${sub.lang}`);
    else if (sub.id) args.push('-ss', `id=${sub.id}`);
  }
  return { args, name };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// How many bytes the downloader has written so far, counted on disk. This is
// the fallback when its own byte count cannot be read off the screen, and it
// is just as real: it is what has actually arrived.
function bytesOnDisk(dir) {
  let total = 0;
  const walk = (path) => {
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = `${path}/${entry.name}`;
      try {
        if (entry.isDirectory()) walk(full);
        else total += statSync(full).size;
      } catch {
        // a file being written right now can vanish between readdir and stat
      }
    }
  };
  walk(dir);
  return total;
}

export function runDownload(s, workdir, onProgress) {
  mkdirSync(workdir, { recursive: true });
  const { args } = buildArgs(s);
  // A terminal is what makes the tool draw its progress at all, and stty sets
  // that terminal's width so the status line stays on one row.
  const command = `stty cols 200 rows 50; exec ${['N_m3u8DL-RE', ...args].map(shellQuote).join(' ')}`;
  return new Promise((resolve) => {
    const child = spawn('script', ['-qec', command, '/dev/null'], { cwd: workdir, env: { ...process.env } });
    const screen = createScreen();
    let tail = '';
    let lastStatus = '';
    let lastSample = { at: Date.now(), bytes: 0 };
    const push = (chunk) => {
      const text = chunk.toString();
      screen.feed(text);
      tail = (tail + text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')).slice(-1600);
      const status = readStatus(screen.text());
      if (!status) return;
      const onDisk = bytesOnDisk(workdir);
      const now = Date.now();
      const elapsed = (now - lastSample.at) / 1000;
      if (elapsed >= 1) {
        if (!status.speed) status.speed = Math.max(0, Math.round((onDisk - lastSample.bytes) / elapsed));
        lastSample = { at: now, bytes: onDisk };
      }
      if (!status.done) {
        status.done = onDisk;
        if (status.pct > 0) status.total = Math.round((onDisk * 100) / status.pct);
      }
      const stamp = [status.stage, status.pct, status.done, status.total, status.speed].join('|');
      if (stamp === lastStatus) return;
      lastStatus = stamp;
      onProgress(status);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('close', (code) => {
      const file = newestFile(workdir);
      resolve({ code, file, tail, screen: screen.text() });
    });
    child.on('error', (error) => resolve({ code: -1, file: null, tail: String(error.message || error), screen: '' }));
  });
}

export { progressText, screenFor, session };
