// Reading a WebVTT track that is packaged inside MP4 fragments.
//
// This shape is not a playlist of .vtt files: the track is an AdaptationSet
// with mimeType="application/mp4" and codecs="wvtt", its segments are numbered
// fragments from a SegmentTemplate, and the words live in vttc boxes inside the
// fragment's mdat. ffmpeg does not recognise the muxed result well enough to
// convert it, so the boxes are read here directly.

const BOX = (buffer, start) => ({
  size: buffer.readUInt32BE(start),
  type: buffer.toString('latin1', start + 4, start + 8),
});

function boxes(buffer, from, to) {
  const out = [];
  let at = from;
  while (at + 8 <= to) {
    const size = buffer.readUInt32BE(at);
    if (size < 8 || at + size > to) break;
    out.push({ start: at, size, type: buffer.toString('latin1', at + 4, at + 8) });
    at += size;
  }
  return out;
}

function childPayload(buffer, box, wanted) {
  for (const child of boxes(buffer, box.start + 8, box.start + box.size)) {
    if (child.type === wanted) return buffer.subarray(child.start + 8, child.start + child.size);
  }
  return null;
}

// Every vttc box in a fragment, in order. The first segment is often a single
// empty vtte frame, which carries no text and is simply skipped.
export function vttcCues(fragment) {
  const found = [];
  const marker = Buffer.from('vttc', 'latin1');
  let at = fragment.indexOf(marker);
  while (at !== -1) {
    const start = at - 4;
    if (start >= 0 && start + 8 <= fragment.length) {
      const size = fragment.readUInt32BE(start);
      if (size >= 8 && start + size <= fragment.length) {
        const box = { start, size, type: 'vttc' };
        const payl = childPayload(fragment, box, 'payl');
        const sttg = childPayload(fragment, box, 'sttg');
        found.push({
          text: payl ? payl.toString('utf8').trim() : '',
          settings: sttg ? sttg.toString('utf8').trim() : '',
        });
      }
    }
    at = fragment.indexOf(marker, at + 4);
  }
  return found;
}

function templateUrl(template, base, { id, number, time, bandwidth }) {
  const filled = String(template)
    .replace(/\$RepresentationID\$/g, id)
    .replace(/\$Bandwidth\$/g, String(bandwidth || ''))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, width) => (width ? String(number).padStart(Number(width), '0') : String(number)))
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, width) => (width ? String(time).padStart(Number(width), '0') : String(time)));
  return new URL(filled, base).href;
}

function timelineOf(segmentTemplate) {
  const openTag = (segmentTemplate.match(/<SegmentTemplate\b[^>]*>/) || [])[0] || segmentTemplate;
  const timescale = Number(openTag.match(/timescale="(\d+)"/)?.[1] || 1);
  const startNumber = Number(openTag.match(/startNumber="(-?\d+)"/)?.[1] || 1);
  const timelineBlock = segmentTemplate.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/)?.[1] || '';
  const entries = [];
  let time = 0;
  for (const match of timelineBlock.matchAll(/<S\b([^>]*)\/?>/g)) {
    const attrs = match[1];
    const d = Number(attrs.match(/\bd="(\d+)"/)?.[1] || 0);
    const t = attrs.match(/\bt="(\d+)"/)?.[1];
    const r = Number(attrs.match(/\br="(-?\d+)"/)?.[1] || 0);
    if (t !== undefined) time = Number(t);
    const repeat = r >= 0 ? r : 0;
    for (let index = 0; index <= repeat; index += 1) {
      entries.push({ time, duration: d });
      time += d;
    }
  }
  return { timescale, startNumber, entries };
}

