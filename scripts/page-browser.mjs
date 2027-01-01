#!/usr/bin/env node
// Opens one page in a real browser and reports what a browser gets.
//
// It waits for a Cloudflare-style interstitial to settle before deciding, and
// it never prints the cookie. It downloads nothing beyond the page itself.
//
// Environment:
//   TARGET_URL        the page to open (required)
//   SESSION_COOKIES   cookie header value, from a GitHub secret (optional)
//   SHOT_PATH         where to write the screenshot (default page-check.png)

import { chromium } from 'playwright';
import { appendFileSync } from 'node:fs';

const url = String(process.env.TARGET_URL || '').trim();
const rawCookie = String(process.env.SESSION_COOKIES || '').trim();
const shotPath = process.env.SHOT_PATH || 'page-check.png';

if (!url || !/^https?:\/\//i.test(url)) {
  console.log(`No usable http(s) URL was given: ${url || '(empty)'}`);
  process.exit(1);
}

function cookieHeader(value) {
  if (!value) return '';
  const text = value.replace(/^cookie:\s*/i, '').replace(/\s*\n\s*/g, ' ').trim();
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
      const pairs = list.filter((item) => item && item.name).map((item) => `${item.name}=${item.value}`);
      if (pairs.length) return pairs.join('; ');
    } catch {
      // not JSON; fall through and use it as a header value
    }
  }
  return text;
}

const header = cookieHeader(rawCookie);
const proxyUrl = String(process.env.WEBSHARE_PROXY || '').trim();
let proxyOption;
if (proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    proxyOption = {
      server: `${parsed.protocol}//${parsed.host}`,
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    };
  } catch { proxyOption = undefined; }
}
lines.push(`Proxy: ${proxyOption ? 'yes, browser goes through it' : 'no proxy supplied'}`);
const lines = ['Page check (browser)', ''];
lines.push(`URL asked for: ${url}`);
try {
  const encoded = new URL(url).href;
  if (encoded !== url) lines.push(`URL as sent (encoded): ${encoded}`);
} catch {
  lines.push('URL as sent (encoded): the address could not be parsed');
}
lines.push(`Cookie sent: ${header ? 'yes' : 'no cookie was supplied'}`);

const started = Date.now();
let status = null;
let navigationError = null;
let browser = null;
let context = null;

try {
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ...(header ? { extraHTTPHeaders: { cookie: header } } : {}),
    ...(proxyOption ? { proxy: proxyOption } : {}),
  });
  const page = await context.newPage();
  page.on('response', (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) status = response.status();
  });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (cause) {
    navigationError = String((cause && cause.message) || cause).split('\n')[0];
  }

  // A challenge settles or it does not: give it up to about 30 seconds, and
  // stop early once the page has clearly become something else.
  let waited = 0;
  let lastTitle = '';
  let settled = false;
  while (waited < 30000) {
    await page.waitForTimeout(2000);
    waited += 2000;
    const state = await page.evaluate(() => ({
      title: document.title || '',
      text: document.body ? document.body.innerText.length : 0,
    })).catch(() => ({ title: '', text: 0 }));
    const challenging = /just a moment|attention required|checking your browser|verifying you are human/i.test(state.title);
    if (!challenging && state.text > 400) {
      settled = true;
      break;
    }
    if (state.title === lastTitle && waited >= 12000 && !challenging) break;
    lastTitle = state.title;
  }

  const info = await page.evaluate(() => ({
    title: document.title || '(no title)',
    href: location.href,
    textLength: document.body ? document.body.innerText.length : 0,
    headings: [...document.querySelectorAll('h1, h2, h3')]
      .filter((element) => element.offsetParent !== null)
      .map((element) => (element.innerText || '').trim().replace(/\s+/g, ' '))
      .filter(Boolean)
      .slice(0, 6),
    challengeMarkers: /just a moment|attention required|checking your browser|verifying you are human/i.test(document.title)
      || Boolean(document.querySelector('#challenge-form, .cf-challenge, #cf-challenge-running')),
  })).catch(() => ({ title: '(could not read the page)', href: page.url(), textLength: 0, headings: [], challengeMarkers: false }));

  await page.screenshot({ path: shotPath, fullPage: false }).catch(() => null);

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  lines.push(`HTTP status of the page request: ${status === null ? 'no response was recorded' : status}`);
  lines.push(`Final URL: ${info.href}`);
  lines.push(`Title: ${info.title}`);
  lines.push(`Challenge still showing: ${info.challengeMarkers ? 'yes' : 'no'}`);
  lines.push(`Real content loaded: ${info.challengeMarkers ? 'no - the challenge never cleared' : (settled ? 'yes' : `unclear - ${info.textLength} characters of visible text`)}`);
  lines.push(`Visible headings: ${info.headings.length ? info.headings.join(' | ') : '(none found)'}`);
  lines.push(`Visible text: ${info.textLength} characters`);
  lines.push(`Waited for the page: ${Math.round(waited / 1000)}s, total ${seconds}s`);
  if (navigationError) lines.push(`Navigation note: ${navigationError}`);
  lines.push(`Screenshot: ${shotPath}`);
} catch (cause) {
  lines.push(`The browser could not complete the check: ${String((cause && cause.message) || cause).split('\n')[0]}`);
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
}

const report = lines.join('\n');
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${lines[3]}\n\n\`\`\`\n${report}\n\`\`\`\n`);
}
