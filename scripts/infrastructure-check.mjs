#!/usr/bin/env node
/**
 * Stops a code deployment when the ring was provisioned with other infrastructure than the version that is deployed
 * (EasyLife365/Operations#648). Run by .github/workflows/infrastructure_check.yml.
 *
 * Environment: GH_TOKEN (contents: read), REPOSITORY, SHA, REF_NAME, GITHUB_REF, RING (the GitHub environment),
 * PROVISION_SCRIPT (the script a person runs for the ring; its folder is what is compared), PROVISION_ARGUMENTS (what it needs, for
 * the message), PROVISION_STEP (how the names of the steps of the product's template start), RECORDS_FILE (the deployments of the resource group as [{name, timestamp, state}]) and RETRY_SECONDS.
 *
 * EMERGENCY_REASON lets an older release go back onto a ring that was provisioned from a newer one, without provisioning
 * it again, when the ring had its infrastructure before (wayBack and provenBy in the library). Development needs no reason
 * for that. The run shows a warning that says why it was let through.
 *
 * With EMERGENCY_REASON on a release tag nothing here stops the deployment: whatever would, also something that cannot be
 * read, becomes a warning. Without it, everything that cannot be read stops the deployment.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { escapeCommand, plainText } from './lib/deployment-gate.mjs';
import { changedFiles, folderOf, howToProvision, infrastructureFiles, infrastructureProblem, isOlderRelease, provenBy, recordsOf, ringLetter, unknownRun, unrecordedRun, wayBack } from './lib/infrastructure-check.mjs';

const { GH_TOKEN, REPOSITORY, SHA, REF_NAME: refName, RING: ring, PROVISION_SCRIPT: script, RECORDS_FILE } = process.env;
const args = process.env.PROVISION_ARGUMENTS ?? '';
const API = process.env.GITHUB_API_URL || 'https://api.github.com';

const summary = (line) => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
};
// Stricter than the release tags of the gate: the provisioning script takes vX.Y.Z only.
const isRelease = /^refs\/tags\/v\d+\.\d+\.\d+$/.test(process.env.GITHUB_REF ?? '');
const reason = plainText(process.env.EMERGENCY_REASON);
const stop = (problem, whatToDo = '') => {
  if (reason && isRelease) {
    const text = `${problem} The emergency reason sets this check aside, so ${refName} is deployed without provisioning. Check the product after the deployment: something that ${refName} needs can be missing on ${ring}. Provision ${ring} from ${refName} as soon as possible${folderOf(script) && `, with \`./${script}${args && ` ${args}`}\``}.`;
    console.log(`::warning title=Emergency deployment without the infrastructure check::${escapeCommand(`${text} Emergency reason: ${reason}`)}`);
    summary(`**Emergency deployment without the infrastructure check.** ${text} Emergency reason: \`${reason}\``);
    process.exit(0);
  }
  const message = whatToDo ? `${problem} ${whatToDo}` : problem;
  console.log(`::error title=Infrastructure check::${escapeCommand(`${message} Nothing was deployed.`)}`);
  summary(`**Infrastructure check failed.** ${message} Nothing was deployed.`);
  process.exit(1);
};

async function read(path) {
  let problem;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, Number(process.env.RETRY_SECONDS || 5) * 1000));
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

async function commitOf(commit) {
  const answer = await read(`commits/${commit}`);
  // GitHub also takes the name of a branch or a tag here, and somebody could create one that looks like the commit of a record.
  if (!answer.sha?.startsWith(commit)) throw new Error(`${commit} is not a commit.`);
  return answer;
}

async function filesAt(commit, folder, letter) {
  const { commit: found } = await commitOf(commit);
  const { tree, truncated } = await read(`git/trees/${found.tree.sha}?recursive=1`);
  if (truncated) throw new Error(`The file list of ${commit} is cut off.`);
  const files = infrastructureFiles(tree, folder, letter);
  if (!files.length) throw new Error(`${folder} has no files at ${commit}.`);
  return files;
}

function readRecords() {
  // The workflow leaves no file when Azure refused the read.
  if (!existsSync(RECORDS_FILE)) stop(`The provisioning records of ${ring} could not be read from Azure: see the az error in the step before.`, `If ${ring} was never provisioned from a release tag, do that first with \`./${script}${args && ` ${args}`}\`, because it also gives the deploy identity the right to read them. Then use "Re-run all jobs".`);
  try {
    return JSON.parse(readFileSync(RECORDS_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`The provisioning records of ${ring} could not be read: ${error.message}.`);
  }
}

const folder = folderOf(script);
const letter = ringLetter(ring);
if (!folder) stop('provision-script must be the path of a provisioning script under _devops.');
if (!letter) stop('environment must be the Development, Insiders or Production environment of the product.');

try {
  const deployments = readRecords();
  const records = recordsOf(deployments);
  const [record] = records;
  const unrecorded = record?.finished ? unrecordedRun(deployments, record, process.env.PROVISION_STEP) : '';
  const changed = record?.finished && !unrecorded ? changedFiles(await filesAt(record.commit, folder, letter), await filesAt(SHA, folder, letter)) : [];
  const problem = infrastructureProblem({ record, unrecorded, changed, refName, ring });
  // An old record that cannot be read proves nothing, and must not hide a later one that does.
  const sameAs = async (commit) => {
    try {
      return !changedFiles(await filesAt(commit, folder, letter), await filesAt(SHA, folder, letter)).length;
    } catch (error) {
      console.log(`${commit} is left out: ${error.message}`);
      return false;
    }
  };
  const base = problem && isRelease ? wayBack({ records, deployments, step: process.env.PROVISION_STEP, refName }) : undefined;
  const back = Boolean(base) && (await provenBy({ records, sameAs, compare: async () => (await read(`compare/${(await commitOf(base.commit)).sha}...${SHA}?per_page=1`)).status }));
  const state = record?.finished === false && (back || (reason && isRelease))
    ? `The provisioning of ${ring} from ${record.tag} has not finished, so its infrastructure may be only partly in place. Make sure that no provisioning is running.`
    : problem;
  if (back && (letter === 'd' || reason)) {
    const message = `${state} ${refName} is older and is deployed without provisioning. Check the product after the deployment: a setting that only ${refName} needs can be missing. If so, provision ${ring} from ${refName}.`;
    console.log(`::warning title=Going back to an older version::${escapeCommand(`${message}${reason ? ` Emergency reason: ${reason}` : ''}`)}`);
    summary(`**Going back to an older version.** ${message}${reason ? ` Emergency reason: \`${reason}\`` : ''}`);
    process.exit(0);
  }
  const provision = howToProvision({ refName, isRelease, script, args, ring });
  if (problem && back) stop(`${state} You have two ways. If the deployment form has an emergency reason, start the deployment of ${refName} again and fill it in: nothing is provisioned then, and it also skips the wait for a green CI. Otherwise: ${provision}`);
  const unknown = record?.finished === false && isOlderRelease(refName, record.tag) ? unknownRun({ records, deployments, step: process.env.PROVISION_STEP }) : '';
  if (unknown) stop(`${state} ${unknown} ran before this attempt and has no record of its own, so nobody knows what is on ${ring}.`, `Without an emergency reason, going back needs a provisioning first. ${provision}`);
  if (problem) stop(state, provision);
  const line = `${ring} was provisioned from ${record.tag}, and its infrastructure is the same in ${refName}. It does not need to be provisioned again.${process.env.PROVISION_STEP ? '' : ' A later provisioning without a record would not be noticed here (provision-step is empty).'}`;
  console.log(line);
  summary(line);
} catch (error) {
  stop(error.message);
}