// The template and timeline for one subtitle representation of an MPD.
export function wvttTrackFromMpd(mpdText, mpdUrl, representationId) {
  for (const setMatch of mpdText.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)) {
    const setAttrs = setMatch[1];
    const body = setMatch[2];
    if (!/mimeType="application\/mp4"/i.test(setAttrs) && !/codecs="wvtt/i.test(setAttrs)) continue;
    for (const repMatch of body.matchAll(/<Representation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/g)) {
      const repAttrs = repMatch[1];
      const id = repAttrs.match(/\bid="([^"]*)"/)?.[1] || '';
      if (representationId && id !== representationId) continue;
      const inner = repMatch[2] || '';
      // The template can sit on the Representation or be inherited from the
      // set, and its SegmentTimeline is a child element, so the whole block is
      // needed, not just the opening tag.
      const blockIn = (text) => (text.match(/<SegmentTemplate\b[\s\S]*?<\/SegmentTemplate>/) || text.match(/<SegmentTemplate\b[^>]*\/>/) || [])[0] || '';
      const templateMatch = blockIn(inner) || blockIn(body);
      if (!templateMatch) continue;
      const openTag = (templateMatch.match(/<SegmentTemplate\b[^>]*>/) || [])[0] || templateMatch;
      const { timescale, startNumber, entries } = timelineOf(templateMatch);
      const media = openTag.match(/media="([^"]+)"/)?.[1] || '';
      const initialization = openTag.match(/initialization="([^"]+)"/)?.[1] || '';
      if (!media) continue;
      const baseUrl = (mpdText.match(/<BaseURL>([^<]*)<\/BaseURL>/i) || [])[1] || '';
      return {
        id,
        lang: (setAttrs.match(/lang="([^"]*)"/)?.[1]) || '',
        bandwidth: repAttrs.match(/bandwidth="(\d+)"/)?.[1] || '',
        timescale,
        startNumber,
        entries,
        mediaTemplate: media,
        initTemplate: initialization,
        base: baseUrl ? new URL(baseUrl.trim(), mpdUrl).href : mpdUrl,
      };
    }
  }
  return null;
}

async function fetchBuffer(url, timeoutMs = 15000, headers = {}) {
  // A single slow or silent segment must not hold the whole run: every fetch
  // carries its own timeout and a failed segment is simply skipped. The
  // session headers go along: subtitle fragments sit behind the same
  // Referer/User-Agent check as the video, and without them every segment
  // answers 403 and the track looks empty.
  const response = await fetch(url, { redirect: 'follow', headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${response.status} from ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

// Fetches every fragment and turns the vttc boxes into cues. Segment n starts
// where the timeline says it does; when a segment holds several vttc boxes its
// duration is split evenly between them, and a line repeated at the start of
// the next segment is dropped.
export async function readWvttTrack(track, { concurrency = 12, onProgress = null, deadline = 0, headers = {} } = {}) {
  const segments = [];
  for (let index = 0; index < track.entries.length; index += 1) {
    const entry = track.entries[index];
    const number = track.startNumber + index;
    segments.push({
      number,
      start: entry.time / track.timescale,
      duration: entry.duration / track.timescale,
      url: templateUrl(track.mediaTemplate, track.base, {
        id: track.id,
        number,
        time: entry.time,
        bandwidth: track.bandwidth,
      }),
    });
  }

  const fragments = new Array(segments.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < segments.length) {
      if (deadline && Date.now() > deadline) return;
      const index = next;
      next += 1;
      try {
        fragments[index] = await fetchBuffer(segments[index].url, 15000, headers);
      } catch {
        fragments[index] = null;
      }
      done += 1;
      if (onProgress) onProgress(done, segments.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));

  const cues = [];
  for (let index = 0; index < segments.length; index += 1) {
    const fragment = fragments[index];
    if (!fragment) continue;
    const boxesFound = vttcCues(fragment).filter((box) => box.text);
    if (!boxesFound.length) continue;
    const slice = segments[index].duration / boxesFound.length;
    boxesFound.forEach((box, position) => {
      const start = segments[index].start + position * slice;
      const end = start + slice;
      const previous = cues[cues.length - 1];
      if (previous && previous.text === box.text) return;
      cues.push({ start, end, text: box.text, settings: box.settings });
    });
  }
  return cues;
}

function timestamp(seconds) {
  const total = Math.max(0, seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  const millis = Math.round((total - Math.floor(total)) * 1000);
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}.${pad(millis, 3)}`;
}

export function cuesToVtt(cues) {
  const lines = ['WEBVTT', ''];
  for (const cue of cues) {
    lines.push(`${timestamp(cue.start)} --> ${timestamp(cue.end)}${cue.settings ? ` ${cue.settings}` : ''}`);
    lines.push(cue.text);
    lines.push('');
  }
  return lines.join('\n');
}
