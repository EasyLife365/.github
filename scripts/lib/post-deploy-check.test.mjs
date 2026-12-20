import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeCommandData } from './pipeline-alert.mjs';
import {
  appIdProblem,
  azureCliEnv,
  buildConfigurationQuery,
  cell,
  checkFrontend,
  checkHealth,
  describeFailure,
  endpointSummary,
  findingProblem,
  findMainScript,
  getOnce,
  getWithRetry,
  inputSummary,
  logSummary,
  parseDeployStart,
  parseRoleNames,
  parseUrlList,
  readConfigurationRows,
  readEndpointInputs,
  readLogInputs,
  readRunStart,
  report,
  ringName,
  signInProblem,
  urlProblem,
  verdict,
  MAX_URLS,
} from './post-deploy-check.mjs';

const now = new Date('2026-12-20T08:00:00Z');
const noWait = { sleep: async () => {}, delayMs: 0 };
const appId = '5256658f-77c1-472c-a499-450592106269';

/** A fetch that answers from a table of URL -> list of answers (the last one repeats), and records each call. */
function fakeFetch(table) {
  const calls = [];
  const cancelled = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const answers = table[url];
    if (!answers) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    const headers = new Map(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      text: async () => answer.body ?? '',
      json: async () => JSON.parse(answer.body ?? '{}'),
      body: { cancel: async () => cancelled.push(url) },
    };
  };
  return { impl, calls, cancelled };
}

const html = (body) => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body });
const js = { status: 200, headers: { 'content-type': 'application/javascript' }, body: 'export {}' };

// Inputs

test('a URL list takes lines, commas and spaces, and drops duplicates', () => {
  const { urls, problems } = parseUrlList('https://a.example.com/health\nhttps://b.example.com/health, https://a.example.com/health  ');
  assert.deepEqual(urls, ['https://a.example.com/health', 'https://b.example.com/health']);
  assert.deepEqual(problems, []);
});

test('a URL that is not https, carries credentials, names an address or has no public host is refused', () => {
  assert.equal(urlProblem('http://a.example.com/health'), 'is not https');
  assert.match(urlProblem('https://user:pw@a.example.com/health'), /credentials/);
  assert.match(urlProblem('https://10.0.0.4/health'), /IP address/);
  assert.match(urlProblem('https://[::1]/health'), /IP address/);
  assert.equal(urlProblem('https://localhost/health'), 'has no public host name');
  assert.equal(urlProblem('not a url'), 'is not a URL');
  assert.equal(urlProblem('https://api.easylife365.cloud/identity/health'), '');
  assert.equal(parseUrlList('http://a.example.com').problems.length, 1);
});

test('a URL list longer than the limit is refused', () => {
  const many = Array.from({ length: MAX_URLS + 1 }, (_, i) => `https://h${i}.example.com/health`).join('\n');
  assert.match(parseUrlList(many).problems.at(-1), /at most 30/);
});

test('role names must be plain names', () => {
  assert.deepEqual(parseRoleNames('eid-i-eng-api-ne\nel-i-api-app-we, eid-i-eng-api-ne'), { names: ['eid-i-eng-api-ne', 'el-i-api-app-we'], problems: [] });
  // The CLI refuses the whole input when any entry is refused, so a partly valid list never runs.
  const bad = parseRoleNames("eid-i-eng-api-ne x')|take 1");
  assert.deepEqual(bad.problems, ['"x\')|take" is not a role name']);
});

test('the application id must be a GUID', () => {
  assert.equal(appIdProblem(appId), '');
  assert.notEqual(appIdProblem('ai-i-we'), '');
  assert.notEqual(appIdProblem(''), '');
});

test('the ring is one line, so it cannot start a workflow command', () => {
  assert.equal(ringName('Insiders'), 'Insiders');
  assert.equal(ringName('Insiders\n::error::x'), 'Insiders ::error::x');
  assert.equal(ringName(''), 'the ring');
});

