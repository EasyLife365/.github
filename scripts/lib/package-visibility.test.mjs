import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorLines, evaluate, parsePackages, readPackage, summary } from './package-visibility.mjs';

const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
const read = (answers, extra = {}) => {
  const calls = [];
  const waits = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const next = answers[Math.min(calls.length, answers.length) - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  return readPackage({ api: 'https://api', server: 'https://gh', owner: 'EasyLife365', type: 'nuget', name: 'EL.Core', token: 't', fetchFn, wait: async (ms) => waits.push(ms), ...extra })
    .then((result) => ({ result, calls, waits }));
};

test('names: one per line, blank lines and duplicates dropped, npm scope removed', () => {
  assert.deepEqual(parsePackages('EL.Core\r\n\nEL.Cache\nEL.Core\n', 'nuget'), ['EL.Core', 'EL.Cache']);
  assert.deepEqual(parsePackages('@easylife365/react', 'npm'), ['react']);
  assert.deepEqual(parsePackages('', 'nuget'), []);
});

test('names: anything that could change the request path is refused', () => {
  for (const bad of ['../orgs', 'EL.Core/versions', 'EL.Core?x=1', '@easylife365/react']) {
    assert.throws(() => parsePackages(bad, 'nuget'), /Not a package name/);
  }
});

test('reads the visibility of a package', async () => {
  const { result, calls } = await read([answer(200, { visibility: 'internal', html_url: 'https://p' })]);
  assert.deepEqual(result, { name: 'EL.Core', url: 'https://gh/orgs/EasyLife365/packages/nuget/package/EL.Core', visibility: 'internal' });
  assert.deepEqual(calls, ['https://api/orgs/EasyLife365/packages/nuget/EL.Core']);
});

test('a package that is not visible yet is read again', async () => {
  const { result, waits } = await read([answer(404), new Error('reset'), answer(200, { visibility: 'private', html_url: 'https://p' })]);
  assert.equal(result.visibility, 'private');
  assert.deepEqual(waits, [5000, 10000]);
});

test('a package that stays unreadable is an error, not a pass', async () => {
  const { result, calls } = await read([answer(404)]);
  assert.equal(calls.length, 4);
  assert.match(result.error, /404/);
  assert.equal(result.url, 'https://gh/orgs/EasyLife365/packages/nuget/package/EL.Core');
  assert.equal(evaluate([result]).ok, false);
});

test('a refused token is not retried', async () => {
  const { result, calls } = await read([answer(403)]);
  assert.equal(calls.length, 1);
  assert.match(result.error, /403/);
});

test('an answer without a visibility is an error', async () => {
  const { result } = await read([answer(200, {})]);
  assert.match(result.error, /no visibility/);
});

test('only all internal passes; private, public and nothing checked fail', () => {
  const ok = { name: 'a', visibility: 'internal', url: 'https://a' };
  assert.equal(evaluate([ok]).ok, true);
  assert.equal(evaluate([]).ok, false);
  for (const visibility of ['private', 'public', 'Internal']) {
    assert.equal(evaluate([ok, { name: 'b', visibility, url: 'https://b' }]).ok, false);
  }
});

test('the message names the package, its page and what to do', () => {
  const [line, unread] = errorLines(evaluate([{ name: 'EL.New', visibility: 'private', url: 'https://p' }, { name: 'EL.X', url: 'https://x', error: 'GitHub answered 403' }]));
  assert.match(line, /EL\.New is private, not internal\. Open https:\/\/p .*organization owner.*re-run only this failed job; do not publish again/);
  assert.match(unread, /EL\.X could not be read: GitHub answered 403\. Open https:\/\/x .*re-run only this failed job/);
});

test('a public package is reported as an exposure, not as a routine change', () => {
  const [line] = errorLines(evaluate([{ name: 'EL.New', visibility: 'public', url: 'https://p' }]));
  assert.match(line, /EL\.New is public: anyone can read it.*organization owner now.*https:\/\/p/);
  assert.doesNotMatch(line, /Change visibility/);
});

test('the summary shows what needs a look first, with its link, and folds the rest away', () => {
  const text = summary([{ name: 'a', visibility: 'internal', url: 'https://a' }, { name: 'b', error: 'x', url: 'https://b' }, { name: 'c', visibility: 'private', url: 'https://c' }]);
  assert.match(text, /Visibility to change: 1 of 3 packages\. Could not be read: 1\./);
  assert.match(text, /\| \[c\]\(https:\/\/c\) \| private \|\n\| \[b\]\(https:\/\/b\) \| not read: x \|/);
  assert.match(text, /Internal, nothing to do \(1\)<\/summary>\n\n- a\n/);
});

test('the summary says that nothing has to be changed when every package is internal', () => {
  const text = summary([{ name: 'a', visibility: 'internal' }, { name: 'b', visibility: 'internal' }]);
  assert.match(text, /Every package is internal\. No visibility has to be changed\./);
  assert.doesNotMatch(text, /\| Package/);
});

test('after a publish that did not succeed, the advice is to repair the publish, not to re-run this job', () => {
  const verdict = evaluate([{ name: 'EL.New', url: 'https://p', visibility: 'private' }, { name: 'EL.X', url: 'https://x', error: 'GitHub answered 404' }]);
  const lines = errorLines(verdict, false);
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.match(line, /follow the section Release stopped on the summary page/);
    assert.doesNotMatch(line, /only this failed job/);
  }
});
