#!/usr/bin/env node
/**
 * Drupal Forge Express Launch health check.
 *
 * 1. Open https://www.drupalforge.org/ (HTTP 200). Delete a leftover instance first if one is shown.
 * 2. Solve the Math CAPTCHA, click Express Launch, time until the Application URL panel appears.
 * 3. Open the Application URL in a new tab, verify it renders, close the tab.
 * 4. Click DELETE (+ Yes), time until the Math CAPTCHA widget is back.
 *
 * Writes artifacts/result.json. On red, also writes artifacts/failure.png.
 * Posts to Slack only when the status is red AND SLACK_DF_HEALTHCHECK_WEBHOOK_URL is set
 * AND SEND_SLACK is not "0".
 *
 * Exit code 0 whenever a result was written (the workflow decides the job outcome after
 * committing history). Exit code 2 means the script itself crashed before writing a result.
 */
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const SITE_URL = process.env.SITE_URL || 'https://www.drupalforge.org/';
const STATUS_PAGE_URL = process.env.STATUS_PAGE_URL || 'https://devpanel.github.io/drupal-forge-monitoring/';
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || 'artifacts';
const RESULT_FILE = path.join(ARTIFACT_DIR, 'result.json');
const SCREENSHOT_FILE = path.join(ARTIFACT_DIR, 'failure.png');

const NAV_TIMEOUT = 60_000;
const LAUNCH_TIMEOUT = 90_000; // >= 10 s is already red; this only bounds the wait
const DELETE_TIMEOUT = 90_000;
const APP_TIMEOUT = 60_000;
const YELLOW_S = 5.0;
const RED_S = 10.0;

const CARD = '.drupal-container';

class StepError extends Error {
  constructor(step, message, extra = {}) {
    super(message);
    this.step = step;
    this.httpStatus = extra.httpStatus ?? null;
  }
}

const round2 = (ms) => Math.round(ms / 10) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (e) => String(e && e.message ? e.message : e).split('\n')[0];

function vnTimestamp(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Saigon',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const g = (t) => parts.find((p) => p.type === t)?.value;
  return g('year') + '-' + g('month') + '-' + g('day') + ' ' + g('hour') + ':' + g('minute') + ' UTC+7';
}

function runUrl() {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  if (GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID) {
    return GITHUB_SERVER_URL + '/' + GITHUB_REPOSITORY + '/actions/runs/' + GITHUB_RUN_ID;
  }
  return null;
}

/** Parse labels like "Math question (2 + 10 =)". Supports +, -, *, x, ×, /, ÷. */
export function solveMathCaptcha(label) {
  const text = String(label || '').replace(/\u2212/g, '-');
  const m = text.match(/(-?\d+)\s*([+\-*x×/÷])\s*(-?\d+)/);
  if (!m) throw new StepError('captcha', 'Could not parse Math CAPTCHA label: "' + text.trim() + '"');
  const a = Number(m[1]);
  const b = Number(m[3]);
  switch (m[2]) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': case 'x': case '×': return a * b;
    case '/': case '÷': return b === 0 ? NaN : a / b;
    default: throw new StepError('captcha', 'Unsupported CAPTCHA operator "' + m[2] + '"');
  }
}

async function isVisible(locator) {
  try {
    return (await locator.count()) > 0 && (await locator.first().isVisible());
  } catch {
    return false;
  }
}

/** 'captcha' (ready to launch), 'instance' (an app is shown), or 'unknown'. */
async function cardState(page) {
  const card = page.locator(CARD).first();
  const captcha = card.locator('#edit-captcha-response');
  const launch = card.locator('input[value="Express Launch"]');
  const del = card.locator('#btn-delete-app');
  const appLink = card.locator('.info-item a[href*="drupalforge.app"]');
  if ((await isVisible(captcha)) && (await isVisible(launch))) return 'captcha';
  if ((await isVisible(del)) || (await appLink.count()) > 0) return 'instance';
  return 'unknown';
}

async function waitForCardState(page, wanted, timeout) {
  const deadline = Date.now() + timeout;
  let state = await cardState(page);
  while (state !== wanted && Date.now() < deadline) {
    await sleep(150);
    state = await cardState(page);
  }
  return state;
}

