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
 * Exits non-zero when the post fails or the webhook is missing: the decision on #538 is that a
 * lost alert fails its run loudly, so GitHub's own failure mail is the fallback.
 */

import { appendFileSync } from 'node:fs';
import { buildCard, shouldAlert, toWebhookMessage } from './lib/pipeline-alert.mjs';

const dryRun = process.argv.includes('--dry-run');
const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const token = process.env.GH_TOKEN;
const repository = process.env.REPOSITORY;
const runId = process.env.RUN_ID;
const webhook = process.env.TEAMS_WEBHOOK_URL;

function fail(message) {
  console.log(`::error title=Pipeline alert not sent::${message}`);
  process.exit(1);
}

if (!token) fail('GH_TOKEN is not set.');
if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) fail(`REPOSITORY is not owner/name: "${repository}".`);
if (!/^\d+$/.test(runId ?? '')) fail(`RUN_ID is not a run id: "${runId}".`);
if (!dryRun && !webhook) {
  fail('The TEAMS_PIPELINES_WEBHOOK_URL secret is empty here: the failure of this run reached no one. Give the repository access to the organisation secret.');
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
  return Promise.all(
    failed.map(async (j) => {
      let annotations = [];
      try {
        // A job is a check run with the same id.
        annotations = await gh(`/repos/${repository}/check-runs/${j.id}/annotations?per_page=50`);
      } catch (e) {
        console.log(`::warning::Could not read the annotations of "${j.name}": ${e.message}`);
      }
      const failedSteps = (j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
      if (j.conclusion === 'timed_out') failedSteps.push('timed out');
      return { name: j.name, html_url: j.html_url, failedSteps, annotations };
    }),
  );
}

let run;
try {
  run = await gh(`/repos/${repository}/actions/runs/${runId}`);
} catch (e) {
  fail(`Could not read run ${runId}: ${e.message}`);
}

const attempt = process.env.RUN_ATTEMPT || run.run_attempt || 1;
if (!/^\d+$/.test(String(attempt))) fail(`RUN_ATTEMPT is not a number: "${attempt}".`);

if (!shouldAlert(run)) {
  // The caller filters on the same rule; this only guards a manual call.
  console.log(`Run ${runId} is ${run.event}/${run.conclusion}: no alert.`);
  process.exit(0);
}

let jobs;
try {
  jobs = await failedJobs(attempt);
} catch (e) {
  console.log(`::warning::Could not read the jobs of run ${runId}, sending the alert without them: ${e.message}`);
  jobs = [];
}

const message = toWebhookMessage(buildCard(run, jobs));

if (dryRun) {
  console.log(JSON.stringify(message, null, 2));
  process.exit(0);
}

// Workflows answers 202 Accepted and runs the flow afterwards; anything not 2xx is a lost alert.
// One retry: a transient 5xx or 429 from Power Automate should not need a person.
let res;
for (let i = 0; i < 2; i++) {
  try {
    res = await fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
    if (res.ok || (res.status < 500 && res.status !== 429)) break;
  } catch (e) {
    res = { ok: false, status: 0, text: async () => e.message };
  }
  if (i === 0) await new Promise((r) => setTimeout(r, 5000));
}

if (!res.ok) {
  // Never echo the URL: its sig parameter is the credential.
  fail(`The Teams webhook answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

const line = `Alert for ${run.name} #${run.run_number} posted to Teams (${jobs.length} failed job(s)).`;
console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