test('the deploy start must be a UTC time in the past; one more than a day back reads the last 24 hours', () => {
  assert.deepEqual(parseDeployStart('2026-12-20T07:30:00Z', now), { start: new Date('2026-12-20T07:30:00Z'), note: '' });
  assert.match(parseDeployStart('2026-12-20 07:30', now).problem, /ISO 8601/);
  assert.match(parseDeployStart('2026-12-20T07:30:00+01:00', now).problem, /ISO 8601/);
  assert.match(parseDeployStart('2026-12-20T09:30:00Z', now).problem, /in the future/);
  assert.match(parseDeployStart("2026-12-20T07:30:00Z') | take 1", now).problem, /ISO 8601/);
  const weekend = parseDeployStart('2026-12-18T07:30:00Z', now);
  assert.equal(weekend.start.toISOString(), '2026-12-19T08:00:00.000Z');
  assert.match(weekend.note, /^The deploy start 2026-12-18T07:30:00Z is more than a day back, so the last 24 hours are read.$/);
});

test('the endpoint inputs: report-only unless ENFORCE is true, and role-names needs log-environment', () => {
  const ok = readEndpointInputs({ RING: 'Insiders', HEALTH_URLS: 'https://a.example.com/health', FRONTEND_URLS: '' });
  assert.deepEqual(ok, { ring: 'Insiders', enforce: false, health: ['https://a.example.com/health'], frontends: [], problems: [], logNote: '' });
  assert.equal(readEndpointInputs({ ENFORCE: 'true', HEALTH_URLS: 'https://a.example.com/health' }).enforce, true);
  assert.equal(readEndpointInputs({ ENFORCE: 'yes', HEALTH_URLS: 'https://a.example.com/health' }).enforce, false);
  assert.deepEqual(readEndpointInputs({}).problems, ['health-urls lists no URL']);
  assert.deepEqual(readEndpointInputs({ HEALTH_URLS: 'https://a.example.com/health', ROLE_NAMES: 'eid-i-eng-api-ne' }).problems, ['role-names is set but log-environment is empty, so the logs are not read']);
  assert.deepEqual(readEndpointInputs({ HEALTH_URLS: 'https://a.example.com/health', ROLE_NAMES: 'eid-i-eng-api-ne', LOG_ENVIRONMENT: 'Insiders Check' }).problems, []);
});

test('a run that is not from a v* tag is told the logs are not read, and why', () => {
  const logs = { HEALTH_URLS: 'https://a.example.com/health', ROLE_NAMES: 'eid-i-eng-api-ne', LOG_ENVIRONMENT: 'Insiders Check' };
  assert.equal(readEndpointInputs({ ...logs, GITHUB_REF: 'refs/tags/v2.4.0' }).logNote, '');
  const branch = readEndpointInputs({ ...logs, GITHUB_REF: 'refs/heads/main' });
  assert.match(branch.logNote, /^The logs are not read: this run is from refs\/heads\/main, and the reader environment accepts runs from v\* tags only\./);
  assert.deepEqual(branch.problems, []);
  assert.equal(readEndpointInputs({ HEALTH_URLS: 'https://a.example.com/health', GITHUB_REF: 'refs/heads/main' }).logNote, '');
  const text = endpointSummary('t', [{ kind: 'health', url: 'https://a.example.com/health', ok: true, detail: '200' }], false, branch.logNote);
  assert.match(text, /The logs are not read: this run is from refs\/heads\/main/);
});

test('the log inputs collect every problem; the delay problem of the wait step is kept apart', () => {
  const ok = readLogInputs({ RING: 'Insiders', APP_INSIGHTS_APP_ID: appId, ROLE_NAMES: 'eid-i-eng-api-ne', DEPLOY_STARTED_AT: ' 2026-12-20T07:30:00Z ' });
  assert.deepEqual(ok, { ring: 'Insiders', enforce: false, appId, roleNames: ['eid-i-eng-api-ne'], startText: '2026-12-20T07:30:00Z', problems: [], delayProblem: '' });
  const bad = readLogInputs({ ENFORCE: 'true', APP_INSIGHTS_APP_ID: 'ai-i-we', DELAY_INPUT_PROBLEM: 'delay-minutes must be a whole number from 0 to 15, so the check waited 5 minutes' });
  assert.equal(bad.enforce, true);
  assert.deepEqual(bad.problems, ['role-names lists no host', 'app-insights-app-id is not an application id (a GUID)']);
  assert.equal(bad.delayProblem, 'delay-minutes must be a whole number from 0 to 15, so the check waited 5 minutes');
});

