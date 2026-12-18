#!/usr/bin/env node
/**
 * Posts a failed pipeline run to the Teams Pipelines channel (EasyLife365/Operations#538).
 *
 * Run by .github/workflows/notify_failure.yml, which a repository's pipeline-alert.yml calls on
 * workflow_run. Reads the failed run, its failed jobs and their failure annotations from the GitHub
 * API, builds the card (lib/pipeline-alert.mjs) and posts it to the Teams Workflows webhook.
 *
 * Environment:
 *   GH_TOKEN            a token with actions:read and checks:read on the repository
 *   GITHUB_API_URL      default https://api.github.com
 *   REPOSITORY          owner/name of the failed run
 *   RUN_ID              the failed run's id
 *   RUN_ATTEMPT         the failed attempt (default: the run's latest)
 *   TEAMS_WEBHOOK_URL   the webhook; required unless --dry-run
 *
 * --dry-run prints the message instead of posting it.
 *
 * Exits non-zero when the webhook is missing or Teams refuses the post: the decision on #538 is that
 * a refused alert fails its run loudly, so GitHub's own failure mail is the fallback. Teams answers
 * 202 before its flow runs, so a post the flow then drops is not seen here.
 */

import { appendFileSync } from 'node:fs';
import { buildCard, escapeCommandData, MAX_JOBS, postWithRetry, shouldAlert, toWebhookMessage, webhookProblem } from './lib/pipeline-alert.mjs';

const dryRun = process.argv.includes('--dry-run');
const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const token = process.env.GH_TOKEN;
const repository = process.env.REPOSITORY;
const runId = process.env.RUN_ID;
const webhook = process.env.TEAMS_WEBHOOK_URL;

/** The run whose failure is being reported, so the reader of GitHub's failure mail can find it. */
const lostRun = () => `run ${runId} in ${repository} (${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repository}/actions/runs/${runId})`;

function fail(message) {
  console.log(`::error title=Pipeline alert not sent::${escapeCommandData(message)}`);
  process.exit(1);
}

function warn(message) {
  console.log(`::warning::${escapeCommandData(message)}`);
}

if (!token) fail('GH_TOKEN is not set.');
if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) fail(`REPOSITORY is not owner/name: "${repository}".`);
if (!/^\d+$/.test(runId ?? '')) fail(`RUN_ID is not a run id: "${runId}".`);
if (!dryRun) {
  const problem = webhookProblem(webhook);
  if (problem) {
    fail(`The TEAMS_PIPELINES_WEBHOOK_URL secret ${problem}: the failure of ${lostRun()} reached no one. Open that run, and set the organization secret to the Teams Workflows URL (access for this repository included).`);
  }
}

async function gh(path) {
  const res = await fetch(`${api}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function failedJobs(attempt) {
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const data = await gh(`/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
    jobs.push(...data.jobs);
    if (data.jobs.length < 100) break;
  }
  const failed = jobs.filter((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out');
  // Only the jobs the card shows are read further; the total still goes on the card.
  const shown = await Promise.all(
    failed.slice(0, MAX_JOBS).map(async (j) => {
      let annotations = [];
      try {
        // A job is a check run with the same id.
        annotations = await gh(`/repos/${repository}/check-runs/${j.id}/annotations?per_page=50`);
      } catch (e) {
        warn(`Could not read the annotations of "${j.name}": ${e.message}`);
      }
      const failedSteps = (j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
      if (j.conclusion === 'timed_out') failedSteps.push('timed out');
      return { name: j.name, html_url: j.html_url, failedSteps, annotations };
    }),
  );
  return { shown, total: failed.length };
}

const requestedAttempt = process.env.RUN_ATTEMPT || '';
if (requestedAttempt && !/^\d+$/.test(requestedAttempt)) fail(`RUN_ATTEMPT is not a number: "${requestedAttempt}".`);

// The attempt the event was for, not the latest: a re-run started meanwhile has no conclusion yet.
let run;
try {
  run = await gh(`/repos/${repository}/actions/runs/${runId}${requestedAttempt ? `/attempts/${requestedAttempt}` : ''}`);
} catch (e) {
  fail(`Could not read ${lostRun()}: ${e.message}. Open that run: its failure was not posted to Teams.`);
}
const attempt = requestedAttempt || run.run_attempt || 1;

if (!shouldAlert(run)) {
  // The caller filters on the same rule; this only guards a manual call.
  console.log(escapeCommandData(`Run ${runId} is ${run.event}/${run.conclusion}: no alert.`));
  process.exit(0);
}

let jobs = { shown: [], total: 0 };
let jobsUnread = false;
try {
  jobs = await failedJobs(attempt);
} catch (e) {
  jobsUnread = true;
  warn(`Could not read the jobs of ${lostRun()}, sending the alert without them: ${e.message}`);
}

const message = toWebhookMessage(buildCard(run, jobs.shown, jobs.total, jobsUnread));

if (dryRun) {
  console.log(JSON.stringify(message, null, 2));
  process.exit(0);
}

// One retry on a network error, a 429 or a 5xx; postWithRetry never repeats the URL.
const res = await postWithRetry(webhook, message);
if (!res.ok) {
  const answer = res.status === 0 ? `could not be reached (${res.detail})` : `answered ${res.status}: ${res.detail}`;
  fail(`The Teams webhook ${answer}. The failure of ${lostRun()} reached no one: open that run.`);
}

const line = escapeCommandData(`Alert for ${run.name} #${run.run_number} accepted by Teams (${jobsUnread ? 'jobs not read' : `${jobs.total} failed job(s)`}).`);
console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
