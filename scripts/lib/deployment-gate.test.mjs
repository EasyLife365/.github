import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalProblem, ciProblem, ciState, hasArtifacts, parseNames, runsOf } from './deployment-gate.mjs';

const target = { sha: 'abc', refName: 'v1.2.0', workflowPath: '.github/workflows/ci.yml', repository: 'o/r' };
const run = (over = {}) => ({
  id: 1,
  run_number: 1,
  event: 'push',
  head_sha: 'abc',
  head_branch: 'v1.2.0',
  path: '.github/workflows/ci.yml',
  head_repository: { full_name: 'o/r' },
  status: 'completed',
  conclusion: 'success',
  html_url: 'https://run/1',
  ...over,
});

test('names are split on spaces, commas and line breaks', () => {
  assert.deepEqual(parseNames('a, b\n c\n'), ['a', 'b', 'c']);
  assert.deepEqual(parseNames(undefined), []);
});

test('only the push of this ref at this commit, by the CI workflow of this repository, counts', () => {
  assert.equal(runsOf([run()], target).length, 1);
  assert.equal(runsOf([run({ path: '.github/workflows/ci.yml@refs/tags/v1.2.0' })], target).length, 1);
  for (const over of [
    { event: 'pull_request' },
    { event: 'pull_request_target' },
    { event: 'workflow_dispatch' },
    { head_sha: 'def' },
    { head_branch: 'main' },
    { path: '.github/workflows/other.yml' },
    { head_repository: { full_name: 'fork/r' } },
    { head_repository: null },
  ]) {
    assert.equal(runsOf([run(over)], target).length, 0, JSON.stringify(over));
  }
  assert.deepEqual(runsOf(undefined, target), []);
});

test('the newest run decides, so a red run after a green one is red', () => {
  const runs = runsOf([run({ id: 1, run_number: 1 }), run({ id: 2, run_number: 2, conclusion: 'failure' })], target);
  assert.equal(ciState(runs).state, 'failed');
});

test('a cancelled, failed, running or missing run is not green', () => {
  assert.equal(ciState([run()]).state, 'green');
  for (const conclusion of ['cancelled', 'failure', 'timed_out', 'skipped', 'neutral', null]) {
    assert.equal(ciState([run({ conclusion })]).state, 'failed');
  }
  assert.equal(ciState([run({ status: 'in_progress', conclusion: null })]).state, 'running');
  assert.equal(ciState([]).state, 'missing');
});

test('the package is reused only when every artifact is there, not expired, and of this commit', () => {
  const artifact = (over = {}) => ({ name: 'engine', expired: false, workflow_run: { head_sha: 'abc' }, ...over });
  assert.equal(hasArtifacts([artifact(), artifact({ name: 'api' })], ['engine', 'api'], 'abc'), true);
  assert.equal(hasArtifacts([artifact()], ['engine', 'api'], 'abc'), false);
  assert.equal(hasArtifacts([artifact({ expired: true })], ['engine'], 'abc'), false);
  assert.equal(hasArtifacts([artifact({ workflow_run: { head_sha: 'def' } })], ['engine'], 'abc'), false);
  assert.equal(hasArtifacts([artifact()], [], 'abc'), false);
  assert.equal(hasArtifacts(undefined, ['engine'], 'abc'), false);
});

test('an approval environment needs reviewers and no way around them', () => {
  const rule = { type: 'required_reviewers', reviewers: [{ type: 'Team' }] };
  assert.equal(approvalProblem('Gate', { protection_rules: [rule], can_admins_bypass: false }), '');
  assert.match(approvalProblem('Gate', { protection_rules: [], can_admins_bypass: false }), /no required reviewers/);
  assert.match(approvalProblem('Gate', { protection_rules: [{ ...rule, reviewers: [] }], can_admins_bypass: false }), /no required/);
  assert.match(approvalProblem('Gate', { protection_rules: [rule], can_admins_bypass: true }), /skip the approval/);
  assert.match(approvalProblem('Gate', { protection_rules: [rule] }), /skip the approval/);
  assert.match(approvalProblem('Gate', undefined), /no required reviewers/);
});

test('each refusal says what to do', () => {
  assert.match(ciProblem({ state: 'missing' }, target), /No CI run .* v1\.2\.0/);
  assert.match(ciProblem({ state: 'running', run: run() }, target), /still running/);
  assert.match(ciProblem({ state: 'failed', run: run({ conclusion: 'cancelled' }) }, target), /"cancelled"/);
});
