#!/usr/bin/env node
// Opens one page with a session cookie and reports what came back.
//
// It never prints the cookie, it masks it in the log, and it downloads
// nothing: one request, one report.
//
// Environment:
//   TARGET_URL        the page to open (required)
//   SESSION_COOKIES   the cookie header value, from a GitHub secret (optional)

const url = String(process.env.TARGET_URL || '').trim();
const rawCookie = String(process.env.SESSION_COOKIES || '').trim();

if (!url) {
  console.log('No URL was given. Run the workflow again and put the page address in the url input.');
  process.exit(1);
}
if (!/^https?:\/\//i.test(url)) {
  console.log(`That is not an http(s) address: ${url}`);
  process.exit(1);
}

// A cookie can arrive as a ready header ("a=1; b=2") or as the JSON export an
// extension gives you. Both are turned into a header here, and neither is ever
// printed.
function cookieHeader(value) {
  if (!value) return '';
  const text = value.replace(/^cookie:\s*/i, '').replace(/\s*\n\s*/g, ' ').trim();
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
      const pairs = list
        .filter((item) => item && item.name)
        .map((item) => `${item.name}=${item.value}`);
      if (pairs.length) return pairs.join('; ');
    } catch {
      // not JSON after all; use it as a header value below
    }
  }
  return text;
}

const header = cookieHeader(rawCookie);
const started = Date.now();

let response;
let body = '';
let error = null;
try {
  response = await fetch(url, {
    redirect: 'follow',
    headers: {
      ...(header ? { cookie: header } : {}),
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
  });
  body = await response.text();
} catch (cause) {
  error = String((cause && cause.message) || cause);
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);

function titleOf(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return '(no title)';
  return match[1].replace(/\s+/g, ' ').trim().slice(0, 200) || '(empty title)';
}

// What a login wall looks like, and what a signed-in page looks like.
const WALL_SIGNS = [
  [/type=["']password["']/i, 'a password field'],
  [/\b(sign|log)\s?in to continue\b/i, 'the words "sign in to continue"'],
  [/please (log|sign)\s?in\b/i, 'the words "please log in"'],
  [/session (has )?expired/i, 'the words "session expired"'],
  [/you must be (logged|signed) in/i, 'the words "you must be logged in"'],
  [/access denied/i, 'the words "access denied"'],
];
const IN_SIGNS = [
  [/\b(log\s?out|sign\s?out)\b/i, 'a log out link'],
  [/\/logout\b/i, 'a link to /logout'],
];
const LOGIN_PATH = /\/(login|signin|sign-in|auth|session|account\/login)\b/i;

const lines = [];
lines.push('Page check');
lines.push('');
lines.push(`URL asked for: ${url}`);
try {
  const encoded = new URL(url).href;
  if (encoded !== url) lines.push(`URL as sent (encoded): ${encoded}`);
} catch {
  lines.push('URL as sent (encoded): the address could not be parsed');
}
lines.push(`Cookie sent: ${header ? 'yes' : 'no cookie was supplied'}`);

if (error) {
  lines.push(`Request failed: ${error}`);
} else {
  const finalUrl = response.url || url;
  const wall = WALL_SIGNS.find(([pattern]) => pattern.test(body));
  const signedIn = IN_SIGNS.find(([pattern]) => pattern.test(body));
  const redirectedToLogin = LOGIN_PATH.test(new URL(finalUrl).pathname + new URL(finalUrl).search);

  // A challenge page is not the page: it decides the verdict on its own.
  const challenge = [
    [/<title[^>]*>\s*just a moment\.\.\./i, 'title "Just a moment..."'],
    [/challenge-platform|cf-chl|__cf_chl|cf_chl_opt/i, 'a Cloudflare challenge script'],
    [/attention required! \| cloudflare/i, 'the Cloudflare block page'],
    [/checking your browser/i, 'the "checking your browser" page'],
  ].find(([pattern]) => pattern.test(body));

  let verdict;
  let evidence;
  if (challenge) {
    verdict = 'a Cloudflare challenge, so the real page never loaded';
    evidence = challenge[1];
  } else if (redirectedToLogin || (wall && !signedIn)) {
    verdict = 'looks like a login wall';
    evidence = redirectedToLogin ? `the page ended up at ${finalUrl}` : wall[1];
  } else if (signedIn) {
    verdict = 'looks logged in';
    evidence = signedIn[1];
  } else if (wall) {
    verdict = 'unclear: the page has a login form and a log out link';
    evidence = wall[1];
  } else {
    verdict = 'unclear: no login wall and no log out link';
    evidence = 'nothing on the page said either way';
  }

  lines.push(`HTTP status: ${response.status} ${response.statusText || ''}`.trim());
  lines.push(`Final URL: ${finalUrl}`);
  lines.push(`Title: ${titleOf(body)}`);
  lines.push(`Verdict: ${verdict}`);
  lines.push(`Cloudflare challenge: ${challenge ? `yes, ${challenge[1]}` : 'no sign of one'}`);
  lines.push(`Evidence: ${evidence}`);
  lines.push(`Page size: ${body.length} characters, ${seconds}s, content-type ${response.headers.get('content-type') || 'unknown'}`);
  if (response.redirected) lines.push(`Redirects: yes, ${response.url !== url ? 'landed elsewhere' : 'returned to the same address'}`);
}

const report = lines.join('\n');
console.log(report);

const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(summaryPath, `## ${lines[3]}\n\n\`\`\`\n${report}\n\`\`\`\n`);
}
