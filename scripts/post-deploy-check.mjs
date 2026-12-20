#!/usr/bin/env node
/**
 * The check after a deploy to Insiders or Production (EasyLife365/Operations#651). Run by
 * .github/workflows/post_deploy_check.yml, which a product's deploy workflow calls as its last job.
 *
 *   node post-deploy-check.mjs endpoints   the health endpoints answer 200, and each frontend loads
 *                                          its page and its main script; anonymous, nothing signs in
 *   node post-deploy-check.mjs logs        the hosts logged no ConfigurationInvalid line since the
 *                                          deploy started (Operations#650); reads App Insights through
 *                                          the Azure CLI, signed in by the workflow with a read-only role
 *
 * Environment:
 *   RING                  Insiders or Production, for the report
 *   ENFORCE               true fails the job on a problem; anything else reports only (the default)
 *   HEALTH_URLS           endpoints: health URLs, one per line
 *   FRONTEND_URLS         endpoints: frontend page URLs, one per line (optional)
 *   APP_INSIGHTS_APP_ID   logs: the application id of the ring's App Insights resource
 *   ROLE_NAMES            logs: the cloud_RoleName of each host the deploy changed, one per line
 *   DEPLOY_STARTED_AT     logs: ISO 8601 UTC start of the deploy; empty reads the start of this run
 *   GH_TOKEN, REPOSITORY, RUN_ID, RUN_ATTEMPT   logs: to read the start of this run (actions: read)
 *
 *   SIGN_IN               logs: the outcome of the Azure sign-in step; anything but success is reported
 *   LOG_ENVIRONMENT       endpoints: checked to be set when ROLE_NAMES is
 *
 * --dry-run (logs only) prints the query instead of running it.
 *
 * Report-only never fails the job: it writes the result to the job summary and a warning. A problem
 * with the inputs counts as a problem of the check, so it follows ENFORCE too.
 */

import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { escapeCommandData } from './lib/pipeline-alert.mjs';
import {
  appIdProblem,
  buildConfigurationQuery,
  checkFrontend,
  checkHealth,
  endpointSummary,
  logSummary,
  parseDeployStart,
  parseRoleNames,
  parseUrlList,
  readConfigurationRows,
  verdict,
} from './lib/post-deploy-check.mjs';

const mode = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
const ring = process.env.RING || 'the ring';
const enforce = process.env.ENFORCE === 'true';

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  else console.log(text);
}

/** Writes each problem as a warning (report-only) or an error (enforcing), and ends the job as the verdict says. */
function finish(title, problems) {
  const result = verdict(problems.length, enforce);
  for (const problem of problems) console.log(`::${result.level} title=${escapeCommandData(title)}::${escapeCommandData(problem)}`);
  if (result.passed) console.log(`${title}: passed.`);
  else if (!enforce) console.log(`${title}: ${problems.length} problem(s), report-only, so the workflow does not fail.`);
  process.exit(result.exitCode);
}

async function endpoints() {
  const title = `Check after the deploy to ${ring}: endpoints`;
  const health = parseUrlList(process.env.HEALTH_URLS);
  const frontends = parseUrlList(process.env.FRONTEND_URLS);
  const inputProblems = [...health.problems.map((p) => `health-urls: ${p}`), ...frontends.problems.map((p) => `frontend-urls: ${p}`)];
  if (health.urls.length === 0) inputProblems.push('health-urls lists no URL');
  // The logs job runs only with both inputs: without this, a missing log-environment would skip it in silence.
  if (String(process.env.ROLE_NAMES ?? '').trim() && !String(process.env.LOG_ENVIRONMENT ?? '').trim()) {
    inputProblems.push('role-names is set but log-environment is empty, so the logs are not read');
  }
  if (inputProblems.length > 0) {
    summary(`### ${title}\n\nThe check is not set up correctly: ${inputProblems.join('; ')}.\n`);
    finish(title, inputProblems);
  }

  const results = await Promise.all([...health.urls.map((u) => checkHealth(u)), ...frontends.urls.map((u) => checkFrontend(u))]);
  summary(endpointSummary(ring, results, enforce));
  finish(
    title,
    results.filter((r) => !r.ok).map((r) => `${r.kind === 'health' ? 'Health endpoint' : 'Frontend'} ${r.url} ${r.detail}.`),
  );
}

