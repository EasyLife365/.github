import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approvalProblem,
  ciProblem,
  ciState,
  escapeCommand,
  hasArtifacts,
  isReleaseTag,
  parseNames,
  plainText,
  runsOf,
} from './deployment-gate.mjs';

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

test('a typed reason becomes one line of plain text', () => {
  for (const nothing of [undefined, '', '  ', '\n\t', '\u200b', '\u3164 \u2800', '\u034f\ufe0f']) assert.equal(plainText(nothing), '');
  assert.equal(plainText(' sign-in\r\nis  down '), 'sign-in is down');
  assert.equal(plainText('a\n::error::b'), 'a ::error::b');
  assert.equal(plainText('a `b` ##[add-mask]c'), "a 'b' ## [add-mask]c");
  assert.equal(plainText('a\u202eb'), 'a b');
  assert.equal([...plainText('\u{1F525}'.repeat(400))].length, 300);
  assert.equal(escapeCommand('100%0A\n'), '100%250A%0A');
});

test('only a version tag is a release tag', () => {
  for (const ref of ['refs/tags/v1.2.0', 'refs/tags/v10.0.12']) assert.equal(isReleaseTag(ref), true);
  for (const ref of [undefined, '', 'v1.2.0', 'refs/heads/main', 'refs/heads/v1.2.0', 'refs/tags/v1.2', 'refs/tags/v1.2.0/x', 'refs/tags/test', 'refs/heads/refs/tags/v1.2.0']) {
    assert.equal(isReleaseTag(ref), false, ref);
  }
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
  const inHours = (hours) => new Date(Date.now() + hours * 3600_000).toISOString();
  assert.equal(hasArtifacts([artifact({ expires_at: inHours(48) })], ['engine'], 'abc'), true);
  assert.equal(hasArtifacts([artifact({ expires_at: inHours(2) })], ['engine'], 'abc'), false);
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

// The script itself, against a server that answers like GitHub.
const script = fileURLToPath(new URL('../deployment-gate.mjs', import.meta.url));
const good = { protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'Team' }] }], can_admins_bypass: false };
const artifacts = [{ name: 'engine', expired: false, workflow_run: { head_sha: 'abc' } }];

async function gate({ runs = [[run()]], environment, env = {} } = {}) {
  let reads = 0;
  const server = createServer((request, response) => {
    let body;
    if (request.url.includes('/environments/')) body = environment;
    else if (request.url.includes('/artifacts')) body = { artifacts };
    else {
      const answer = runs[Math.min(reads, runs.length - 1)];
      reads += 1;
      body = answer && { workflow_runs: answer };
    }
    response.statusCode = body ? 200 : 404;
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const folder = mkdtempSync(join(tmpdir(), 'gate-'));
  const output = join(folder, 'output');
  const summary = join(folder, 'summary');
  writeFileSync(output, '');
  writeFileSync(summary, '');
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REF: 'refs/tags/v1.2.0',
      GITHUB_ACTOR: 'octocat',
      GITHUB_TRIGGERING_ACTOR: 'octocat',
      EMERGENCY_REASON: '',
      GITHUB_RUN_ATTEMPT: '3',
      GH_TOKEN: 'none',
      REPOSITORY: 'o/r',
      SHA: 'abc',
      REF_NAME: 'v1.2.0',
      CI_WORKFLOW: 'ci.yml',
      REQUIRE_GREEN_CI: 'true',
      PACKAGE_ARTIFACTS: 'engine',
      APPROVAL_ENVIRONMENT: environment === undefined ? '' : 'Gate',
      POLL_SECONDS: '0.01',
      RETRY_SECONDS: '0.01',
      ...env,
    },
  });
  let text = '';
  child.stdout.on('data', (chunk) => (text += chunk));
  child.stderr.on('data', (chunk) => (text += chunk));
  const code = await new Promise((resolve) => child.on('close', resolve));
  server.close();
  return { code, text, reads, output: readFileSync(output, 'utf8'), summary: readFileSync(summary, 'utf8') };
}
const running = run({ status: 'in_progress', conclusion: null });

test('the gate waits for a CI run that is still going, then names it and the attempt', async () => {
  const result = await gate({ runs: [[running], [running], [run()]], environment: good });
  assert.equal(result.code, 0, result.text);
  assert.equal(result.reads, 3);
  assert.equal(result.output, 'run-id=1\nattempt=3\nemergency=false\n');
});

