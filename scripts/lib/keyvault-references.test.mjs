import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  collapseReferences,
  formatReferences,
  isResolved,
  missingApps,
  parseArgs,
  paths,
  selectSites,
  syncReferences,
} from './keyvault-references.mjs';

const SUB = '887ea4db-f146-4e3a-b8a8-fce247f0ac62';
const site = (name) => ({ id: `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Web/sites/${name}`, name, kind: 'functionapp,linux' });
const ref = (name, status = 'Resolved', details = '') => ({
  name,
  properties: { status, details, reference: `@Microsoft.KeyVault(SecretUri=https://vault.vault.azure.net/secrets/${name}/)` },
});

/**
 * A fake Resource Manager: answers[siteName] is a list of answers, one per call to the site (GET first, then
 * each refresh); the last one repeats. Records every call.
 */
function fakeClient(answers) {
  const calls = [];
  const counters = new Map();
  const answer = (method, path) => {
    calls.push(`${method} ${path}`);
    const name = path.match(/\/sites\/([^/]+)\/config/)[1];
    const list = answers[name];
    const i = counters.get(name) ?? 0;
    counters.set(name, i + 1);
    return { value: list[Math.min(i, list.length - 1)] };
  };
  return { calls, get: async (p) => answer('GET', p), post: async (p) => answer('POST', p) };
}

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

const run = (client, sites, extra = {}) => {
  const clock = fakeClock();
  const lines = [];
  return syncReferences({
    client,
    sites,
    checkOnly: false,
    timeoutSeconds: 120,
    intervalSeconds: 30,
    ...clock,
    log: (l) => lines.push(l),
    ...extra,
  }).then((r) => ({ ...r, lines, clock }));
};

test('parseArgs reads the options and applies the defaults', () => {
  const { options } = parseArgs(['--subscription', SUB, '--resource-group', 'rg-el-d-eu-api-we', '--resource-group', 'rg-el-d-eu-eng-we', '--app', 'el-d-api-portal-we']);
  assert.deepEqual(options.resourceGroups, ['rg-el-d-eu-api-we', 'rg-el-d-eu-eng-we']);
  assert.deepEqual(options.apps, ['el-d-api-portal-we']);
  assert.equal(options.checkOnly, false);
  assert.equal(options.timeoutSeconds, DEFAULTS.timeoutSeconds);
  assert.equal(options.restartWaitSeconds, DEFAULTS.restartWaitSeconds);

  const second = parseArgs(['--subscription', SUB, '--resource-group', 'rg', '--check-only', '--timeout', '60', '--interval', '5', '--restart-wait', '0']).options;
  assert.equal(second.checkOnly, true);
  assert.equal(second.timeoutSeconds, 60);
  assert.equal(second.intervalSeconds, 5);
  assert.equal(second.restartWaitSeconds, 0);
});

test('parseArgs refuses what would call the wrong place or nothing at all', () => {
  const cases = [
    [['--resource-group', 'rg'], /subscription id/],
    [['--subscription', 'el-dev-collab', '--resource-group', 'rg'], /subscription id/],
    [['--subscription', SUB], /at least one --resource-group/],
    [['--subscription', SUB, '--resource-group', 'rg/../../other'], /not a resource group name/],
    [['--subscription', SUB, '--resource-group', 'rg.'], /not a resource group name/],
    [['--subscription', SUB, '--resource-group', 'rg', '--app', 'a/b'], /not an app name/],
    [['--subscription', SUB, '--resource-group', 'rg', '--timeout', '-1'], /whole number/],
    [['--subscription', SUB, '--resource-group', 'rg', '--interval', '0'], /at least 1 second/],
    [['--subscription', SUB, '--resource-group', 'rg', '--force'], /Unknown argument/],
    [['--subscription', SUB, '--resource-group'], /not a resource group name/],
  ];
  for (const [argv, message] of cases) {
    const result = parseArgs(argv);
    assert.ok(result.error, `expected an error for ${argv.join(' ')}`);
    assert.match(result.error, message, argv.join(' '));
  }
  assert.deepEqual(parseArgs(['--help']), { help: true });
});

test('a Flex Consumption duplicate is folded into its setting and counted once', () => {
  const collapsed = collapseReferences([ref('SendGrid'), ref('APPSETTING_SendGrid'), ref('Cache'), ref('APPSETTING_Cache')]);
  assert.deepEqual(collapsed.map((r) => r.setting), ['Cache', 'SendGrid']);
  assert.equal(isResolved(collapsed), true);
});

test('when the two copies disagree, the one that is not resolved wins', () => {
  const collapsed = collapseReferences([ref('Cert'), ref('APPSETTING_Cert', 'AccessToKeyVaultDenied', 'denied')]);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].status, 'AccessToKeyVaultDenied');
  assert.equal(isResolved(collapsed), false);
});

