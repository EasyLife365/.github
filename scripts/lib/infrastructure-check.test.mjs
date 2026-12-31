import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedFiles, folderOf, howToProvision, infrastructureFiles, infrastructureProblem, isOlderRelease, recordsOf, ringLetter, unrecordedRun } from './infrastructure-check.mjs';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const MID = 'c'.repeat(40);
const folder = '_devops/automation/infrastructure';
const script = `${folder}/provision-environment-prod-locally.ps1`;
const newestRecord = (deployments) => recordsOf(deployments)[0];
const record = (state, tag, commit, minute, result = 'Succeeded') => ({ name: `${state}-${tag}-${commit.slice(0, 12)}`, timestamp: `2026-12-30T10:${minute}:00.123456+00:00`, state: result });
const blob = (path, sha) => ({ type: 'blob', path, sha });

test('the ring comes from the name of the environment', () => {
  assert.deepEqual(['Development', 'INsiders', 'Approvals-Production', 'Deployment Approval', 'Preproduction', undefined].map(ringLetter), ['d', 'i', 'p', '', '', '']);
});

test('the newest record counts, and other deployments are ignored', () => {
  assert.equal(newestRecord([]), undefined);
  assert.equal(newestRecord([{ name: 'product_v1.0.0_x_main', timestamp: '2026-12-30T10:00:00Z', state: 'Succeeded' }]), undefined);
  const newest = newestRecord([record('provisioned', 'v1.0.0', OLD, '01'), record('provisioned', 'v1.1.0', NEW, '09'), record('provisioning', 'v1.1.0', NEW, '05')]);
  assert.deepEqual([newest.tag, newest.commit, newest.finished], ['v1.1.0', NEW.slice(0, 12), true]);
});

test('a run that did not finish hides the record before it', () => {
  assert.equal(newestRecord([record('provisioned', 'v1.0.0', OLD, '01'), record('provisioning', 'v1.1.0', NEW, '05')]).finished, false);
  assert.equal(newestRecord([record('provisioned', 'v1.0.0', OLD, '05'), record('provisioning', 'v1.0.0', OLD, '05')]).finished, false);
  assert.equal(newestRecord([record('provisioned', 'v1.0.0', OLD, '01', 'Running')]).finished, false);
});

test('a record without a readable time stops', () => {
  assert.throws(() => newestRecord([record('provisioned', 'v1.0.0', OLD, '01'), { ...record('provisioning', 'v1.1.0', NEW, '05'), timestamp: null }]), /no time/);
});

test('a provisioning step after the record is a run without a record', () => {
  const latest = newestRecord([record('provisioned', 'v1.1.0', NEW, '05')]);
  const at = (name, minute) => ({ name, timestamp: `2026-12-30T10:${minute}:00Z`, state: 'Succeeded' });
  assert.equal(unrecordedRun([at('app-alerts-abc', '04'), at('app-alerts-abc', '05')], latest, 'app'), '');
  assert.equal(unrecordedRun([at('app-alerts-abc', '06')], latest, 'app'), 'app-alerts-abc');
  // What others leave in the same group: Azure Policy, the steps of another product, the portal, and the records.
  for (const name of ['PolicyDeployment_123', 'assignKeyVaultCertificateOfficer-abc', 'other-roles-abc', 'apples-abc', 'Microsoft.Web-FunctionApp-1', 'provisioned-v1.1.0-bbbbbbbbbbbb']) assert.equal(unrecordedRun([at(name, '09')], latest, 'app'), '', name);
  assert.equal(unrecordedRun([at('app-alerts-abc', '06')], latest, ''), '');
});

test('the whole folder counts, except the parameter files of other rings', () => {
  const tree = [
    ...['main.bicep', 'provision-environment.ps1', 'config/main.parameters-d.json', 'config/main.parameters-p.json', 'config/main.parameters-i-ne.json', 'config/main.parameters-p-ne.json'].map((name) => blob(`${folder}/${name}`, '1')),
    blob(`${folder}-other/main.bicep`, '1'),
    blob('appsettings.json', '1'),
    { type: 'tree', path: `${folder}/config`, sha: '1' },
  ];
  assert.deepEqual(
    infrastructureFiles(tree, folder, 'p').map((line) => line.split(' ')[0].slice(folder.length + 1)),
    ['main.bicep', 'provision-environment.ps1', 'config/main.parameters-p.json', 'config/main.parameters-p-ne.json'],
  );
});

