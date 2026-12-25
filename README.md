# Drupal Forge Monitoring

Scheduled end-to-end health check for **Express Launch** on [drupalforge.org](https://www.drupalforge.org/), run by GitHub Actions with Playwright, plus a public status page.

**Status page:** https://devpanel.github.io/drupal-forge-monitoring/

## What each check does

1. Open `https://www.drupalforge.org/` and confirm it returns HTTP 200. If a leftover instance is already shown on the Drupal CMS card, delete it first so the check starts from the Math CAPTCHA.
2. Solve the Math CAPTCHA on the Drupal CMS card, click **Express Launch**, and time how long it takes until the panel showing **Application URL** appears.
3. Open the Application URL in a new tab and confirm it returns HTTP 200 and renders the Drupal CMS page or installer, then close that tab.
4. Click **DELETE** (and **Yes** on the Confirm Delete popup) and time how long it takes until the card resets to the Math CAPTCHA.

## Schedule

The workflow `.github/workflows/health-check.yml` runs on cron `6,36 * * * *` (minutes 06 and 36 of every hour, UTC) and can also be started manually with **Run workflow** (`workflow_dispatch`).

GitHub may delay scheduled workflows by several minutes during busy periods.

## Status tiers

| Status | Meaning |
| --- | --- |
| 🟢 green | All 4 steps succeed, and both Launch and Delete are ≤ 5.0s |
| 🟡 yellow | All 4 steps succeed, and at least one of Launch or Delete is > 5.0s and < 10.0s |
| 🔴 red | Any step fails, errors, or times out, or Launch or Delete is ≥ 10.0s |

Every run (green, yellow, and red) is appended to [`docs/data/history.json`](docs/data/history.json), which keeps the 1000 most recent runs. The status page reads that file and shows the current status, 24h and 7d uptime, average timings, the last 48 checks, a latency chart, and a recent-checks table.

Uptime counts green and yellow checks as up.

## Slack alerts

Only **red** results are posted to Slack channel `#df-healthcheck`, through an Incoming Webhook stored in the repository secret `SLACK_DF_HEALTHCHECK_WEBHOOK_URL`. Each alert is tagged `[GitHub Actions]` and uses the red attachment color `#e01e5a`. Green and yellow results are not posted.

On red, a screenshot is saved as a workflow artifact (`artifacts/failure.png`) and the workflow run is marked failed after the history has been committed.

## Run locally

```bash
npm ci
npx playwright install --with-deps chromium
SEND_SLACK=0 npm run check
```

The result is written to `artifacts/result.json`. Set `SEND_SLACK=0` to make sure a local run never posts to Slack.

## Layout

- `scripts/health-check.mjs` — Playwright check
- `scripts/update-history.mjs` — appends the result to `docs/data/history.json`
- `scripts/notify-slack.mjs` — red-only Slack alert
- `.github/workflows/health-check.yml` — schedule, commit, artifact, alert
- `docs/` — GitHub Pages status page (`main` branch, `/docs`)
