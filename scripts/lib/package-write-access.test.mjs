import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorLines, evaluate, readAccess, summary, warningLine } from './package-write-access.mjs';

const answer = (status, body) => ({ ok: status < 300, status, json: async () => body, blob: async () => new Blob(['nupkg']) });

/** Answers the three requests in order: list, download, push. A last answer repeats. */
async function run(...answers) {
  const calls = [];
  const waits = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, method: options.method ?? 'GET', options });
    const next = answers[Math.min(calls.length, answers.length) - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  const result = await readAccess({ api: 'https://api', feed: 'https://feed', server: 'https://gh', owner: 'EasyLife365', name: 'EL.Core', token: 't', fetchFn, wait: async (ms) => waits.push(ms) });
  return { result, calls, waits };
}

const listed = answer(200, [{ name: '5.66.1' }]);

test('409 to the push of an existing version means write access', async () => {
  const { result, calls } = await run(listed, answer(200), answer(409));
  assert.equal(result.access, 'write');
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'GET https://api/orgs/EasyLife365/packages/nuget/EL.Core/versions?per_page=1',
    'GET https://feed/EasyLife365/download/EL.Core/5.66.1/EL.Core.5.66.1.nupkg',
    'PUT https://feed/EasyLife365/',
  ]);
});

test('what is pushed is the file of the existing version, unchanged', async () => {
  const { calls } = await run(listed, answer(200), answer(409));
  const file = calls[2].options.body.get('package');
  assert.equal(file.name, 'EL.Core.5.66.1.nupkg');
  assert.equal(await file.text(), 'nupkg');
});

test('403 and 401 mean the package refuses the push', async () => {
  for (const status of [403, 401]) {
    const { result } = await run(listed, answer(200), answer(status));
    assert.equal(result.access, 'refused');
    assert.equal(evaluate([result]).ok, false);
  }
});

test('a package with no version is not tested, does not stop the release and is named in a warning', async () => {
  for (const first of [answer(404), answer(200, [])]) {
    const { result, calls } = await run(first);
    assert.equal(result.access, 'untested');
    assert.match(warningLine(evaluate([result])), /EL\.Core.*cannot read looks the same/);
    assert.equal(calls.length, 1);
    assert.equal(evaluate([result]).ok, true);
  }
});

test('no push without the file of the existing version', async () => {
  const { result, calls } = await run(listed, answer(404));
  assert.match(result.error, /5\.66\.1 could not be downloaded, GitHub answered 404/);
  assert.equal(calls.some((c) => c.method === 'PUT'), false);
});

test('any other answer is unknown and stops the release', async () => {
  const { result } = await run(listed, answer(200), answer(400));
  assert.match(result.error, /answered 400 to the test push/);
  assert.equal(evaluate([result]).ok, false);
});

test('an accepted test push stops the release and names the version that is back', async () => {
  const { result } = await run(listed, answer(200), answer(201));
  const verdict = evaluate([result]);
  assert.equal(verdict.ok, false);
  assert.match(errorLines(verdict, 'o/r')[0], /EL\.Core, so its version 5\.66\.1 was published again/);
});

test('the test push is sent once: a lost answer is unknown, never a pass', async () => {
  for (const lost of [new Error('reset'), answer(503)]) {
    const { result, calls } = await run(listed, answer(200), lost, answer(409));
    assert.equal(calls.length, 3);
    assert.equal(evaluate([result]).ok, false);
  }
});

test('no warning when every package was tested', () => {
  assert.equal(warningLine(evaluate([{ name: 'a', access: 'write' }])), undefined);
});

test('a busy GitHub and a lost connection are tried again, then unknown', async () => {
  const ok = await run(answer(503), new Error('reset'), listed, answer(200), answer(409));
  assert.equal(ok.result.access, 'write');
  assert.deepEqual(ok.waits, [5000, 10000]);
  const lost = await run(answer(503));
  assert.equal(lost.calls.length, 3);
  assert.match(lost.result.error, /503/);
});

test('nothing checked is not a pass', () => {
  assert.equal(evaluate([]).ok, false);
});

test('the messages name every refused package, the role and the repository, and say that this run published nothing', () => {
  const lines = errorLines(evaluate([
    { name: 'EL.A', url: 'https://a', access: 'refused' },
    { name: 'EL.B', url: 'https://b', access: 'refused' },
    { name: 'EL.C', url: 'https://c', error: 'GitHub answered 503' },
    { name: 'EL.D', url: 'https://d', access: 'write' },
  ]), 'EasyLife365/EasyLife365-Core');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /EL\.A refuses.*https:\/\/a and check that EasyLife365\/EasyLife365-Core is the repository that publishes this package\. If it is, .*give it the Write role.*If it is not, .*rename the package/);
  assert.match(lines[1], /EL\.B refuses/);
  assert.match(lines[2], /unknown whether EL\.C.*503.*https:\/\/c\. If EasyLife365\/EasyLife365-Core is the repository that publishes this package, .*check that it has the Write role.*organization owner/);
  assert.match(lines[3], /This attempt did not start the push of this release/);
});

test('the summary lists every package', () => {
  assert.match(summary([{ name: 'a', access: 'write' }, { name: 'b', error: 'x' }]), /\| a \| accepts the push \|\n\| b \| unknown: x \|/);
});