test('tests and Markdown files do not count', () => {
  const tree = ['tests/Test-ProvisionEnvironment.ps1', 'bicep/alerts/README.md', 'bicep/latests.bicep'].map((path) => blob(`${folder}/${path}`, '1'));
  assert.deepEqual(infrastructureFiles(tree, folder, 'p'), [`${folder}/bicep/latests.bicep 1`]);
});

test('changed, added and removed files are named once', () => {
  assert.deepEqual(changedFiles(['a 1', 'b 1', 'c 1'], ['a 1', 'b 2', 'd 1']), ['b', 'c', 'd']);
  assert.deepEqual(changedFiles(['a 1'], ['a 1']), []);
});

test('only a script under _devops names the folder', () => {
  assert.equal(folderOf(script), folder);
  for (const wrong of [undefined, '', 'x.ps1', '_devops/../x/y.ps1', '/_devops/a/b.ps1', '_devops/a/b.sh', '_devops/a/b c.ps1']) assert.equal(folderOf(wrong), '');
});

test('the error names both tags and the command', () => {
  const problem = infrastructureProblem({ record: { finished: true, tag: 'v1.21.8' }, changed: ['a', 'b', 'c', 'd', 'e', 'f'], refName: 'v1.22.5', ring: 'Production' });
  assert.match(problem, /from v1\.21\.8, and v1\.22\.5 .*a, b, c, d, e and 1 more/);
  assert.match(howToProvision({ refName: 'v1.22.5', isRelease: true, script, ring: 'Production' }), /git switch --detach v1\.22\.5, then \.\/_devops.*prod-locally\.ps1/);
  assert.match(howToProvision({ refName: 'main', isRelease: false, script, ring: 'Development' }), /main is not a release tag/);
});

// The whole script against a small GitHub.
async function check({ records, ref = 'refs/tags/v1.22.5', trees, oldSha = OLD, comparison, env = {} }) {
  const answers = {
    [`/repos/o/r/commits/${OLD.slice(0, 12)}`]: { sha: oldSha, commit: { tree: { sha: 'told' } } },
    [`/repos/o/r/commits/${NEW}`]: { sha: NEW, commit: { tree: { sha: 'tnew' } } },
    [`/repos/o/r/compare/${OLD}...${NEW}?per_page=1`]: comparison && { status: comparison },
    [`/repos/o/r/compare/${NEW}...${NEW}?per_page=1`]: { status: 'identical' },
    [`/repos/o/r/commits/${NEW.slice(0, 12)}`]: { sha: NEW, commit: { tree: { sha: 'tnew' } } },
    [`/repos/o/r/commits/${MID.slice(0, 12)}`]: { sha: MID, commit: { tree: { sha: 'tmid' } } },
    '/repos/o/r/git/trees/tmid?recursive=1': { tree: trees?.[2] ?? [] },
    '/repos/o/r/git/trees/told?recursive=1': { tree: trees?.[0] ?? [blob(`${folder}/main.bicep`, '1')] },
    '/repos/o/r/git/trees/tnew?recursive=1': { tree: trees?.[1] ?? [blob(`${folder}/main.bicep`, '1')], truncated: trees?.truncated },
  };
  const server = createServer((request, response) => {
    const answer = answers[request.url];
    response.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const directory = mkdtempSync(join(tmpdir(), 'infrastructure-check-'));
  const file = join(directory, 'records.json');
  writeFileSync(file, typeof records === 'string' ? records : JSON.stringify(records));
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../infrastructure-check.mjs', import.meta.url))], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GH_TOKEN: 't', REPOSITORY: 'o/r', SHA: NEW,
        REF_NAME: ref.split('/').pop(), GITHUB_REF: ref, RING: 'Production', PROVISION_SCRIPT: script, RECORDS_FILE: file, RETRY_SECONDS: '0', ...env,
      },
    });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    return { code: await new Promise((resolve) => child.on('close', resolve)), output };
  } finally {
    server.close();
  }
}

const provisioned = [record('provisioned', 'v1.21.8', OLD, '01')];
const stops = (result, pattern) => {
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, pattern);
  assert.match(result.output, /^::error .*Nothing was deployed\.$/m);
};

test('identical infrastructure of an older tag passes and names the tag', async () => {
  const result = await check({ records: provisioned });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /provisioned from v1\.21\.8/);
});

test('an older tag with other infrastructure stops', async () => {
  stops(await check({ records: provisioned, trees: [[blob(`${folder}/main.bicep`, '1')], [blob(`${folder}/main.bicep`, '2')]] }), /v1\.21\.8.*v1\.22\.5.*main\.bicep.*git switch --detach v1\.22\.5/);
});