test('a sign-in that did not succeed is a problem to report', () => {
  assert.equal(signInProblem('success'), '');
  assert.equal(signInProblem(undefined), '');
  assert.match(signInProblem('failure'), /ended with failure\. The identity of the log environment needs a federated credential/);
});

test('the start of the run attempt is read from the GitHub API', async () => {
  const env = { GH_TOKEN: 't', REPOSITORY: 'EasyLife365/EasyLife365-Identity', RUN_ID: '42', RUN_ATTEMPT: '2' };
  const url = 'https://api.github.com/repos/EasyLife365/EasyLife365-Identity/actions/runs/42/attempts/2';
  const { impl, calls } = fakeFetch({ [url]: [{ status: 200, body: JSON.stringify({ run_started_at: '2026-12-20T07:30:00.123Z' }) }] });
  assert.equal(await readRunStart(env, impl), '2026-12-20T07:30:00Z');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t');
  const refused = fakeFetch({ [url]: [{ status: 403 }] });
  await assert.rejects(readRunStart(env, refused.impl), /GitHub answered 403\)\. Pass deploy-started-at, or grant the calling workflow actions: read/);
  await assert.rejects(readRunStart({ ...env, RUN_ID: '' }, impl), /the run is not named/);
});

test('the Azure CLI does not get the GitHub token', () => {
  const env = azureCliEnv({ GH_TOKEN: 'a', GITHUB_TOKEN: 'b', PATH: '/bin', AZURE_CONFIG_DIR: '/x' });
  assert.deepEqual(env, { PATH: '/bin', AZURE_CONFIG_DIR: '/x' });
});

// The query

test('the query looks for the prefix of the given hosts since the deploy started', () => {
  const query = buildConfigurationQuery(new Date('2026-12-20T07:30:00Z'), ['eid-i-eng-api-ne', 'el-i-api-app-we']);
  assert.match(query, /^traces\n/);
  assert.match(query, /timestamp >= datetime\(2026-12-20T07:30:00\.000Z\)/);
  assert.match(query, /cloud_RoleName in \('eid-i-eng-api-ne', 'el-i-api-app-we'\)/);
  assert.match(query, /message startswith 'ConfigurationInvalid:'/);
  assert.match(query, /customDimensions\['Setting'\]/);
  assert.match(query, /extract\(@'\^ConfigurationInvalid:\\s\*\(\\S\+\)', 1, message\)/);
  // Only host, setting, count and time are read back: never the message.
  assert.match(query, /summarize lines = count\(\), lastSeen = max\(timestamp\) by cloud_RoleName, setting/);
  assert.doesNotMatch(query, /take_any|project message/);
});

test('the rows of the answer become one finding per host and setting', () => {
  const answer = {
    tables: [
      {
        columns: [{ name: 'cloud_RoleName' }, { name: 'setting' }, { name: 'lines' }, { name: 'lastSeen' }],
        rows: [
          ['eid-i-eng-api-ne', 'TokenExchange:AllowedScopes', 2, '2026-12-20T07:31:02Z'],
          ['eid-i-eng-api-ne', '', 1, '2026-12-20T07:31:03Z'],
        ],
      },
    ],
  };
  const { findings } = readConfigurationRows(answer);
  assert.deepEqual(findings, [
    { role: 'eid-i-eng-api-ne', setting: 'TokenExchange:AllowedScopes', lines: 2, lastSeen: '2026-12-20T07:31:02Z' },
    { role: 'eid-i-eng-api-ne', setting: '(not named)', lines: 1, lastSeen: '2026-12-20T07:31:03Z' },
  ]);
  assert.equal(findingProblem(findings[1]), 'eid-i-eng-api-ne logged ConfigurationInvalid for (not named) (1 line, last 2026-12-20T07:31:03Z).');
  assert.deepEqual(readConfigurationRows({ tables: [{ columns: [{ name: 'cloud_RoleName' }, { name: 'setting' }, { name: 'lines' }], rows: [] }] }).findings, []);
  assert.match(readConfigurationRows({}).problem, /no result table/);
  assert.match(readConfigurationRows({ tables: [{ columns: [{ name: 'x' }], rows: [] }] }).problem, /cloud_RoleName/);
});

// Calls

