#!/usr/bin/env node
/**
 * The post-deploy check of Insiders or Production (EasyLife365/Operations#651). Run by
 * .github/workflows/post_deploy_check.yml, which a product's deploy workflow calls as its last job.
 *
 *   node post-deploy-check.mjs endpoints   the health endpoints answer 200, and each frontend loads
 *                                          its page and its main script; anonymous, signs in nowhere
 *   node post-deploy-check.mjs logs        the hosts logged no ConfigurationInvalid line since the
 *                                          deploy started (Operations#650); reads App Insights through
 *                                          the Azure CLI, signed in by the workflow
 *
 * Environment:
 *   RING                  Insiders or Production, for the report
 *   ENFORCE               true fails the job on a problem; anything else reports only (the default)
 *   HEALTH_URLS           endpoints: health URLs, one per line
 *   FRONTEND_URLS         endpoints: frontend page URLs, one per line (optional)
 *   ROLE_NAMES, LOG_ENVIRONMENT   endpoints: checked to be set together
 *   GITHUB_REF            endpoints: a run that is not from a v* tag is told the logs are not read
 *   APP_INSIGHTS_APP_ID   logs: the application id of the ring's App Insights resource
 *   ROLE_NAMES            logs: the cloud_RoleName of each host the deploy changed, one per line
 *   DEPLOY_STARTED_AT     logs: ISO 8601 UTC start of the deploy; empty reads the start of this run
 *   GH_TOKEN, REPOSITORY, RUN_ID, RUN_ATTEMPT   logs: to read the start of this run (actions: read)
 *   SIGN_IN               logs: the outcome of the Azure sign-in step; anything but success is reported
 *   DELAY_INPUT_PROBLEM   logs: set by the wait step when delay-minutes was not usable
 *
 * --dry-run (logs only) prints the query instead of running it.
 *
 * Report-only never fails the job: it writes the result to the job summary and a warning. A problem
 * with the inputs counts as a problem of the check, so it follows ENFORCE too. The decisions are in
 * lib/post-deploy-check.mjs, where they are tested; this file only does the I/O.
 */

import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { escapeCommandData } from './lib/pipeline-alert.mjs';
import {
  escapeProperty,
  azureCliEnv,
  buildConfigurationQuery,
  checkFrontend,
  checkHealth,
  endpointSummary,
  findingProblem,
  inputSummary,
  logSummary,
  parseDeployStart,
  readConfigurationRows,
  readEndpointInputs,
  readLogInputs,
  readRunStart,
  report,
  signInProblem,
} from './lib/post-deploy-check.mjs';

const mode = process.argv[2];
const dryRun = process.argv.includes('--dry-run');

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  else console.log(text);
}

function finish(title, problems, enforce) {
  const { lines, exitCode } = report(title, problems, enforce, escapeCommandData);
  for (const line of lines) console.log(line);
  process.exit(exitCode);
}

async function endpoints() {
  const input = readEndpointInputs(process.env);
  const title = `Post-deploy check (${input.ring}): endpoints`;
  if (input.problems.length > 0) {
    summary(inputSummary(title, input.problems, input.enforce));
    finish(title, input.problems, input.enforce);
  }
  const results = await Promise.all([...input.health.map((u) => checkHealth(u)), ...input.frontends.map((u) => checkFrontend(u))]);
  if (input.logNote) console.log(`::notice title=${escapeProperty(title, escapeCommandData)}::${escapeCommandData(input.logNote)}`);
  summary(endpointSummary(title, results, input.enforce, input.logNote));
  finish(
    title,
    results.filter((r) => !r.ok).map((r) => `${r.kind === 'health' ? 'Health endpoint' : 'Frontend'} ${r.url}: ${r.detail}.`),
    input.enforce,
  );
}

async function logs() {
  const input = readLogInputs(process.env);
  const title = `Post-deploy check (${input.ring}): start-up configuration`;
  const problems = [...input.problems];

  let startText = input.startText;
  if (!startText && problems.length === 0) {
    try {
      startText = await readRunStart(process.env);
    } catch (err) {
      problems.push(err.message);
    }
  }
  const parsed = problems.length === 0 ? parseDeployStart(startText) : {};
  if (parsed.problem) problems.push(`deploy-started-at: ${parsed.problem}`);
  if (problems.length > 0) {
    if (input.delayProblem) problems.push(input.delayProblem);
    summary(inputSummary(title, problems, input.enforce));
    finish(title, problems, input.enforce);
  }

  const query = buildConfigurationQuery(parsed.start, input.roleNames);
  if (dryRun) {
    console.log(query);
    return;
  }

  let answer;
  let problem = signInProblem(process.env.SIGN_IN);
  if (!problem) {
    try {
      const out = execFileSync(
        'az',
        ['monitor', 'app-insights', 'query', '--app', input.appId, '--analytics-query', query, '--start-time', parsed.start.toISOString(), '--end-time', new Date().toISOString(), '--only-show-errors', '-o', 'json'],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: azureCliEnv(process.env) },
      );
      answer = JSON.parse(out);
    } catch (err) {
      problem = `the query failed: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 300)}`;
    }
  }

  const read = problem ? { problem } : readConfigurationRows(answer);
  const findings = read.findings ?? [];
  summary(logSummary(title, { start: parsed.start, note: parsed.note, roleNames: input.roleNames, findings, problem: read.problem, delayProblem: input.delayProblem }, input.enforce));
  finish(
    title,
    [
      ...(read.problem ? [`The logs of ${input.roleNames.join(', ')} could not be read: ${read.problem.replace(/\.$/, '')}.`] : findings.map(findingProblem)),
      ...(input.delayProblem ? [`${input.delayProblem}.`] : []),
    ],
    input.enforce,
  );
}

if (mode === 'endpoints') await endpoints();
else if (mode === 'logs') await logs();
else {
  console.log(`::error title=Post-deploy check::${escapeCommandData(`Unknown mode "${mode}": use endpoints or logs.`)}`);
  process.exit(1);
}
