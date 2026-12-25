#!/usr/bin/env node
/**
 * Post a red alert to Slack via Incoming Webhook, tagged [GitHub Actions].
 * Does nothing unless the recorded result is red. Never prints the webhook URL.
 */
import fs from 'node:fs/promises';

const STATUS_PAGE_URL = process.env.STATUS_PAGE_URL || 'https://devpanel.github.io/drupal-forge-monitoring/';
const RESULT_FILE = process.env.RESULT_FILE || 'artifacts/result.json';

let result;
try {
  result = JSON.parse(await fs.readFile(RESULT_FILE, 'utf8'));
} catch {
  const now = new Date();
  result = {
    status: 'red',
    failedStep: 'script',
    error: 'Health check script crashed or produced no result file',
    timestampVn: new Date(now.getTime() + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC+7',
    timestampUtc: now.toISOString(),
  };
}

if (result.status !== 'red') {
  console.log('Status is ' + result.status + '; no Slack alert sent.');
  process.exit(0);
}

const webhook = process.env.SLACK_DF_HEALTHCHECK_WEBHOOK_URL;
if (!webhook) {
  console.log('SLACK_DF_HEALTHCHECK_WEBHOOK_URL is not set; cannot send alert.');
  process.exit(0);
}

const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
const runUrl = result.runUrl || (GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
  ? GITHUB_SERVER_URL + '/' + GITHUB_REPOSITORY + '/actions/runs/' + GITHUB_RUN_ID
  : null);

const fmt = (t) => (typeof t === 'number' ? t.toFixed(2) + 's' : 'n/a');
const lines = [
  '*Failed step:* ' + (result.failedStep || 'unknown'),
  '*Error:* ' + (result.error || 'n/a'),
  '*Site HTTP status:* ' + (result.siteHttpStatus ?? 'n/a'),
  '*Application URL:* ' + (result.appUrl || 'not created'),
  '*App HTTP status:* ' + (result.appHttpStatus ?? 'n/a'),
  '*Launch:* ' + fmt(result.launchSeconds) + '    *Delete:* ' + fmt(result.deleteSeconds),
  '*Time:* ' + (result.timestampVn || 'n/a'),
];
if (runUrl) lines.push('<' + runUrl + '|GitHub Actions run>');
lines.push('<' + STATUS_PAGE_URL + '|Status page>');

const payload = {
  text: '[GitHub Actions] 🔴 Drupal Forge health check failed — ' + (result.failedStep || 'unknown'),
  attachments: [
    {
      color: '#e01e5a',
      title: '[GitHub Actions] Drupal Forge Express Launch — RED',
      text: lines.join('\n'),
      footer: 'devpanel/drupal-forge-monitoring',
      ts: Math.floor(Date.parse(result.timestampUtc) / 1000) || undefined,
    },
  ],
};

try {
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  console.log('Slack alert response: HTTP ' + res.status + ' ' + body.slice(0, 40));
} catch (e) {
  console.log('Slack alert failed: ' + String(e.message).split('\n')[0]);
}
