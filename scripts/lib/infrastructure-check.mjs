/**
 * The decisions of the infrastructure check (EasyLife365/Operations#648), without any I/O so they can be tested.
 * scripts/infrastructure-check.mjs reads Azure's answer and GitHub and calls these.
 */

import { posix } from 'node:path';

/** The letter of the ring in the names of the parameter files, from the name of a GitHub environment, or an empty string. */
export function ringLetter(environment) {
  const name = /^(?:.*-)?(development|insiders|production)$/i.exec(environment ?? '');
  return name ? name[1][0].toLowerCase() : '';
}

const timeOf = ({ name, timestamp }) => {
  const time = Date.parse(timestamp);
  if (Number.isNaN(time)) throw new Error(`The deployment ${name} has no time that can be read.`);
  return time;
};

/**
 * The records of ProvisioningRelease.ps1 among the deployments of a resource group, the newest first. A record is
 * "provisioning-<tag>-<commit>" (a run started) or "provisioned-<tag>-<commit>" (it finished).
 */
export function recordsOf(deployments) {
  return (deployments ?? [])
    .map((deployment) => {
      const parts = /^(provisioning|provisioned)-(v\d+\.\d+\.\d+)-([0-9a-f]{12})$/.exec(deployment.name ?? '');
      return parts && { finished: parts[1] === 'provisioned' && deployment.state === 'Succeeded', tag: parts[2], commit: parts[3], time: timeOf(deployment) };
    })
    .filter(Boolean)
    .sort((a, b) => b.time - a.time || Number(a.finished) - Number(b.finished));
}

/**
 * The name of a provisioning step that is newer than the record, or an empty string. A version from before the records, or an old
 * checkout, provisions without leaving one: then the record is out of date. Only the product's own steps ("<step>-...") count, because
 * Azure Policy and the templates of other products deploy into the same group. Without a step name nothing can be said. The steps from "before" on belong to another run.
 */
export function unrecordedRun(deployments, record, step, before = Infinity) {
  const newer = (deployments ?? []).filter((deployment) => step && deployment.name?.startsWith(`${step}-`) && timeOf(deployment) > record.time && timeOf(deployment) < before);
  return newer[0]?.name ?? '';
}

/**
 * The files of the infrastructure folder that count for the ring, as "path sha". The parameter file of another ring says nothing
 * about this one, and tests and Markdown files are never provisioned.
 */
export function infrastructureFiles(tree, folder, ring) {
  const other = /[-.][dip](-[a-z]+)?\.(json|bicepparam)$/;
  const own = new RegExp(`[-.]${ring}(-[a-z]+)?\\.(json|bicepparam)$`);
  return (tree ?? [])
    .filter(({ type, path }) => type === 'blob' && path.startsWith(`${folder}/`) && !/\/tests\/|\.md$/.test(path) && (!other.test(path) || own.test(path)))
    .map(({ path, sha }) => `${path} ${sha}`);
}

/** The paths that are not the same in both lists. */
export function changedFiles(before, after) {
  const [old, now] = [new Set(before), new Set(after)];
  const lines = [...after.filter((line) => !old.has(line)), ...before.filter((line) => !now.has(line))];
  return [...new Set(lines.map((line) => line.slice(0, line.lastIndexOf(' '))))].sort();
}

/** The folder of a provisioning script inside the repository, or an empty string when the path is not one. */
export function folderOf(script) {
  return /^_devops\/(?:[\w-]+\/)+[\w-]+\.ps1$/.test(script ?? '') ? posix.dirname(script) : '';
}

/** What a person has to do, for the error. Only a release tag can be provisioned. */
export function howToProvision({ refName, isRelease, script, args = '', ring }) {
  if (!isRelease) return `${refName} is not a release tag, and only a release tag can be provisioned: create the version first, provision ${ring} from it and deploy that tag.`;
  return `Provision ${ring} from ${refName}: git fetch --tags && git switch --detach ${refName}, then ./${script}${args && ` ${args}`}. Then use "Re-run all jobs".`;
}

/** True when refName is a release that is older than the release of the record. Compared as numbers: v6.10.0 is newer than v6.9.0. */
export function isOlderRelease(refName, recordTag) {
  const parts = (tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag ?? '')?.slice(1).map(Number);
  const [version, recorded] = [parts(refName), parts(recordTag)];
  if (!version || !recorded) return false;
  const index = version.findIndex((part, i) => part !== recorded[i]);
  return index >= 0 && version[index] < recorded[index];
}

/**
 * The name of a step after the last provisioning that finished and before the next record (if there is one), or an empty string:
 * a run without a record, or the
 * first of several failed attempts, because a new attempt replaces the record of the one before. Nobody knows what such a run left on the ring.
 */
export function unknownRun({ records, deployments, step }) {
  const finished = records.find((record) => record.finished);
  const next = finished && records.filter((record) => record.time > finished.time).at(-1);
  return finished ? unrecordedRun(deployments, finished, step, next?.time) : '';
}

/**
 * The record that makes going back possible, or undefined: the newest provisioning that finished, when refName is older than the
 * newest record and not newer than that one. A provisioning that failed half way says nothing about what is on the ring.
 * The version numbers alone do not prove that the ring has what refName needs: see provenBy.
 */
export function wayBack({ records, deployments, step, refName }) {
  const finished = records.find((record) => record.finished);
  if (!finished || !isOlderRelease(refName, records[0].tag)) return undefined;
  if (unknownRun({ records, deployments, step })) return undefined;
  return refName === finished.tag || isOlderRelease(refName, finished.tag) ? finished : undefined;
}

/**
 * Whether the ring had the infrastructure of this commit: the last finished provisioning contains it (compare asks GitHub how the commit
 * stands to that of the record: "behind" or "identical"), or one of the last ten versions it was provisioned from has the same files
 * (sameAs; also a hotfix that was deployed without provisioning, because it changed no infrastructure). A hotfix that was made after the
 * newer release and changes the infrastructure has a lower number and is neither, so it needs its own provisioning.
 */
export async function provenBy({ records, sameAs, compare }) {
  if (['behind', 'identical'].includes(await compare())) return true;
  const commits = [...new Set(records.filter((record) => record.finished).map((record) => record.commit))].slice(0, 10);
  for (const commit of commits) if (await sameAs(commit)) return true;
  return false;
}

/** Why the code must not be deployed, or an empty string. */
export function infrastructureProblem({ record, unrecorded, changed, refName, ring }) {
  if (!record) return `${ring} has no record of the release tag it was provisioned from. It must be provisioned from a tag once.`;
  if (!record.finished) return `The provisioning of ${ring} from ${record.tag} has not finished. If it is still running, wait for it and then use "Re-run all jobs". If it stopped with an error, fix the cause first.`;
  if (unrecorded) return `${ring} was provisioned again after ${record.tag}, by a version or a checkout that keeps no record (${unrecorded}), so its infrastructure is not known.`;
  if (!changed.length) return '';
  const shown = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '');
  return `${ring} was provisioned from ${record.tag}, and ${refName} has different infrastructure: ${shown}.`;
}