async function visibleErrorText(page) {
  try {
    const texts = await page
      .locator('.drupal-container .api-error, .messages--error, .alert-danger, [role="alert"]')
      .allInnerTexts();
    const t = texts.map((s) => s.trim()).filter(Boolean).join(' | ');
    return t ? t.slice(0, 300) : null;
  } catch {
    return null;
  }
}

/** Click DELETE, confirm with Yes if the popover appears, wait for the CAPTCHA to return. */
async function deleteInstance(page) {
  const card = page.locator(CARD).first();
  const del = card.locator('#btn-delete-app');
  await del.waitFor({ state: 'visible', timeout: 15_000 });
  const t0 = Date.now();
  await del.click();

  const yes = page.locator('#btn-pop-confirm');
  let yesClickedAt = 0;
  let yesRetried = false;
  try {
    await yes.waitFor({ state: 'visible', timeout: 5_000 });
    // The popover fades in; a click during the animation is ignored, so wait until it is shown.
    await page.locator('.popover.show #btn-pop-confirm, #btn-pop-confirm').first().waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {});
    await sleep(700);
    await yes.click();
    yesClickedAt = Date.now();
  } catch {
    // No confirmation popover; keep waiting for the reset.
  }

  const deadline = t0 + DELETE_TIMEOUT;
  for (;;) {
    if ((await cardState(page)) === 'captcha') return round2(Date.now() - t0);
    // If the confirmation popover is still open shortly after Yes, the click was ignored; click again.
    if (yesClickedAt && !yesRetried && Date.now() - yesClickedAt > 1500 && (await yes.isVisible().catch(() => false))) {
      yesRetried = true;
      await yes.click({ force: true }).catch(() => {});
    }
    if (Date.now() > deadline) {
      const err = await visibleErrorText(page);
      throw new StepError(
        'delete',
        'DELETE did not reset the Drupal CMS card to the Math CAPTCHA within ' + DELETE_TIMEOUT / 1000 + 's' + (err ? ': ' + err : ''),
      );
    }
    await sleep(100);
  }
}

async function verifyApp(context, appUrl) {
  const tab = await context.newPage();
  try {
    let resp;
    try {
      resp = await tab.goto(appUrl, { waitUntil: 'load', timeout: APP_TIMEOUT });
    } catch (e) {
      throw new StepError('app', 'Application URL failed to load: ' + firstLine(e));
    }
    const status = resp ? resp.status() : null;
    if (!resp || status !== 200) {
      throw new StepError('app', 'Application URL returned HTTP ' + (status ?? 'no response'), { httpStatus: status });
    }
    const finalUrl = tab.url();
    const title = await tab.title();
    const body = await tab.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    const errorPatterns = [
      /unexpected error/i,
      /internal server error/i,
      /bad gateway/i,
      /service unavailable/i,
      /site is under maintenance/i,
      /database connection/i,
    ];
    const hit = errorPatterns.find((re) => re.test(title) || re.test(body.slice(0, 3000)));
    if (hit) {
      throw new StepError('app', 'Application page shows an error (' + hit + '): "' + title + '"', { httpStatus: status });
    }
    const generator = await tab.locator('meta[name="Generator"][content*="Drupal" i]').count();
    const looksLikeDrupal = /drupal/i.test(title) || generator > 0 || /install\.php/.test(finalUrl);
    if (!looksLikeDrupal || body.trim().length < 20) {
      throw new StepError(
        'app',
        'Application page did not render a Drupal CMS page (title "' + title + '", final URL ' + finalUrl + ')',
        { httpStatus: status },
      );
    }
    return { status, finalUrl, title };
  } finally {
    await tab.close().catch(() => {});
  }
}

function classify(result) {
  if (result.error) return 'red';
  const times = [result.launchSeconds, result.deleteSeconds];
  if (times.some((t) => typeof t !== 'number')) return 'red';
  if (times.some((t) => t >= RED_S)) return 'red';
  if (times.some((t) => t > YELLOW_S)) return 'yellow';
  return 'green';
}

