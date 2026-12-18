import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCard,
  escapeCommandData,
  pickErrors,
  postWithRetry,
  shouldAlert,
  scrubWebhook,
  toWebhookMessage,
  webhookProblem,
  MAX_CARD_BYTES,
  MAX_ERRORS_PER_JOB,
} from './pipeline-alert.mjs';

const run = {
  name: 'EasyLife Identity - Integration Tests',
  event: 'schedule',
  conclusion: 'failure',
  head_branch: 'main',
  head_sha: '12f8e97fde3077cef58e7993a32488394333502f',
  run_attempt: 1,
  run_started_at: '2026-12-17T12:31:01Z',
  html_url: 'https://github.com/EasyLife365/EasyLife365-Identity/actions/runs/1',
  repository: { name: 'EasyLife365-Identity', full_name: 'EasyLife365/EasyLife365-Identity' },
  triggering_actor: { login: 'someone' },
};

const failure = (message, title = '') => ({ annotation_level: 'failure', message, title });
const texts = (card) => card.body.map((b) => (b.inlines ? b.inlines.map((i) => i.text).join('') : b.text));

test('only a failed run outside a pull request raises an alert', () => {
  assert.equal(shouldAlert(run), true);
  assert.equal(shouldAlert({ ...run, event: 'workflow_dispatch' }), true);
  for (const event of ['pull_request', 'pull_request_target', 'merge_group']) {
    assert.equal(shouldAlert({ ...run, event }), false, event);
  }
  for (const conclusion of ['success', 'cancelled', 'skipped', null]) {
    assert.equal(shouldAlert({ ...run, conclusion }), false, String(conclusion));
  }
});

test('the exit-code line is dropped when the job said something better', () => {
  const { errors } = pickErrors([
    failure('Process completed with exit code 1.'),
    failure('Expected 3 but was 2\n   at Foo.Bar()', 'Tenant.Sync_Should_Save'),
    { annotation_level: 'warning', message: 'a warning' },
  ]);
  assert.deepEqual(errors, [{ title: 'Tenant.Sync_Should_Save', message: 'Expected 3 but was 2' }]);
});

test('the exit-code line stays when it is the only reason', () => {
  const { errors } = pickErrors([failure('Process completed with exit code 2.')]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exit code 2/);
});

test('duplicates are shown once and the rest are counted', () => {
  const many = Array.from({ length: MAX_ERRORS_PER_JOB + 3 }, (_, i) => failure(`boom ${i}`, `T${i}`));
  const { errors, more } = pickErrors([failure('same', 'T'), failure('same', 'T'), ...many]);
  assert.equal(errors.length, MAX_ERRORS_PER_JOB);
  assert.equal(errors.filter((e) => e.title === 'T').length, 1);
  assert.equal(more, 4);
});

test('the card names the workflow, the repository, the failed job and its error, and links the run', () => {
  const card = buildCard(run, [
    {
      name: 'Integration / run-tests',
      html_url: `${run.html_url}/job/2`,
      failedSteps: ['Test'],
      annotations: [failure('No space left on device')],
    },
  ]);
  const t = texts(card);
  assert.equal(t[0], 'Failed: EasyLife Identity - Integration Tests');
  assert.match(t[1], /Repository: EasyLife365-Identity/);
  assert.match(t[1], /Trigger: schedule/);
  assert.match(t[1], /main @ 12f8e97/);
  assert.ok(t.includes('Integration / run-tests (step: Test)'));
  assert.ok(t.includes('No space left on device'));
  assert.deepEqual(card.actions.map((a) => a.url), [run.html_url, `${run.html_url}/job/2`]);
});

test('a manual run names who started it; a scheduled one does not', () => {
  assert.match(texts(buildCard({ ...run, event: 'workflow_dispatch' }, []))[1], /Trigger: workflow_dispatch by someone/);
  assert.doesNotMatch(texts(buildCard(run, []))[1], /someone/);
});

test('text from the run is never Markdown, so a test name keeps its underscores', () => {
  const card = buildCard(run, [{ name: 'job', html_url: '', failedSteps: [], annotations: [failure('boom', 'Sync_Should_Save')] }]);
  const line = card.body.find((b) => b.inlines?.[0]?.text?.startsWith('Sync_Should_Save'));
  assert.equal(line.type, 'RichTextBlock');
  assert.equal(line.inlines[0].text, 'Sync_Should_Save: boom');
});

test('a run with no failed job still says what to do', () => {
  const t = texts(buildCard(run, []));
  assert.ok(t.some((x) => /open the run/.test(x)));
});

