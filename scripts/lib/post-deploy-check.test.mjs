import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConfigurationQuery,
  appIdProblem,
  cell,
  checkFrontend,
  checkHealth,
  endpointSummary,
  findMainScript,
  getOnce,
  logSummary,
  parseDeployStart,
  parseRoleNames,
  parseUrlList,
  readConfigurationRows,
  urlProblem,
  verdict,
  MAX_URLS,
} from './post-deploy-check.mjs';

const now = new Date('2026-12-20T08:00:00Z');
const noWait = { sleep: async () => {}, delayMs: 0 };

/** A fetch that answers from a table of URL -> list of answers (the last one repeats), and records each call. */
function fakeFetch(table) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const answers = table[url];
    if (!answers) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    const headers = new Map(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { status: answer.status, headers: { get: (k) => headers.get(k.toLowerCase()) ?? null }, text: async () => answer.body ?? '', body: null };
  };
  return { impl, calls };
}

const html = (body) => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body });
const js = { status: 200, headers: { 'content-type': 'application/javascript' }, body: 'export {}' };

test('a URL list takes lines, commas and spaces, and drops duplicates', () => {
  const { urls, problems } = parseUrlList('https://a.example.com/health\nhttps://b.example.com/health, https://a.example.com/health  ');
  assert.deepEqual(urls, ['https://a.example.com/health', 'https://b.example.com/health']);
  assert.deepEqual(problems, []);
});

test('a URL that is not https, carries credentials or has no public host is refused', () => {
  assert.equal(urlProblem('http://a.example.com/health'), 'is not https');
  assert.match(urlProblem('https://user:pw@a.example.com/health'), /credentials/);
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
  assert.equal(appIdProblem('5256658f-77c1-472c-a499-450592106269'), '');
  assert.notEqual(appIdProblem('ai-i-we'), '');
  assert.notEqual(appIdProblem(''), '');
});

test('the deploy start must be a recent UTC time in the past', () => {
  assert.equal(parseDeployStart('2026-12-20T07:30:00Z', now).start.toISOString(), '2026-12-20T07:30:00.000Z');
  assert.match(parseDeployStart('2026-12-20 07:30', now).problem, /ISO 8601/);
  assert.match(parseDeployStart('2026-12-20T07:30:00+01:00', now).problem, /ISO 8601/);
  assert.match(parseDeployStart('2026-12-20T09:30:00Z', now).problem, /future/);
  assert.match(parseDeployStart('2026-12-18T07:30:00Z', now).problem, /more than a day/);
  assert.match(parseDeployStart("2026-12-20T07:30:00Z') | take 1", now).problem, /ISO 8601/);
});

test('the query looks for the prefix of the given hosts since the deploy started', () => {
  const query = buildConfigurationQuery(new Date('2026-12-20T07:30:00Z'), ['eid-i-eng-api-ne', 'el-i-api-app-we']);
  assert.match(query, /^traces\n/);
  assert.match(query, /timestamp >= datetime\(2026-12-20T07:30:00\.000Z\)/);
  assert.match(query, /cloud_RoleName in \('eid-i-eng-api-ne', 'el-i-api-app-we'\)/);
  assert.match(query, /message startswith 'ConfigurationInvalid:'/);
  assert.match(query, /customDimensions\['Setting'\]/);
  assert.match(query, /extract\(@'\^ConfigurationInvalid:\\s\*\(\\S\+\)', 1, message\)/);
  assert.doesNotMatch(query, /take_any|message\)\s*by/);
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
  assert.deepEqual(readConfigurationRows(answer).findings, [
    { role: 'eid-i-eng-api-ne', setting: 'TokenExchange:AllowedScopes', lines: 2, lastSeen: '2026-12-20T07:31:02Z' },
    { role: 'eid-i-eng-api-ne', setting: '(not named)', lines: 1, lastSeen: '2026-12-20T07:31:03Z' },
  ]);
  assert.deepEqual(readConfigurationRows({ tables: [{ columns: [{ name: 'cloud_RoleName' }, { name: 'setting' }, { name: 'lines' }], rows: [] }] }).findings, []);
  assert.match(readConfigurationRows({}).problem, /no result table/);
  assert.match(readConfigurationRows({ tables: [{ columns: [{ name: 'x' }], rows: [] }] }).problem, /cloud_RoleName/);
});

test('a call sends no credentials and does not follow a redirect', async () => {
  const { impl, calls } = fakeFetch({ 'https://a.example.com/health': [{ status: 200 }] });
  await getOnce('https://a.example.com/health', { fetchImpl: impl });
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(Object.keys(calls[0].init.headers).some((h) => /authorization|cookie/i.test(h)), false);
});

