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
 * it again (goingBack in the library). Development needs no reason for that. The run shows a warning with what differs.
 *
 * Everything that cannot be read stops the deployment.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { escapeCommand, plainText } from './lib/deployment-gate.mjs';
import { changedFiles, folderOf, goingBack, howToProvision, infrastructureFiles, infrastructureProblem, newestRecord, ringLetter, unrecordedRun } from './lib/infrastructure-check.mjs';

const { GH_TOKEN, REPOSITORY, SHA, REF_NAME: refName, RING: ring, PROVISION_SCRIPT: script, RECORDS_FILE } = process.env;
const API = process.env.GITHUB_API_URL || 'https://api.github.com';

const summary = (line) => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
};
const stop = (message) => {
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

async function filesAt(commit, folder, letter) {
  const { sha, commit: found } = await read(`commits/${commit}`);
  // GitHub also takes the name of a branch or a tag here, and somebody could create one that looks like the commit of a record.
  if (!sha?.startsWith(commit)) throw new Error(`${commit} is not a commit.`);
  const { tree, truncated } = await read(`git/trees/${found.tree.sha}?recursive=1`);
  if (truncated) throw new Error(`The file list of ${commit} is cut off.`);
  const files = infrastructureFiles(tree, folder, letter);
  if (!files.length) throw new Error(`${folder} has no files at ${commit}.`);
  return files;
}

const folder = folderOf(script);
const letter = ringLetter(ring);
if (!folder) stop('provision-script must be the path of a provisioning script under _devops.');
if (!letter) stop('environment must be the Development, Insiders or Production environment of the product.');

try {
  const deployments = JSON.parse(readFileSync(RECORDS_FILE, 'utf8'));
  const record = newestRecord(deployments);
  const unrecorded = record?.finished ? unrecordedRun(deployments, record, process.env.PROVISION_STEP) : '';
  const changed = record?.finished && !unrecorded ? changedFiles(await filesAt(record.commit, folder, letter), await filesAt(SHA, folder, letter)) : [];
  const problem = infrastructureProblem({ record, unrecorded, changed, refName, ring });
  // Stricter than the release tags of the gate: the provisioning script takes vX.Y.Z only.
  const isRelease = /^refs\/tags\/v\d+\.\d+\.\d+$/.test(process.env.GITHUB_REF ?? '');
  const reason = plainText(process.env.EMERGENCY_REASON);
  const back = goingBack({ record, unrecorded, refName, letter, reason });
  if (problem && isRelease && back.allowed) {
    const message = `${problem} ${refName} is older, so it is deployed onto the newer infrastructure without provisioning.${reason ? ` Emergency reason: ${reason}.` : ''} Check the product after the deployment: a setting that only ${refName} needs can be missing. If so, provision ${ring} from ${refName}.`;
    console.log(`::warning title=Going back to an older version::${escapeCommand(message)}`);
    summary(`**Going back to an older version.** ${message}`);
    process.exit(0);
  }
  const quick = isRelease && back.older ? ` To go back at once without provisioning, start the deployment of ${refName} again with an emergency reason.` : '';
  if (problem) stop(`${problem}${quick} ${howToProvision({ refName, isRelease, script, args: process.env.PROVISION_ARGUMENTS, ring })}`);
  const line = `${ring} was provisioned from ${record.tag}, and its infrastructure is the same in ${refName}. It does not need to be provisioned again.${process.env.PROVISION_STEP ? '' : ' A later provisioning without a record would not be noticed here (provision-step is empty).'}`;
  console.log(line);
  summary(line);
} catch (error) {
  stop(error.message);
}