test('the gate stops, and writes no output, when a ring is not ready', async () => {
  for (const [options, message] of [
    [{ runs: [[]] }, /No CI run/],
    [{ runs: [[run({ conclusion: 'cancelled' })]] }, /"cancelled"/],
    [{ runs: [[running]], env: { WAIT_MINUTES: '0.001' } }, /still running/],
    [{ runs: [null] }, /GitHub answered 404/],
    [{ environment: null }, /must exist, with required reviewers/],
    [{ environment: { ...good, can_admins_bypass: true } }, /skip the approval/],
    [{ env: { CI_WORKFLOW: '../x' } }, /file name of a workflow/],
  ]) {
    const result = await gate(options);
    assert.equal(result.code, 1, result.text);
    assert.match(result.text, message);
    assert.match(result.text, /Nothing was deployed/);
    assert.equal(result.output, '');
  }
});

test('an emergency reason goes on without a green CI, at once, and builds the package', async () => {
  for (const [runs, state] of [
    [[[]], /No CI run was found for v1\.2\.0/],
    [[[running]], /still running/],
    [[[run({ conclusion: 'failure' })]], /ended with "failure"/],
    [[[run({ conclusion: 'cancelled' })]], /ended with "cancelled"/],
    [[null], /could not be read/],
  ]) {
    const result = await gate({ runs, environment: good, env: { EMERGENCY_REASON: 'sign-in is down' } });
    assert.equal(result.code, 0, result.text);
    assert.equal(result.reads, 1);
    assert.equal(result.output, 'run-id=\nattempt=3\nemergency=true\n');
    assert.match(result.text, /::warning title=Emergency deployment::Started by octocat; a green CI is not required\. Reason: sign-in is down/);
    assert.match(result.summary, /Emergency deployment.*octocat.*`sign-in is down`/);
    assert.match(result.summary, state);
  }
});

test('an emergency deployment still takes the package of a green CI run', async () => {
  const result = await gate({ environment: good, env: { EMERGENCY_REASON: 'sign-in is down' } });
  assert.equal(result.output, 'run-id=1\nattempt=3\nemergency=true\n', result.text);
  assert.match(result.summary, /Emergency deployment/);
  assert.equal(result.summary.split('is green').length, 2);
});

test('an emergency reason does not replace the approval', async () => {
  for (const [environment, message] of [
    [null, /must exist, with required reviewers/],
    [{ ...good, can_admins_bypass: true }, /skip the approval/],
    [{ ...good, protection_rules: [] }, /no required reviewers/],
  ]) {
    const result = await gate({ environment, env: { EMERGENCY_REASON: 'sign-in is down' } });
    assert.equal(result.code, 1, result.text);
    assert.match(result.text, message);
    assert.equal(result.output, '');
  }
});

test('an emergency deployment runs from a release tag only', async () => {
  for (const GITHUB_REF of ['refs/heads/main', 'refs/heads/v1.2.0', 'refs/tags/test', '']) {
    const result = await gate({ runs: [[]], environment: good, env: { EMERGENCY_REASON: 'sign-in is down', GITHUB_REF } });
    assert.equal(result.code, 1, result.text);
    assert.match(result.text, /release tag .* only/);
    assert.equal(result.output, '');
  }
});

test('a re-run names the person who gave the reason and the one who ran it again', async () => {
  const result = await gate({ environment: good, env: { EMERGENCY_REASON: 'sign-in is down', GITHUB_TRIGGERING_ACTOR: 'hubot' } });
  assert.match(result.summary, /Started by octocat, run again by hubot/);
});

test('a reason does nothing where no green CI is required', async () => {
  const env = { EMERGENCY_REASON: 'sign-in is down', REQUIRE_GREEN_CI: 'false', GITHUB_REF: 'refs/heads/main' };
  const result = await gate({ runs: [[]], env });
  assert.equal(result.code, 0, result.text);
  assert.doesNotMatch(result.text + result.summary, /Emergency deployment/);
});

test('a blank emergency reason changes nothing', async () => {
  const result = await gate({ runs: [[run({ conclusion: 'failure' })]], environment: good, env: { EMERGENCY_REASON: ' \t ' } });
  assert.equal(result.code, 1, result.text);
  assert.doesNotMatch(result.text, /Emergency deployment/);
});

test('an emergency reason cannot write a workflow command or a line of its own', async () => {
  const env = { EMERGENCY_REASON: 'x\n::error::y\n##[add-mask]z %0A::notice::w' };
  const result = await gate({ runs: [[]], environment: good, env });
  assert.equal(result.code, 0, result.text);
  assert.doesNotMatch(result.text, /^::(error|notice)|##\[/m);
  assert.match(result.text, /%250A::notice::w/);
});

test('Development builds the package itself instead of stopping', async () => {
  for (const runs of [[[]], [[running]], [[run({ conclusion: 'failure' })]], [null]]) {
    const result = await gate({ runs, env: { REQUIRE_GREEN_CI: 'false' } });
    assert.equal(result.code, 0, result.text);
    assert.equal(result.reads, 1);
    assert.equal(result.output, 'run-id=\nattempt=3\nemergency=false\n');
  }
});
