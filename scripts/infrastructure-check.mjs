#!/usr/bin/env node
/**
 * Stops a code deployment when the ring was provisioned with other infrastructure than the version that is deployed
 * (EasyLife365/Operations#648). Run by .github/workflows/infrastructure_check.yml.
 *
 * Environment: GH_TOKEN (contents: read), REPOSITORY, SHA, REF_NAME, GITHUB_REF, RING (the GitHub environment),
 * PROVISION_SCRIPT (the script a person runs for the ring; its folder is what is compared), RECORDS_FILE (the
 * deployments of the resource group as [{name, timestamp, state}]) and RETRY_SECONDS.
 *
 * Everything that cannot be read stops the deployment.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { escapeCommand, isReleaseTag } from './lib/deployment-gate.mjs';
import { changedFiles, folderOf, howToProvision, infrastructureFiles, infrastructureProblem, newestRecord, ringLetter } from './lib/infrastructure-check.mjs';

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
  const { commit: found } = await read(`commits/${commit}`);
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
  const record = newestRecord(JSON.parse(readFileSync(RECORDS_FILE, 'utf8')));
  const changed = record?.finished ? changedFiles(await filesAt(record.commit, folder, letter), await filesAt(SHA, folder, letter)) : [];
  const problem = infrastructureProblem({ record, changed, refName, ring });
  if (problem) stop(`${problem} ${howToProvision({ refName, isRelease: isReleaseTag(process.env.GITHUB_REF), script, ring })}`);
  const line = `${ring} was provisioned from ${record.tag}, and its infrastructure is the same in ${refName}. It does not need to be provisioned again.`;
  console.log(line);
  summary(line);
} catch (error) {
  stop(error.message);
}
