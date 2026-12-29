/**
 * The decisions of the deployment gate (EasyLife365/Operations#772), without any I/O so they can be tested.
 * scripts/deployment-gate.mjs reads GitHub and calls these; .github/workflows/deployment_gate.yml runs it.
 */

/** Names split on spaces, commas and line breaks. */
export const parseNames = (value) => (value ?? '').split(/[\s,]+/).filter(Boolean);

/**
 * What a person typed, as one line of plain text for a log, an annotation and a code span of the job summary: no
 * control or invisible characters (the named ones are letters or symbols that show nothing), no backtick that ends the code span, and no "##[", which the runner reads as a
 * command anywhere in a line. Empty when nothing but spaces was typed.
 */
export const plainText = (value) =>
  [...(value ?? '').replace(/[\p{C}\p{Z}\u115f\u1160\u2800\u3164\uffa0]+/gu, ' ').replaceAll('`', "'").replaceAll('##[', '## [').trim()].slice(0, 300).join('');

/** True for the ref of a release tag, vX.Y.Z with or without something behind it. */
export const isReleaseTag = (ref) => /^refs\/tags\/v\d+\.\d+\.\d+/.test(ref ?? '');

/** A message as the runner wants it in a workflow command: it decodes %0A and the like. */
export const escapeCommand = (message) => message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

/**
 * The CI runs that speak for this deployment: the push of exactly this ref, at exactly this commit, by the
 * CI workflow itself. A pull request run is never one of them: a pull_request_target run carries the
 * commit of the base branch while it built the code of the pull request.
 */
export function runsOf(runs, { sha, refName, workflowPath, repository }) {
  return (runs ?? [])
    .filter(
      (run) =>
        run.event === 'push' &&
        run.head_sha === sha &&
        run.head_branch === refName &&
        run.path?.split('@')[0] === workflowPath &&
        run.head_repository?.full_name === repository,
    )
    .sort((a, b) => b.run_number - a.run_number);
}

/** What the newest of those runs says: green, running, failed or missing. */
export function ciState(runs) {
  const [newest] = runs;
  if (!newest) return { state: 'missing' };
  if (newest.status !== 'completed') return { state: 'running', run: newest };
  return { state: newest.conclusion === 'success' ? 'green' : 'failed', run: newest };
}

/**
 * True when the run still has every wanted artifact, so a deployment can take the package from it. A day of
 * remaining life is needed: the deployment can wait for its approval first.
 */
export function hasArtifacts(artifacts, names, sha, now = Date.now()) {
  const lasts = (artifact) => !artifact.expires_at || Date.parse(artifact.expires_at) > now + 24 * 3600_000;
  if (names.length === 0) return false;
  return names.every((name) =>
    (artifacts ?? []).some(
      (artifact) => artifact.name === name && !artifact.expired && lasts(artifact) && artifact.workflow_run?.head_sha === sha,
    ),
  );
}

/** Why an environment is not an approval gate, or an empty string when it is one. */
export function approvalProblem(name, environment) {
  const fix = 'Ask an administrator of the repository to correct it.';
  const rule = (environment?.protection_rules ?? []).find((entry) => entry.type === 'required_reviewers');
  if (!rule?.reviewers?.length) return `The environment "${name}" has no required reviewers. ${fix}`;
  if (environment.can_admins_bypass !== false) {
    return `The environment "${name}" lets administrators skip the approval, or GitHub did not say whether it does. ${fix}`;
  }
  return '';
}

/** The state of the CI in one sentence, for the person who approves an emergency deployment. */
export function ciSummary({ state, run }, { refName }) {
  if (state === 'missing') return `No CI run was found for ${refName}.`;
  if (state === 'running') return `The CI of ${refName} is still running: ${run.html_url}`;
  if (state === 'green') return `The CI of ${refName} is green: ${run.html_url}`;
  return `The CI of ${refName} ended with "${run.conclusion}": ${run.html_url}`;
}

/** What a deployment that requires a green CI run is told when there is none. */
export function ciProblem({ state, run }, { refName, workflowPath }) {
  const fix = 'Run the CI of the tag again, or deploy a tag whose CI is green.';
  if (state === 'missing') {
    return `No CI run (${workflowPath}) was found for the push of ${refName}. Only a release tag that ran its CI can be deployed to this ring.`;
  }
  if (state === 'running') return `The CI of ${refName} is still running: ${run.html_url}. Start the deployment again when it is green.`;
  return `The CI of ${refName} ended with "${run.conclusion}": ${run.html_url}. ${fix}`;
}