const newer = [record('provisioned', 'v1.23.0', OLD, '01')];
const different = [[blob(`${folder}/main.bicep`, '1')], [blob(`${folder}/main.bicep`, '2')]];
const passesWithWarning = (result, pattern) => {
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /^::warning title=Going back/m);
  assert.match(result.output, pattern);
};

// The emergency reason turned a stop into a warning. It is not the warning for going back, which needs a proof.
const setAside = (result, pattern) => {
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /^::warning title=Emergency deployment without the infrastructure check::.*Emergency reason: Sign-in fails$/m);
  assert.match(result.output, pattern);
  assert.doesNotMatch(result.output, /::error|Going back to|Re-run all jobs|Nothing was deployed/);
};

test('versions are compared as numbers', () => {
  assert.deepEqual([['v6.9.0', 'v6.10.0'], ['v6.1.9', 'v6.2.0'], ['v5.9.9', 'v6.0.0']].map(([a, b]) => [isOlderRelease(a, b), isOlderRelease(b, a)]), [[true, false], [true, false], [true, false]]);
  for (const [a, b] of [['v1.0.0', 'v1.0.0'], ['main', 'v1.0.0'], ['v1.0.0-rc1', 'v1.0.1'], ['v1.0.0', undefined]]) assert.equal(isOlderRelease(a, b), false, `${a} ${b}`);
});

const reason = { EMERGENCY_REASON: 'Sign-in fails' };

test('going back needs no provisioning, with an emergency reason', async () => {
  const older = { records: newer, trees: different, comparison: 'behind' };
  passesWithWarning(await check({ ...older, env: reason }), /v1\.23\.0.*main\.bicep.*Sign-in fails/);
  passesWithWarning(await check({ ...older, env: { ...reason, RING: 'Insiders' } }), /Insiders was provisioned/);
  stops(await check(older), /two ways.*emergency reason.*Provision Production from v1\.22\.5/);
});

test('a hotfix made after the newer release passes only when the ring was provisioned from it before', async () => {
  const hotfix = { trees: different, comparison: 'diverged', env: reason };
  setAside(await check({ ...hotfix, records: newer }), /different infrastructure/);
  passesWithWarning(await check({ ...hotfix, records: [record('provisioned', 'v1.22.5', NEW, '00'), ...newer] }), /v1\.22\.5 is older/);
});

test('going back to a hotfix that changed no infrastructure and has no record of its own', async () => {
  const records = [record('provisioned', 'v1.22.4', MID, '00'), ...newer];
  const same = [blob(`${folder}/main.bicep`, '2')];
  passesWithWarning(await check({ records, trees: [...different, same], comparison: 'diverged', env: reason }), /v1\.22\.5 is older/);
  setAside(await check({ records, trees: [...different, [blob(`${folder}/main.bicep`, '3')]], comparison: 'diverged', env: reason }), /different infrastructure/);
});

test('an old record that cannot be read does not block the way back', async () => {
  const records = [record('provisioned', 'v1.20.0', 'e'.repeat(40), '00'), ...newer];
  passesWithWarning(await check({ records, trees: different, comparison: 'behind', env: reason }), /v1\.22\.5 is older/);
  const later = [record('provisioned', 'v1.22.4', MID, '00'), record('provisioned', 'v1.23.0', OLD, '02'), record('provisioned', 'v1.22.9', 'e'.repeat(40), '01')];
  passesWithWarning(await check({ records: later, trees: [...different, different[1]], comparison: 'diverged', env: reason }), /v1\.22\.5 is older/);
  setAside(await check({ records, trees: different, comparison: 'diverged', env: reason }), /different infrastructure/);
});

test('a newer provisioning that failed does not block the way back to what was there', async () => {
  const failed = record('provisioning', 'v1.23.0', OLD, '05');
  const result = await check({ records: [record('provisioned', 'v1.22.5', NEW, '01'), failed], comparison: 'diverged', env: reason });
  passesWithWarning(result, /v1\.23\.0 has not finished, so its infrastructure may be only partly/);
  assert.doesNotMatch(result.output, /wait for it/);
});