test('a call that does not answer in time reports the timeout', async () => {
  const impl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const answer = await getOnce('https://a.example.com/health', { fetchImpl: impl, timeoutMs: 10 });
  assert.equal(answer.error, 'no answer within 0 s');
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
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'answered 404 after 3 attempts');
  assert.equal(calls.length, 3);
});

test('a redirect is reported with its target and not followed', async () => {
  const { impl, calls } = fakeFetch({ 'https://a.example.com/health': [{ status: 302, headers: { location: 'https://login.example.com/' } }] });
  const result = await checkHealth('https://a.example.com/health', { fetchImpl: impl, ...noWait, attempts: 1 });
  assert.equal(result.detail, 'answered 302, redirect to https://login.example.com/ after 1 attempts');
  assert.deepEqual(calls.map((c) => c.url), ['https://a.example.com/health']);
});

test('a host that cannot be reached fails with the network error', async () => {
  const { impl } = fakeFetch({});
  const result = await checkHealth('https://gone.example.com/health', { fetchImpl: impl, ...noWait, attempts: 1 });
  assert.equal(result.detail, 'answered ENOTFOUND after 1 attempts');
});

test('the main script is the module script, resolved against the page', () => {
  const page = '<html><head><script src="/telemetry.js"></script><script type="module" crossorigin src="/assets/index-AbC123.js"></script></head></html>';
  assert.equal(findMainScript(page, 'https://admin.example.com/identity'), 'https://admin.example.com/assets/index-AbC123.js');
  assert.equal(findMainScript("<script type=module src='./assets/app.js'>", 'https://admin.example.com/identity/'), 'https://admin.example.com/identity/assets/app.js');
  assert.equal(findMainScript('<script src="/static/js/main.1.js"></script>', 'https://app.example.com/'), 'https://app.example.com/static/js/main.1.js');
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
  assert.match(result.detail, /main script https:\/\/app\.example\.com\/assets\/index-1\.js answered 404/);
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
  assert.match((await checkFrontend('https://app.example.com/', { fetchImpl: a.impl, ...noWait })).detail, /not HTML/);
  const b = fakeFetch({ 'https://app.example.com/': [html('<p>maintenance</p>')] });
  assert.equal((await checkFrontend('https://app.example.com/', { fetchImpl: b.impl, ...noWait })).detail, 'page references no script');
});

test('a main script on another host is not called', async () => {
  const { impl, calls } = fakeFetch({ 'https://app.example.com/': [html('<script type="module" src="https://cdn.other.com/x.js"></script>')] });
  const result = await checkFrontend('https://app.example.com/', { fetchImpl: impl, ...noWait });
  assert.match(result.detail, /on another host; not called/);
  assert.deepEqual(calls.map((c) => c.url), ['https://app.example.com/']);
});

test('report-only never fails the workflow; enforcing fails it on a problem', () => {
  assert.deepEqual(verdict(0, false), { passed: true, exitCode: 0, level: 'notice' });
  assert.deepEqual(verdict(0, true), { passed: true, exitCode: 0, level: 'notice' });
  assert.deepEqual(verdict(2, false), { passed: false, exitCode: 0, level: 'warning' });
  assert.deepEqual(verdict(2, true), { passed: false, exitCode: 1, level: 'error' });
});

test('a table cell cannot break the table', () => {
  assert.equal(cell('a|b\nc'), 'a\\|b c');
});

test('the endpoint summary lists every check and says when it is report-only', () => {
  const results = [
    { kind: 'health', url: 'https://a.example.com/health', ok: true, detail: '200' },
    { kind: 'frontend', url: 'https://b.example.com/', ok: false, detail: 'page answered 404 after 3 attempts' },
  ];
  const text = endpointSummary('Insiders', results, false);
  assert.match(text, /1 of 2 endpoints did not answer as expected\. \*\*Report-only:\*\*/);
  assert.match(text, /\| pass \| health \| https:\/\/a\.example\.com\/health \| 200 \|/);
  assert.match(text, /\| \*\*fail\*\* \| frontend \|/);
  assert.doesNotMatch(endpointSummary('Insiders', results, true), /Report-only/);
});

test('the log summary names each setting, or says nothing was logged, or that the logs could not be read', () => {
  const base = { start: new Date('2026-12-20T07:30:00Z'), roleNames: ['eid-i-eng-api-ne'] };
  assert.match(logSummary('Insiders', { ...base, findings: [] }, false), /No host logged `ConfigurationInvalid`/);
  const found = logSummary('Insiders', { ...base, findings: [{ role: 'eid-i-eng-api-ne', setting: 'TokenExchange:AllowedScopes', lines: 1, lastSeen: 'x' }] }, true);
  assert.match(found, /\| eid-i-eng-api-ne \| TokenExchange:AllowedScopes \| 1 \| x \|/);
  assert.doesNotMatch(found, /Report-only/);
  assert.match(logSummary('Insiders', { ...base, findings: [], problem: 'az failed' }, false), /could not be read: az failed/);
});
