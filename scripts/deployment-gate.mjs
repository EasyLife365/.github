#!/usr/bin/env node
/**
 * The check and the gate of a deployment (EasyLife365/Operations#772 and #774), run by .github/workflows/deployment_gate.yml.
 *
 * It looks for the CI run of the deployed tag. When the ring requires it, a run that is missing or not green
 * stops the deployment (a run that is still going is waited for). When that run still has the backend
 * package, its id goes to the output run-id and the deployment takes the package from there. The output attempt is
 * the run attempt it passed in, and emergency is true when it accepted an emergency reason.
 *
 * With EMERGENCY_REASON (EasyLife365/Operations#778) a ring that requires a green CI run neither waits for it nor stops
 * without it. It must run from a release tag then: without the CI run of the tag nothing else here refuses a branch. The
 * run shows a warning with the reason and the state of the CI, for the person who approves. The check of the approval
 * environment stays.
 *
 * Environment: GH_TOKEN (actions: read), REPOSITORY, SHA, REF_NAME, CI_WORKFLOW (a file name),
 * REQUIRE_GREEN_CI, EMERGENCY_REASON, PACKAGE_ARTIFACTS, APPROVAL_ENVIRONMENT, WAIT_MINUTES,
 * POLL_SECONDS and RETRY_SECONDS.
 *
 * Everything that cannot be read stops a ring that requires a green CI run or an approval. On a ring that
 * requires neither, and for the CI run of an emergency deployment, it only means that the package is built again.
 */

import { appendFileSync } from 'node:fs';
import {
  approvalProblem,
  ciProblem,
  ciState,
  ciSummary,
  escapeCommand,
  hasArtifacts,
  isReleaseTag,
  parseNames,
  plainText,
  runsOf,
} from './lib/deployment-gate.mjs';

const { GH_TOKEN, REPOSITORY, SHA, REF_NAME, CI_WORKFLOW, APPROVAL_ENVIRONMENT = '' } = process.env;
const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const requireCi = process.env.REQUIRE_GREEN_CI === 'true';
// Only a ring that requires a green CI run has a rule to set aside.
const emergency = requireCi ? plainText(process.env.EMERGENCY_REASON) : '';
const mustBeGreen = requireCi && !emergency;
const names = parseNames(process.env.PACKAGE_ARTIFACTS);
const seconds = (value, fallback) => Number(value || fallback) * 1000;
const waitUntil = Date.now() + Number(process.env.WAIT_MINUTES || 30) * 60_000;

async function read(path) {
  let problem;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, seconds(process.env.RETRY_SECONDS, 5)));
    try {
      const response = await fetch(`${API}/repos/${REPOSITORY}/${path}`, {
        headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json' },
      });
      if (response.ok) return await response.json();
      problem = `GitHub answered ${response.status}`;
      if (response.status === 404) break;
    } catch (error) {
      problem = error.message;
    }
  }
  throw new Error(`Could not read ${path.split('?')[0]}: ${problem}.`);
}

const stop = (message) => {
  console.log(`::error::${message} Nothing was deployed.`);
  process.exit(1);
};
const report = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
};

if (!/^[\w.-]+\.ya?ml$/.test(CI_WORKFLOW ?? '')) stop('ci-workflow must be the file name of a workflow.');
if (emergency && !isReleaseTag(process.env.GITHUB_REF)) stop('An emergency deployment runs from a release tag (vX.Y.Z) only. Start a new run from the tag.');

// A job that names a missing environment creates it, without any protection. So it is read here first, by a job
// that names none.
if (APPROVAL_ENVIRONMENT) {
  let environment;
  try {
    environment = await read(`environments/${encodeURIComponent(APPROVAL_ENVIRONMENT)}`);
  } catch (error) {
    stop(`${error.message} The environment "${APPROVAL_ENVIRONMENT}" must exist, with required reviewers.`);
  }
  const problem = approvalProblem(APPROVAL_ENVIRONMENT, environment);
  if (problem) stop(problem);
}

const target = { sha: SHA, refName: REF_NAME, workflowPath: `.github/workflows/${CI_WORKFLOW}`, repository: REPOSITORY };
let runId = '';
let ci = '';
let green = false;
try {
  let found;
  for (;;) {
    const answer = await read(`actions/workflows/${CI_WORKFLOW}/runs?event=push&head_sha=${SHA}&per_page=100`);
    found = ciState(runsOf(answer.workflow_runs, target));
    if (!mustBeGreen || found.state !== 'running' || Date.now() > waitUntil) break;
    console.log(`The CI of ${REF_NAME} is still running, waiting: ${found.run.html_url}`);
    await new Promise((resolve) => setTimeout(resolve, seconds(process.env.POLL_SECONDS, 20)));
  }
  ci = ciSummary(found, target);
  if (found.state === 'green') {
    green = true;
    report(ci);
    if (names.length) {
      const { artifacts } = await read(`actions/runs/${found.run.id}/artifacts?per_page=100`);
      if (hasArtifacts(artifacts, names, SHA)) runId = String(found.run.id);
      report(runId ? 'The backend package comes from that run.' : 'That run holds no usable backend package, so this deployment builds it.');
    }
  } else if (mustBeGreen) {
    stop(ciProblem(found, target));
  } else {
    report(`No green CI run for ${REF_NAME} at this commit, so this deployment builds the backend package.`);
  }
} catch (error) {
  if (mustBeGreen) stop(error.message);
  console.log(`::warning::${error.message} This deployment builds the backend package.`);
}
if (emergency) {
  // GITHUB_ACTOR gave the reason. A re-run keeps the reason and has another triggering actor.
  const { GITHUB_ACTOR: author = 'unknown', GITHUB_TRIGGERING_ACTOR: again = author } = process.env;
  const who = `Started by ${author}${again === author ? '' : `, run again by ${again}`}; a green CI is not required.`;
  const state = ci || `The CI of ${REF_NAME} could not be read.`;
  console.log(`::warning title=Emergency deployment::${escapeCommand(`${who} Reason: ${emergency} | ${state}`)}`);
  report(`**Emergency deployment.** ${who} Reason: \`${emergency}\``);
  if (!green) report(state);
}
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run-id=${runId}\nattempt=${process.env.GITHUB_RUN_ATTEMPT}\nemergency=${Boolean(emergency)}\n`);