async function run() {
  const started = new Date();
  const result = {
    timestampUtc: started.toISOString(),
    timestampVn: vnTimestamp(started),
    status: 'red',
    launchSeconds: null,
    deleteSeconds: null,
    appUrl: null,
    appHttpStatus: null,
    summary: '',
    error: null,
    failedStep: null,
    siteHttpStatus: null,
    leftoverCleaned: false,
    runUrl: runUrl(),
  };

  let browser;
  let page;
  let instanceCreated = false;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, locale: 'en-US' });
    page = await context.newPage();
    page.setDefaultTimeout(30_000);

    // Step 1: open Drupal Forge.
    let resp;
    try {
      resp = await page.goto(SITE_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    } catch (e) {
      throw new StepError('open', 'Drupal Forge failed to load: ' + firstLine(e));
    }
    result.siteHttpStatus = resp ? resp.status() : null;
    if (!resp || resp.status() !== 200) {
      throw new StepError('open', 'Drupal Forge returned HTTP ' + (resp ? resp.status() : 'no response'), {
        httpStatus: result.siteHttpStatus,
      });
    }
    try {
      await page.locator(CARD).first().waitFor({ state: 'visible', timeout: 30_000 });
    } catch {
      throw new StepError('open', 'Drupal CMS card (.drupal-container) did not appear on the Drupal Forge homepage');
    }

    let state = 'unknown';
    const settleDeadline = Date.now() + 20_000;
    while (Date.now() < settleDeadline) {
      state = await cardState(page);
      if (state !== 'unknown') break;
      await sleep(200);
    }
    if (state === 'instance') {
      // Leftover instance: delete it (not timed) so the check starts from the Math CAPTCHA.
      result.leftoverCleaned = true;
      try {
        await deleteInstance(page);
      } catch (e) {
        throw new StepError('cleanup', 'Leftover instance on the Drupal CMS card could not be deleted: ' + e.message);
      }
      state = await waitForCardState(page, 'captcha', 10_000);
    }
    if (state !== 'captcha') {
      throw new StepError('open', 'Math CAPTCHA widget not found on the Drupal CMS card (state: ' + state + ')');
    }

    // Step 2: solve the CAPTCHA and time Express Launch.
    const card = page.locator(CARD).first();
    // The hidden client IP is filled by page JS; submitting before that fails with "ClientIP should not be empty".
    const ipDeadline = Date.now() + 15_000;
    while (Date.now() < ipDeadline) {
      const ip = await card.locator('input[name="ip"]').inputValue().catch(() => '');
      if (ip && ip.trim()) break;
      await sleep(200);
    }

    const label = await card.locator('label[for="edit-captcha-response"]').innerText().catch(() => '');
    const answer = solveMathCaptcha(label);
    if (!Number.isFinite(answer)) {
      throw new StepError('captcha', 'Math CAPTCHA answer is not a finite number (label "' + label + '")');
    }
    await card.locator('#edit-captcha-response').fill(String(answer));

    const launchBtn = card.locator('input[value="Express Launch"]');
    const appLink = card.locator('.info-item a[href*="drupalforge.app"]');
    const tLaunch = Date.now();
    await launchBtn.click();
    const launchDeadline = tLaunch + LAUNCH_TIMEOUT;
    for (;;) {
      if ((await appLink.count()) > 0) {
        const txt = await card.innerText().catch(() => '');
        if (/Application URL/i.test(txt)) break;
      }
      if (Date.now() > launchDeadline) {
        const err = await visibleErrorText(page);
        const stillCaptcha = (await cardState(page)) === 'captcha';
        throw new StepError(
          'launch',
          'Application URL panel did not appear within ' + LAUNCH_TIMEOUT / 1000 + 's after Express Launch' +
            (stillCaptcha ? ' (CAPTCHA form still shown; the answer may have been rejected)' : '') +
            (err ? ': ' + err : ''),
        );
      }
      await sleep(100);
    }
    instanceCreated = true;
    result.launchSeconds = round2(Date.now() - tLaunch);
    const href = await appLink.first().getAttribute('href');
    if (!href || !/^https:\/\/[^/]+\.drupalforge\.app(\/|$)/.test(href)) {
      throw new StepError('launch', 'Application URL is missing or unexpected: ' + href);
    }
    result.appUrl = href;

    // Step 3: verify the Application URL in a new tab.
    const app = await verifyApp(context, href);
    result.appHttpStatus = app.status;
    await page.bringToFront();

    // Step 4: DELETE and time the reset.
    result.deleteSeconds = await deleteInstance(page);
    instanceCreated = false;
  } catch (e) {
    result.failedStep = e instanceof StepError ? e.step : 'unexpected';
    result.error = String(e && e.message ? e.message : e).slice(0, 500);
    if (e instanceof StepError && e.httpStatus != null && e.step === 'app') result.appHttpStatus = e.httpStatus;
    if (instanceCreated && page) {
      try {
        if ((await cardState(page)) === 'instance') await deleteInstance(page);
      } catch {}
    }
  }

  result.status = classify(result);
  if (result.status === 'red' && !result.error) {
    const slow = [];
    if (result.launchSeconds >= RED_S) slow.push('Launch ' + result.launchSeconds.toFixed(2) + 's');
    if (result.deleteSeconds >= RED_S) slow.push('Delete ' + result.deleteSeconds.toFixed(2) + 's');
    result.failedStep = 'slow';
    result.error = 'Processing time >= 10s: ' + slow.join(', ');
  }

  const fmt = (t) => (typeof t === 'number' ? t.toFixed(2) + 's' : 'n/a');
  if (result.status === 'green') {
    result.summary = 'Drupal Forge OK — Launch ' + fmt(result.launchSeconds) + ', Delete ' + fmt(result.deleteSeconds) + ', App hoạt động bình thường';
  } else if (result.status === 'yellow') {
    result.summary = 'Drupal Forge cảnh báo chậm — Launch ' + fmt(result.launchSeconds) + ', Delete ' + fmt(result.deleteSeconds) + ', App hoạt động bình thường';
  } else {
    result.summary = 'Drupal Forge lỗi (' + result.failedStep + ') — ' + result.error + ' — Launch ' + fmt(result.launchSeconds) + ', Delete ' + fmt(result.deleteSeconds);
  }

  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  await fs.rm(SCREENSHOT_FILE, { force: true });
  if (result.status === 'red' && page) {
    try {
      await page.screenshot({ path: SCREENSHOT_FILE, fullPage: false });
    } catch {}
  }
  if (browser) await browser.close().catch(() => {});

  await fs.writeFile(RESULT_FILE, JSON.stringify(result, null, 2) + '\n');
  return result;
}