/** The start of this run's attempt: the deploy jobs ran after it, so nothing they caused is older. */
async function runStart() {
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const { GH_TOKEN: token, REPOSITORY: repository, RUN_ID: runId, RUN_ATTEMPT: attempt } = process.env;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^\d+$/.test(runId ?? '') || !/^\d+$/.test(attempt ?? '')) {
    throw new Error('deploy-started-at is empty and the run to read its start from is not named (GH_TOKEN, REPOSITORY, RUN_ID, RUN_ATTEMPT)');
  }
  const res = await fetch(`${api}/repos/${repository}/actions/runs/${runId}/attempts/${attempt}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!res.ok) throw new Error(`reading the start of run ${runId} answered ${res.status}; the caller needs actions: read`);
  const run = await res.json();
  return String(run.run_started_at ?? '').replace(/\.\d+Z$/, 'Z');
}

async function logs() {
  const title = `Check after the deploy to ${ring}: start-up configuration`;
  const appId = String(process.env.APP_INSIGHTS_APP_ID ?? '').trim();
  const roles = parseRoleNames(process.env.ROLE_NAMES);
  const inputProblems = [...roles.problems.map((p) => `role-names: ${p}`)];
  if (roles.names.length === 0) inputProblems.push('role-names lists no host');
  const idProblem = appIdProblem(appId);
  if (idProblem) inputProblems.push(`app-insights-app-id ${idProblem}`);

  let startText = String(process.env.DEPLOY_STARTED_AT ?? '').trim();
  if (!startText && inputProblems.length === 0) {
    try {
      startText = await runStart();
    } catch (err) {
      inputProblems.push(err.message);
    }
  }
  const parsed = inputProblems.length === 0 ? parseDeployStart(startText) : {};
  if (parsed.problem) inputProblems.push(`deploy-started-at: ${parsed.problem}`);
  if (inputProblems.length > 0) {
    summary(`### ${title}\n\nThe check is not set up correctly: ${inputProblems.join('; ')}.\n`);
    finish(title, inputProblems);
  }

  const query = buildConfigurationQuery(parsed.start, roles.names);
  if (dryRun) {
    console.log(query);
    return;
  }

  let answer;
  let problem = '';
  const signIn = process.env.SIGN_IN ?? 'success';
  if (signIn !== 'success') problem = `the sign-in to Azure ended with ${signIn}; the identity of the environment needs a federated credential and the read-only role on the App Insights resource`;
  else try {
    const out = execFileSync(
      'az',
      ['monitor', 'app-insights', 'query', '--app', appId, '--analytics-query', query, '--start-time', parsed.start.toISOString(), '--end-time', new Date().toISOString(), '--only-show-errors', '-o', 'json'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    answer = JSON.parse(out);
  } catch (err) {
    problem = `the query failed: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 300)}`;
  }

  const read = problem ? { problem } : readConfigurationRows(answer);
  const findings = read.findings ?? [];
  summary(logSummary(ring, { start: parsed.start, roleNames: roles.names, findings, problem: read.problem }, enforce));
  finish(
    title,
    read.problem
      ? [`The logs of ${roles.names.join(', ')} could not be read: ${read.problem}`]
      : findings.map((f) => `${f.role} logged ConfigurationInvalid for ${f.setting} (${f.lines} line(s), last ${f.lastSeen}).`),
  );
}

if (mode === 'endpoints') await endpoints();
else if (mode === 'logs') await logs();
else {
  console.log(`::error title=Check after the deploy::${escapeCommandData(`Unknown mode "${mode}": use endpoints or logs.`)}`);
  process.exit(1);
}