test('a setting that only starts with APPSETTING_ is kept as it is', () => {
  const collapsed = collapseReferences([ref('APPSETTING_Only')]);
  assert.deepEqual(collapsed.map((r) => r.setting), ['APPSETTING_Only']);
  assert.deepEqual(collapseReferences(undefined), []);
  assert.equal(collapseReferences([{ name: 'X', properties: {} }])[0].status, 'Unknown');
});

test('the log line names the app, the setting and the status, never a value', () => {
  const lines = formatReferences('app', collapseReferences([ref('A'), ref('B', 'SecretNotFound', 'missing')]));
  assert.deepEqual(lines, ['ok   app A: Resolved', 'FAIL app B: SecretNotFound (missing)']);
});

test('paths go to the documented endpoints and encode the resource group', () => {
  assert.equal(paths.sites(SUB, 'rg(x)'), `/subscriptions/${SUB}/resourceGroups/rg(x)/providers/Microsoft.Web/sites?api-version=2024-04-01`);
  assert.equal(paths.refresh('/s/x'), '/s/x/config/configreferences/appsettings/refresh?api-version=2022-03-01');
  assert.equal(paths.references('/s/x'), '/s/x/config/configreferences/appsettings?api-version=2022-03-01');
});

test('selectSites filters on --app without regard to case, and missingApps names what is not there', () => {
  const sites = [site('b-app'), site('A-app')];
  assert.deepEqual(selectSites(sites, []).map((s) => s.name), ['A-app', 'b-app']);
  assert.deepEqual(selectSites(sites, ['a-APP']).map((s) => s.name), ['A-app']);
  assert.deepEqual(missingApps(sites, ['a-app', 'c-app']), ['c-app']);
});

test('every app with references is refreshed once, an app without references is skipped and never refreshed', async () => {
  const client = fakeClient({
    api: [[ref('Cert'), ref('Cache')]],
    web: [[]],
  });
  const { unresolved, results, lines, clock } = await run(client, [site('api'), site('web')]);
  assert.deepEqual(unresolved, []);
  assert.deepEqual(client.calls.filter((c) => c.startsWith('POST')).map((c) => c.match(/sites\/([^/]+)/)[1]), ['api']);
  assert.equal(results.find((r) => r.name === 'web').skipped, true);
  assert.equal(results.find((r) => r.name === 'api').refreshed, true);
  assert.ok(lines.includes('skip web: no Key Vault references'));
  assert.equal(clock.now(), 0, 'nothing to wait for');
});

test('a reference that resolves before the timeout passes: the role became effective', async () => {
  const denied = [ref('Cert', 'AccessToKeyVaultDenied', 'denied')];
  const client = fakeClient({ api: [denied, denied, denied, [ref('Cert')]] });
  const { unresolved, lines, clock } = await run(client, [site('api')]);
  assert.deepEqual(unresolved, []);
  // GET, then the first refresh, then two more refreshes 30 s apart.
  assert.equal(client.calls.filter((c) => c.startsWith('POST')).length, 3);
  assert.equal(clock.now(), 60_000);
  assert.ok(lines.some((l) => l.startsWith('waiting 30s for 1 app(s)')));
  assert.ok(lines.includes('ok   api Cert: Resolved'));
});

test('a reference still not resolved at the timeout is reported, and the wait never runs past the timeout', async () => {
  const client = fakeClient({ api: [[ref('Cert', 'SecretNotFound', 'missing')]], ok: [[ref('Cache')]] });
  const { unresolved, clock } = await run(client, [site('api'), site('ok')], { timeoutSeconds: 100 });
  assert.deepEqual(unresolved.map((u) => u.name), ['api']);
  assert.equal(unresolved[0].references[0].status, 'SecretNotFound');
  assert.ok(clock.now() <= 100_000, `waited ${clock.now()} ms`);
  // Only the failing app is refreshed again; the resolved one is refreshed once.
  const posts = client.calls.filter((c) => c.startsWith('POST'));
  assert.equal(posts.filter((c) => c.includes('/sites/ok/')).length, 1);
  assert.equal(posts.filter((c) => c.includes('/sites/api/')).length, 1 + 3);
});

test('check-only reads once, refreshes nothing and reports what is not resolved', async () => {
  const client = fakeClient({ api: [[ref('Cert', 'AccessToKeyVaultDenied', 'denied')]], ok: [[ref('Cache'), ref('APPSETTING_Cache')]] });
  const { unresolved, results, clock } = await run(client, [site('api'), site('ok')], { checkOnly: true });
  assert.equal(client.calls.some((c) => c.startsWith('POST')), false);
  assert.deepEqual(unresolved.map((u) => u.name), ['api']);
  assert.equal(results.some((r) => r.refreshed), false);
  assert.equal(clock.now(), 0);
});

test('an error answer from Azure is not swallowed', async () => {
  const client = { get: async () => { throw new Error('GET x: 403 AuthorizationFailed'); }, post: async () => ({}) };
  await assert.rejects(run(client, [site('api')]), /403/);
});