test('a call sends no credentials, does not follow a redirect and cancels a body it does not read', async () => {
  const { impl, calls, cancelled } = fakeFetch({ 'https://a.example.com/health': [{ status: 200 }] });
  await getOnce('https://a.example.com/health', { fetchImpl: impl });
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(Object.keys(calls[0].init.headers).some((h) => /authorization|cookie/i.test(h)), false);
  assert.deepEqual(cancelled, ['https://a.example.com/health']);
});

test('a call that does not answer in time is marked as timed out', async () => {
  const impl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const answer = await getOnce('https://a.example.com/health', { fetchImpl: impl, timeoutMs: 10 });
  assert.deepEqual(answer, { error: 'timeout', timedOut: true, timeoutMs: 10 });
});

test('a retry follows a thrown error and waits between attempts only', async () => {
  const { impl } = fakeFetch({ 'https://a.example.com/health': [new Error('socket hang up'), { status: 200 }] });
  const waits = [];
  const answer = await getWithRetry('https://a.example.com/health', (a) => a.status === 200, { fetchImpl: impl, delayMs: 7, sleep: async (ms) => waits.push(ms) });
  assert.equal(answer.status, 200);
  assert.equal(answer.attempts, 2);
  assert.deepEqual(waits, [7]);
  const never = fakeFetch({ 'https://a.example.com/health': [{ status: 500 }] });
  const sleeps = [];
  await getWithRetry('https://a.example.com/health', (a) => a.status === 200, { fetchImpl: never.impl, attempts: 3, delayMs: 1, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(sleeps.length, 2);
});

test('a failure says what happened and how often it was tried', () => {
  assert.equal(describeFailure({ timedOut: true, timeoutMs: 30_000, error: 'timeout', attempts: 3 }), 'did not answer within 30 s (3 attempts)');
  assert.equal(describeFailure({ error: 'ENOTFOUND', attempts: 1 }), 'could not be reached: ENOTFOUND (1 attempt)');
  assert.equal(describeFailure({ status: 302, location: 'https://login.example.com/', attempts: 3 }), 'answered 302, a redirect to https://login.example.com/ (3 attempts); list the final URL instead');
  assert.equal(describeFailure({ status: 404, attempts: 3 }), 'answered 404 (3 attempts)');
});

test('a health endpoint passes on 200, also after a cold start', async () => {
  const { impl, calls } = fakeFetch({ 'https://a.example.com/health': [{ status: 503 }, { status: 200 }] });
  const result = await checkHealth('https://a.example.com/health', { fetchImpl: impl, ...noWait });
  assert.deepEqual(result, { kind: 'health', url: 'https://a.example.com/health', ok: true, detail: '200' });
  assert.equal(calls.length, 2);
});

test('a health endpoint that never answers 200 fails and names the answer', async () => {
  const { impl, calls } = fakeFetch({ 'https://a.example.com/health': [{ status: 404 }] });
  const result = await checkHealth('https://a.example.com/health', { fetchImpl: impl, ...noWait });
  assert.deepEqual(result, { kind: 'health', url: 'https://a.example.com/health', ok: false, detail: 'answered 404 (3 attempts)' });
  assert.equal(calls.length, 3);
});

test('a redirect is reported with its target and not followed', async () => {
  const { impl, calls } = fakeFetch({ 'https://a.example.com/health': [{ status: 302, headers: { location: 'https://login.example.com/' } }] });
  const result = await checkHealth('https://a.example.com/health', { fetchImpl: impl, ...noWait, attempts: 1 });
  assert.match(result.detail, /^answered 302, a redirect to https:\/\/login\.example\.com\/ \(1 attempt\)/);
  assert.deepEqual(calls.map((c) => c.url), ['https://a.example.com/health']);
});

test('a host that cannot be reached fails with the network error', async () => {
  const { impl } = fakeFetch({});
  const result = await checkHealth('https://gone.example.com/health', { fetchImpl: impl, ...noWait, attempts: 1 });
  assert.equal(result.detail, 'could not be reached: ENOTFOUND (1 attempt)');
});

// Frontends

test('the main script is the module script, resolved against the page; commented scripts do not count', () => {
  const page = '<html><head><script src="/telemetry.js"></script><script type="module" crossorigin src="/assets/index-AbC123.js"></script></head></html>';
  assert.equal(findMainScript(page, 'https://admin.example.com/identity'), 'https://admin.example.com/assets/index-AbC123.js');
  assert.equal(findMainScript("<script type=module src='./assets/app.js'>", 'https://admin.example.com/identity/'), 'https://admin.example.com/identity/assets/app.js');
  assert.equal(findMainScript('<script src="/static/js/main.1.js"></script>', 'https://app.example.com/'), 'https://app.example.com/static/js/main.1.js');
  assert.equal(findMainScript('<!-- <script type="module" src="/old.js"></script> --><script src="/new.js"></script>', 'https://app.example.com/'), 'https://app.example.com/new.js');
  assert.equal(findMainScript('<script>inline()</script>', 'https://app.example.com/'), '');
});

test('a frontend passes when its page and its main script load', async () => {
  const { impl } = fakeFetch({
    'https://app.example.com/': [html('<script type="module" src="/assets/index-1.js"></script>')],
    'https://app.example.com/assets/index-1.js': [js],
  });
  const result = await checkFrontend('https://app.example.com/', { fetchImpl: impl, ...noWait });
  assert.deepEqual(result, { kind: 'frontend', url: 'https://app.example.com/', ok: true, detail: '200, main script /assets/index-1.js 200' });
});

test('a frontend whose main script is missing fails, even though the page answers 200', async () => {
  const { impl } = fakeFetch({
    'https://app.example.com/': [html('<script type="module" src="/assets/index-1.js"></script>')],
    'https://app.example.com/assets/index-1.js': [{ status: 404 }],
  });
  const result = await checkFrontend('https://app.example.com/', { fetchImpl: impl, ...noWait });
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'main script /assets/index-1.js answered 404 (3 attempts)');
});

test('a frontend that answers the script with its index.html fails', async () => {
  const page = html('<script type="module" src="/assets/index-1.js"></script>');
  const { impl } = fakeFetch({ 'https://app.example.com/': [page], 'https://app.example.com/assets/index-1.js': [page] });
  const result = await checkFrontend('https://app.example.com/', { fetchImpl: impl, ...noWait });
  assert.match(result.detail, /answered with an HTML page/);
});

test('a frontend page without HTML or without a script fails', async () => {
  const json = { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' };
  const a = fakeFetch({ 'https://app.example.com/': [json] });
  assert.equal((await checkFrontend('https://app.example.com/', { fetchImpl: a.impl, ...noWait })).detail, 'page answered application/json, not HTML');
  const b = fakeFetch({ 'https://app.example.com/': [html('<p>maintenance</p>')] });
  assert.equal((await checkFrontend('https://app.example.com/', { fetchImpl: b.impl, ...noWait })).detail, 'page references no script');
});

test('a main script on another host or over http is not called', async () => {
  for (const src of ['https://cdn.other.com/x.js', 'http://app.example.com/x.js']) {
    const { impl, calls } = fakeFetch({ 'https://app.example.com/': [html(`<script type="module" src="${src}"></script>`)] });
    const result = await checkFrontend('https://app.example.com/', { fetchImpl: impl, ...noWait });
    assert.match(result.detail, /is not https on the same host; not called/);
    assert.deepEqual(calls.map((c) => c.url), ['https://app.example.com/']);
  }
});

// Verdict and texts

test('report-only never fails the workflow; enforcing fails it on a problem', () => {
  assert.deepEqual(verdict(0, false), { passed: true, exitCode: 0, level: 'notice' });
  assert.deepEqual(verdict(0, true), { passed: true, exitCode: 0, level: 'notice' });
  assert.deepEqual(verdict(2, false), { passed: false, exitCode: 0, level: 'warning' });
  assert.deepEqual(verdict(2, true), { passed: false, exitCode: 1, level: 'error' });
});

test('the job prints an escaped command per problem and exits as the verdict says', () => {
  const title = 'Post-deploy check (Insiders): endpoints';
  const quiet = report(title, ['Frontend https://a.example.com/: answered 404 (3 attempts).\n::error::x'], false, escapeCommandData);
  assert.equal(quiet.exitCode, 0);
  assert.equal(quiet.lines[0], `::warning title=Post-deploy check (Insiders)%3A endpoints::Frontend https://a.example.com/: answered 404 (3 attempts).%0A::error::x`);
  assert.equal(quiet.lines[1], `${title}: 1 problem, report-only, so the workflow does not fail.`);
  const loud = report(title, ['a', 'b'], true, escapeCommandData);
  assert.equal(loud.exitCode, 1);
  assert.match(loud.lines[0], /^::error title=/);
  assert.equal(loud.lines[2], `${title}: 2 problems, so the job fails.`);
  assert.deepEqual(report(title, [], true, escapeCommandData), { lines: [`${title}: passed.`], exitCode: 0 });
  const ring = report('Post-deploy check (a, b): endpoints', ['x'], false, escapeCommandData);
  assert.equal(ring.lines[0], '::warning title=Post-deploy check (a%2C b)%3A endpoints::x');
});

test('a table cell cannot break the table', () => {
  assert.equal(cell('a|b\nc'), 'a\\|b c');
});

test('the input summary names the problems and what to fix', () => {
  const text = inputSummary('Post-deploy check (Insiders): endpoints', ['health-urls lists no URL'], false);
  assert.match(text, /not set up correctly: health-urls lists no URL\. \*\*Report-only:\*\*/);
  assert.match(text, /Next: fix the inputs of the call in the deploy workflow\./);
});

test('the endpoint summary lists every check, says when it is report-only and what to do next', () => {
  const results = [
    { kind: 'health', url: 'https://a.example.com/health', ok: true, detail: '200' },
    { kind: 'frontend', url: 'https://b.example.com/', ok: false, detail: 'page answered 404 (3 attempts)' },
  ];
  const text = endpointSummary('Post-deploy check (Insiders): endpoints', results, false);
  assert.match(text, /^### Post-deploy check \(Insiders\): endpoints\n/);
  assert.match(text, /1 of 2 endpoints did not answer as expected\. \*\*Report-only:\*\*/);
  assert.match(text, /\| pass \| health \| https:\/\/a\.example\.com\/health \| 200 \|/);
  assert.match(text, /\| \*\*fail\*\* \| frontend \|/);
  assert.match(text, /Next: open each failing URL\..*a 404 means the route or the deploy of that host is missing\..*nothing is rolled back\./);
  assert.doesNotMatch(endpointSummary('t', results, true), /Report-only/);
  assert.match(endpointSummary('t', [results[0]], false), /The endpoint answered as expected\./);
  assert.doesNotMatch(endpointSummary('t', [results[0]], false), /Next:/);
});

test('the log summary names each setting, or says nothing was logged, or that the logs could not be read', () => {
  const base = { start: new Date('2026-12-20T07:30:00Z'), roleNames: ['eid-i-eng-api-ne'] };
  const title = 'Post-deploy check (Insiders): start-up configuration';
  const none = logSummary(title, { ...base, findings: [] }, false);
  assert.match(none, /No host logged `ConfigurationInvalid` since the deploy started\. A host that did not start logs nothing either/);
  const found = logSummary(title, { ...base, findings: [{ role: 'eid-i-eng-api-ne', setting: 'TokenExchange:AllowedScopes', lines: 1, lastSeen: 'x' }] }, true);
  assert.match(found, /1 setting is missing or invalid\./);
  assert.match(found, /\| eid-i-eng-api-ne \| TokenExchange:AllowedScopes \| 1 \| x \|/);
  assert.match(found, /Next: set or fix each setting/);
  assert.doesNotMatch(found, /Report-only/);
  const unread = logSummary(title, { ...base, findings: [], problem: 'the query failed: Forbidden.' }, false);
  assert.match(unread, /could not be read: the query failed: Forbidden\. \*\*Report-only:\*\*/);
  assert.match(unread, /Next: check the federated credential/);
  const late = logSummary(title, { ...base, note: 'The run started at x, more than a day ago, so the last 24 hours are read.', findings: [] }, false);
  assert.match(late, /Since: 2026-12-20T07:30:00\.000Z\. The run started at x/);
  const delayed = logSummary(title, { ...base, findings: [], delayProblem: 'delay-minutes must be a whole number from 0 to 15, so the check waited 5 minutes' }, false);
  assert.match(delayed, /Input problem: delay-minutes must be a whole number from 0 to 15, so the check waited 5 minutes\. \*\*Report-only:\*\*/);
  assert.match(delayed, /No host logged `ConfigurationInvalid`/);
});
