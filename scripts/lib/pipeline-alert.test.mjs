import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCard, pickErrors, shouldAlert, toWebhookMessage, MAX_CARD_BYTES, MAX_ERRORS_PER_JOB } from './pipeline-alert.mjs';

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