test('after a failed provisioning the last finished one is read from its commit, never from a name', async () => {
  const records = [record('provisioned', 'v1.22.9', OLD, '01'), record('provisioning', 'v1.23.0', NEW, '05')];
  passesWithWarning(await check({ records, trees: different, comparison: 'behind', env: reason }), /has not finished/);
  setAside(await check({ records, trees: different, comparison: 'diverged', env: reason }), /has not finished/);
  setAside(await check({ records, comparison: 'behind', oldSha: 'd'.repeat(40), env: reason }), /is not a commit/);
});

test('a run without a record before the failed provisioning stops, its own steps do not', async () => {
  const step = (minute) => ({ name: 'app-alerts-abc', timestamp: `2026-12-30T10:${minute}:00Z`, state: 'Succeeded' });
  const records = [record('provisioned', 'v1.22.5', NEW, '01'), record('provisioning', 'v1.23.0', OLD, '05')];
  const env = { ...reason, PROVISION_STEP: 'app' };
  passesWithWarning(await check({ records: [...records, step('06')], env }), /has not finished/);
  setAside(await check({ records: [...records, step('03')], env }), /has not finished.*app-alerts-abc ran before this attempt/);
  stops(await check({ records: [...records, step('03')], env: { PROVISION_STEP: 'app' } }), /has not finished.*app-alerts-abc ran before this attempt.*Provision Production from v1\.22\.5/);
});

test('without a reason the error after a failed provisioning names the two ways only', async () => {
  const result = await check({ records: [record('provisioned', 'v1.22.5', NEW, '01'), record('provisioning', 'v1.23.0', OLD, '05')] });
  stops(result, /only partly in place\. Make sure that no provisioning is running\. You have two ways/);
  assert.doesNotMatch(result.output, /wait for it/);
});

test('a version between the last finished and a failed provisioning stops', async () => {
  const failed = record('provisioning', 'v1.23.0', NEW, '05');
  for (const [env, expected] of [[reason, setAside], [{}, stops]]) {
    expected(await check({ records: [record('provisioned', 'v1.21.8', OLD, '01'), failed], comparison: 'ahead', env }), /has not finished/);
    expected(await check({ records: [failed], comparison: 'behind', env }), /has not finished/);
  }
});

test('only an emergency reason lets a newer version onto older infrastructure', async () => {
  for (const [env, expected] of [[reason, setAside], [{}, stops], [{ EMERGENCY_REASON: ' \u00a0\n' }, stops]]) {
    expected(await check({ records: provisioned, trees: different, comparison: 'ahead', env }), /v1\.21\.8.*main\.bicep/);
    // Also when the ring once had the newer version and was provisioned back.
    expected(await check({ records: [record('provisioned', 'v1.22.5', NEW, '00'), ...provisioned], trees: different, comparison: 'ahead', env }), /v1\.21\.8/);
  }
});

test('an emergency reason sets every problem aside, but only on a release tag', async () => {
  const env = { ...reason, PROVISION_STEP: 'app' };
  const older = { records: newer, trees: different, comparison: 'behind', env };
  setAside(await check({ ...older, records: [] }), /provisioned from a tag once/);
  setAside(await check({ ...older, records: [...newer, { name: 'app-alerts-abc', timestamp: '2026-12-30T10:07:00Z', state: 'Succeeded' }] }), /provisioned again/);
  setAside(await check({ ...older, comparison: undefined }), /Could not read compare/);
  setAside(await check({ ...older, records: 'no json' }), /records of Production could not be read/);
  setAside(await check({ ...older, env: { ...env, RECORDS_FILE: 'missing.json', PROVISION_ARGUMENTS: '-Phase Environment' } }), /could not be read from Azure: see the az error.*with `\.\/_devops.*prod-locally\.ps1 -Phase Environment`\./);
  setAside(await check({ ...older, env: { ...env, PROVISION_SCRIPT: '../x.ps1' } }), /provision-script must be/);
  for (const ref of ['refs/heads/v1.22.5', 'refs/tags/v1.22.5-rc1']) stops(await check({ ...older, ref }), /not a release tag/);
});

test('an emergency reason changes nothing when the infrastructure is the same', async () => {
  const result = await check({ records: provisioned, env: reason });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /does not need to be provisioned again/);
  assert.doesNotMatch(result.output, /::warning/);
});

test('the workflows pass the reason on to the check', () => {
  const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8').replace(/\r/g, '');
  assert.match(read('deployment_gate_v2.yml').split('uses: ./.github/workflows/infrastructure_check.yml')[1], /emergency-reason: \$\{\{ inputs\.emergency-reason \}\}/);
  // Both steps that can stop the deployment know the reason: the one that reads Azure and the one that compares.
  for (const part of read('infrastructure_check.yml').split('- name: Read the provisioning records')[1].split('id: compare')) assert.match(part, /EMERGENCY_REASON: \$\{\{ inputs\.emergency-reason \}\}/);
});

