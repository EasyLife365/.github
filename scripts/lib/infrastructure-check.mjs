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

/**
 * The newest record of ProvisioningRelease.ps1 among the deployments of a resource group, or undefined. A record is
 * "provisioning-<tag>-<commit>" (a run started) or "provisioned-<tag>-<commit>" (it finished).
 */
export function newestRecord(deployments) {
  return (deployments ?? [])
    .map(({ name, timestamp, state }) => {
      const parts = /^(provisioning|provisioned)-(v\d+\.\d+\.\d+)-([0-9a-f]{12})$/.exec(name ?? '');
      return parts && { finished: parts[1] === 'provisioned' && state === 'Succeeded', tag: parts[2], commit: parts[3], time: Date.parse(timestamp) };
    })
    .filter((record) => record && !Number.isNaN(record.time))
    .sort((a, b) => b.time - a.time || Number(a.finished) - Number(b.finished))[0];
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
export function howToProvision({ refName, isRelease, script, ring }) {
  if (!isRelease) return `${refName} is not a release tag, and only a release tag can be provisioned: create the version first, provision ${ring} from it and deploy that tag.`;
  return `Provision ${ring} from ${refName}: git fetch --tags && git switch --detach ${refName}, then ./${script}. Then use "Re-run all jobs".`;
}

/** Why the code must not be deployed, or an empty string. */
export function infrastructureProblem({ record, changed, refName, ring }) {
  if (!record) return `${ring} has no record of the release tag it was provisioned from. It must be provisioned from a tag once.`;
  if (!record.finished) return `The provisioning of ${ring} from ${record.tag} has not finished: it is still running, or it stopped with an error.`;
  if (!changed.length) return '';
  const shown = changed.slice(0, 5).join(', ') + (changed.length > 5 ? ` and ${changed.length - 5} more` : '');
  return `${ring} was provisioned from ${record.tag}, and ${refName} has different infrastructure: ${shown}.`;
}