async function notifySlack(result) {
  const webhook = process.env.SLACK_DF_HEALTHCHECK_WEBHOOK_URL;
  if (!webhook) {
    console.log('Slack webhook not configured; skipping alert.');
    return;
  }
  const fmt = (t) => (typeof t === 'number' ? t.toFixed(2) + 's' : 'n/a');
  const lines = [
    '*Failed step:* ' + (result.failedStep || 'unknown'),
    '*Error:* ' + (result.error || 'n/a'),
    '*Site HTTP status:* ' + (result.siteHttpStatus ?? 'n/a'),
    '*Application URL:* ' + (result.appUrl || 'not created'),
    '*App HTTP status:* ' + (result.appHttpStatus ?? 'n/a'),
    '*Launch:* ' + fmt(result.launchSeconds) + '    *Delete:* ' + fmt(result.deleteSeconds),
    '*Time:* ' + result.timestampVn,
  ];
  if (result.runUrl) lines.push('<' + result.runUrl + '|GitHub Actions run>');
  lines.push('<' + STATUS_PAGE_URL + '|Status page>');

  const payload = {
    text: '[GitHub Actions] 🔴 Drupal Forge health check failed — ' + (result.failedStep || 'unknown'),
    attachments: [
      {
        color: '#e01e5a',
        title: '[GitHub Actions] Drupal Forge Express Launch — RED',
        text: lines.join('\n'),
        footer: 'devpanel/drupal-forge-monitoring',
        ts: Math.floor(Date.parse(result.timestampUtc) / 1000),
      },
    ],
  };
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    console.log('Slack alert request finished: HTTP ' + res.status);
  } catch (e) {
    console.log('Slack alert failed: ' + firstLine(e));
  }
}

async function main() {
  const result = await run();
  console.log('[' + result.status.toUpperCase() + '] ' + result.summary + ' (' + result.timestampVn + ')');
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'red' && process.env.SEND_SLACK !== '0') {
    await notifySlack(result);
  }
}

main().catch((e) => {
  console.error('Health check crashed:', e);
  process.exit(2);
});