test('no record, an unfinished run and a branch stop', async () => {
  stops(await check({ records: [] }), /provisioned from a tag once/);
  stops(await check({ records: [...provisioned, record('provisioning', 'v1.22.5', NEW, '05')] }), /from v1\.22\.5 has not finished/);
  stops(await check({ records: [], ref: 'refs/heads/main' }), /main is not a release tag/);
});

test('a later run without a record stops', async () => {
  stops(await check({ records: [...provisioned, { name: 'app-alerts-abc', timestamp: '2026-12-30T10:07:00Z', state: 'Succeeded' }], env: { PROVISION_STEP: 'app' } }), /provisioned again after v1\.21\.8.*app-alerts-abc.*git switch --detach v1\.22\.5/);
});

test('the message names the arguments the script needs, and a tag with a suffix is no release', async () => {
  stops(await check({ records: [], env: { PROVISION_ARGUMENTS: '-Phase Environment' } }), /locally\.ps1 -Phase Environment\. Then/);
  stops(await check({ records: [], ref: 'refs/tags/v1.22.5-rc1' }), /not a release tag/);
});

test('whatever cannot be read stops', async () => {
  stops(await check({ records: provisioned, oldSha: 'd'.repeat(40) }), /is not a commit/);
  stops(await check({ records: 'no json' }), /JSON/);
  stops(await check({ records: [], env: { RECORDS_FILE: 'missing.json', EMERGENCY_REASON: ' ', PROVISION_ARGUMENTS: '-Phase Environment' } }), /could not be read from Azure: see the az error.*do that first with `\.\/_devops.*locally\.ps1 -Phase Environment`/);
  stops(await check({ records: [record('provisioned', 'v1.0.0', 'e'.repeat(40), '01')] }), /Could not read commits/);
  stops(await check({ records: provisioned, trees: { 1: [blob(`${folder}/main.bicep`, '1')], truncated: true } }), /cut off/);
  stops(await check({ records: provisioned, trees: [[], []] }), /has no files/);
  stops(await check({ records: provisioned, env: { RING: 'Deployment Approval' } }), /environment must be/);
  stops(await check({ records: provisioned, env: { PROVISION_SCRIPT: '../x.ps1' } }), /provision-script must be/);
});

test('nothing is checked on Development, whichever workflow asks', () => {
  const workflow = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.match(workflow('deployment_gate_v2').split('  infrastructure:\n')[1], /^ {4}if: .*!endsWith\(inputs\.environment, 'Development'\) && /m);
  const [first, ...others] = workflow('infrastructure_check').split('    steps:\n')[1].split(/^ {6}- name: /m).filter((step) => step.trim());
  assert.match(first, /if: \$\{\{ endsWith\(inputs\.environment, 'Development'\) \}\}\n\s+run: echo "attempt=/);
  assert.equal(others.length, 4);
  for (const step of others) assert.match(step, /if: \$\{\{ !endsWith\(inputs\.environment, 'Development'\) \}\}/, step);
  assert.match(workflow('infrastructure_check'), /attempt: \$\{\{ steps\.compare\.outputs\.attempt \|\| steps\.development\.outputs\.attempt \}\}/);
});

test('the workflows stop the deploy jobs and ask for no approval of their own', () => {
  const workflow = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const v2 = workflow('deployment_gate_v2');
  assert.match(v2, /needs: gate/);
  assert.match(v2, /if: .*inputs\.approval-environment == '' \|\| needs\.gate\.outputs\.approved-attempt == github\.run_attempt/);
  assert.match(v2, /approved-attempt[\s\S]*jobs\.gate\.outputs\.approved-attempt/);
  // Every input of the gate is passed on, so a caller can change from the one to the other.
  const inputs = (text) => [...text.slice(text.indexOf('    inputs:'), text.indexOf('    outputs:')).matchAll(/^ {6}([\w-]+):$/gm)].map((match) => match[1]);
  const passed = inputs(workflow('deployment_gate'));
  assert.ok(passed.length >= 5);
  for (const name of passed) assert.ok(v2.includes(`      ${name}: \${{ inputs.${name} }}`), name);
  // No GitHub deployment is recorded: the release tools read the newest one as what the ring runs.
  assert.match(workflow('infrastructure_check'), /deployment: false/);
});
