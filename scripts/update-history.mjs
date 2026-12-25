#!/usr/bin/env node
/**
 * Append artifacts/result.json to docs/data/history.json (keeps the 1000 most recent runs).
 * If the result file is missing (script crash), records a red entry instead.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const RESULT_FILE = process.env.RESULT_FILE || 'artifacts/result.json';
const HISTORY_FILE = process.env.HISTORY_FILE || 'docs/data/history.json';
const MAX_RUNS = 1000;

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

let result;
try {
  result = JSON.parse(await fs.readFile(RESULT_FILE, 'utf8'));
} catch {
  const now = new Date();
  result = {
    timestampUtc: now.toISOString(),
    timestampVn: vnTimestamp(now),
    status: 'red',
    launchSeconds: null,
    deleteSeconds: null,
    appUrl: null,
    appHttpStatus: null,
    summary: 'Drupal Forge lỗi — health check script did not produce a result',
    error: 'Health check script crashed or produced no result file',
    failedStep: 'script',
    runUrl: runUrl(),
  };
}

const entry = {
  timestampUtc: result.timestampUtc,
  timestampVn: result.timestampVn,
  status: ['green', 'yellow', 'red'].includes(result.status) ? result.status : 'red',
  launchSeconds: typeof result.launchSeconds === 'number' ? result.launchSeconds : null,
  deleteSeconds: typeof result.deleteSeconds === 'number' ? result.deleteSeconds : null,
  appUrl: result.appUrl ?? null,
  appHttpStatus: result.appHttpStatus ?? null,
  summary: result.summary ?? '',
  error: result.error ?? null,
  runUrl: result.runUrl ?? runUrl(),
};
if (result.failedStep) entry.failedStep = result.failedStep;

let history = [];
try {
  const parsed = JSON.parse(await fs.readFile(HISTORY_FILE, 'utf8'));
  history = Array.isArray(parsed) ? parsed : Array.isArray(parsed.runs) ? parsed.runs : [];
} catch {
  history = [];
}

// Avoid duplicate entries if a step is re-run for the same workflow run.
if (entry.runUrl) history = history.filter((h) => h.runUrl !== entry.runUrl);
history.push(entry);
history.sort((a, b) => Date.parse(a.timestampUtc) - Date.parse(b.timestampUtc));
if (history.length > MAX_RUNS) history = history.slice(history.length - MAX_RUNS);

await fs.mkdir(path.dirname(HISTORY_FILE), { recursive: true });
await fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2) + '\n');
console.log('History updated: ' + history.length + ' runs; latest = ' + entry.status + ' @ ' + entry.timestampVn);

if (process.env.GITHUB_OUTPUT) {
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'status=' + entry.status + '\n');
}