test('a huge failure (multi-byte text counts three times) fits under the Teams limit and says what it left out', () => {
  const jobs = Array.from({ length: 8 }, (_, j) => ({
    name: `job ${j}`,
    html_url: '',
    failedSteps: [],
    annotations: Array.from({ length: 6 }, (_, i) => failure('€'.repeat(5000) + i, `T${j}.${i}`)),
  }));
  const card = buildCard(run, jobs);
  assert.ok(Buffer.byteLength(JSON.stringify(card)) <= MAX_CARD_BYTES);
  assert.equal(texts(card)[0], 'Failed: EasyLife Identity - Integration Tests');
  assert.match(texts(card).at(-1), /left out to fit/);
  assert.ok(card.body.every((b) => !('errorLine' in b)));
});

test('the message has the shape the Teams Workflows trigger reads', () => {
  const m = toWebhookMessage({ type: 'AdaptiveCard' });
  assert.equal(m.type, 'message');
  assert.equal(m.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  assert.deepEqual(m.attachments[0].content, { type: 'AdaptiveCard' });
});

test('a card under the limit says nothing about left-out lines', () => {
  assert.ok(texts(buildCard(run, [])).every((x) => !/left out/.test(x)));
});

test('the jobs the caller did not read still count, with a next step', () => {
  const t = texts(buildCard(run, [{ name: 'a', html_url: '', failedSteps: [], annotations: [] }], 11));
  assert.ok(t.includes('…and 10 more failed job(s): open the run.'));
});

test('workflow-command text cannot start a command of its own', () => {
  assert.equal(escapeCommandData('a%b\r\n::error::x'), 'a%25b%0D%0A::error::x');
});

test('the webhook check names the problem and never the URL', () => {
  const good = 'https://x.example/invoke?api-version=1&sp=%2Ftriggers&sig=abc';
  assert.equal(webhookProblem(good), '');
  assert.equal(webhookProblem(''), 'is empty');
  assert.equal(webhookProblem('not a url'), 'is not a URL');
  assert.equal(webhookProblem('http://x.example/?sig=a'), 'is not https');
  assert.match(webhookProblem('https://x.example/?a=1&amp;sig=a'), /&amp;/);
  assert.equal(webhookProblem('https://x.example/?a=1'), 'has no sig parameter');
});

const url = 'https://x.example/invoke?sig=SECRETSIG123';
const answer = (status, body = '') => ({ ok: status >= 200 && status < 300, status, text: async () => body });
const fakeFetch = (...results) => {
  const calls = [];
  const impl = async (u, init) => {
    calls.push({ u, init });
    const r = results.shift();
    if (r instanceof Error) throw r;
    return r;
  };
  return { impl, calls };
};

test('a 202 is posted once', async () => {
  const f = fakeFetch(answer(202));
  const r = await postWithRetry(url, { a: 1 }, { fetchImpl: f.impl, delayMs: 0 });
  assert.deepEqual(r, { ok: true, status: 202, detail: '' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.body, '{"a":1}');
});

test('a network error, a 429 and a 5xx are tried once more', async () => {
  for (const first of [new TypeError('fetch failed'), answer(429), answer(503)]) {
    const f = fakeFetch(first, answer(202));
    const r = await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 });
    assert.equal(r.ok, true);
    assert.equal(f.calls.length, 2);
  }
});

test('a 4xx is not retried, and two failures report the last one', async () => {
  let f = fakeFetch(answer(400, 'bad card'));
  assert.deepEqual(await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 }), { ok: false, status: 400, detail: 'bad card' });
  assert.equal(f.calls.length, 1);
  f = fakeFetch(answer(500), answer(502, 'gateway'));
  assert.deepEqual(await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 }), { ok: false, status: 502, detail: 'gateway' });
});

test('a network error never repeats the URL', async () => {
  const f = fakeFetch(new TypeError(`Failed to parse URL from ${url}`), new TypeError(`Failed to parse URL from ${url}`));
  const r = await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.detail, /SECRET/);
  assert.match(r.detail, /<webhook>/);
});

test('a jobs read that failed is not reported as a run with no failed job', () => {
  const t = texts(buildCard(run, [], 0, true));
  assert.ok(t.includes('The failed jobs could not be read: open the run.'));
  assert.ok(t.every((x) => !/before any job/.test(x)));
});

test('a refused answer that quotes the URL or its sig is cut', async () => {
  const f = fakeFetch(answer(400, `bad request to ${url}, sig SECRETSIG123`));
  const r = await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 });
  assert.doesNotMatch(r.detail, /SECRET/);
  assert.equal(scrubWebhook('x SECRETSIG123 y', url), 'x <webhook> y');
});

test('a 4xx whose body cannot be read stays a 4xx and is not retried', async () => {
  const f = fakeFetch({ ok: false, status: 404, text: async () => { throw new Error('stream'); } });
  assert.deepEqual(await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 }), { ok: false, status: 404, detail: '(no readable body)' });
  assert.equal(f.calls.length, 1);
});

test('the post carries a timeout, and a timeout is retried', async () => {
  const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
  const f = fakeFetch(timeout, answer(202));
  const r = await postWithRetry(url, {}, { fetchImpl: f.impl, delayMs: 0 });
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[0].init.signal instanceof AbortSignal);
});
