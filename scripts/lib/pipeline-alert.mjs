/**
 * Builds the Teams card for a failed pipeline run (EasyLife365/Operations#538).
 *
 * Pure functions only: scripts/pipeline-alert.mjs reads the run from the GitHub API and posts the
 * card. Kept apart so the card can be tested without a network.
 *
 * What a responder needs in the first minute: which system broke (the workflow names the ring), what failed
 * (the failed jobs and steps, the failed tests and their first error line), and a link to the run.
 * The annotations of the failed jobs carry the "what": test-summary.mjs writes one ::error per
 * failed test, and an infrastructure failure (a full disk, a refused Azure sign-in) is an
 * annotation of its own.
 */

/** Teams refuses a card above about 28 KB. Stay well under it. */
export const MAX_CARD_BYTES = 24000;
export const MAX_JOBS = 8;
export const MAX_ERRORS_PER_JOB = 6;
export const MAX_ERROR_CHARS = 300;

/** GitHub's own closing line of a failed step: it says nothing the step name does not already. */
const EXIT_CODE_NOISE = /^Process completed with exit code \d+\.?$/;

/** Events whose failures are noise for incident response: the pull request already shows them. */
const IGNORED_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group']);

export function shouldAlert(run) {
  return run?.conclusion === 'failure' && !IGNORED_EVENTS.has(run?.event);
}

export function truncate(text, max) {
  const s = String(text ?? '').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The failure annotations worth showing, in order, without duplicates. The exit-code line is kept
 * only when it is the only thing the job said, so a job never shows up with no reason at all.
 */
export function pickErrors(annotations, max = MAX_ERRORS_PER_JOB) {
  const failures = (annotations ?? []).filter((a) => a?.annotation_level === 'failure');
  const meaningful = failures.filter((a) => !EXIT_CODE_NOISE.test(String(a.message ?? '').trim()));
  const source = meaningful.length > 0 ? meaningful : failures;

  const seen = new Set();
  const out = [];
  for (const a of source) {
    const firstLine = String(a.message ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '';
    const title = String(a.title ?? '').trim();
    const key = `${title}\u0000${firstLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title: truncate(title, 120), message: truncate(firstLine, MAX_ERROR_CHARS) });
  }
  return { errors: out.slice(0, max), more: Math.max(0, out.length - max) };
}

/**
 * A TextBlock is Markdown in Teams, so a test name such as Should_Save_Item would turn into italics.
 * A RichTextBlock's TextRun is shown as written: every text that comes from the run goes in one.
 */
export function plain(text, run = {}, block = {}) {
  return { type: 'RichTextBlock', inlines: [{ type: 'TextRun', text: String(text ?? ''), ...run }], ...block };
}

/**
 * @param {object} run        the failed attempt (GET /repos/{o}/{r}/actions/runs/{id}/attempts/{n})
 * @param {Array}  jobs       failed jobs to show: { name, html_url, failedSteps: string[], annotations: [] }
 * @param {number} totalJobs  how many jobs failed in all; more than jobs.length when the caller sliced
 * @param {boolean} jobsUnread the jobs could not be read, so an empty list says nothing
 */
export function buildCard(run, jobs, totalJobs = jobs.length, jobsUnread = false) {
  const repo = run.repository?.full_name ?? '';
  const repoName = run.repository?.name ?? repo;
  const workflow = run.name ?? 'Workflow';
  const attempt = run.run_attempt > 1 ? ` (attempt ${run.run_attempt})` : '';
  const sha = String(run.head_sha ?? '').slice(0, 7);
  const ref = run.head_branch ?? '';
  const actor = run.triggering_actor?.login ?? run.actor?.login ?? '';

  const facts = [
    { title: 'Repository', value: repoName },
    { title: 'Trigger', value: actor && run.event !== 'schedule' ? `${run.event} by ${actor}` : run.event },
    { title: 'Ref', value: sha ? `${ref} @ ${sha}` : ref },
    { title: 'Started', value: run.run_started_at ?? run.created_at ?? '' },
  ].filter((f) => f.value);

  const body = [
    plain(`Failed: ${workflow}${attempt}`, { weight: 'Bolder', size: 'Medium', color: 'Attention' }),
    // One plain line, not a FactSet: a FactSet value is Markdown too, and workflow_dispatch is not.
    plain(facts.map((f) => `${f.title}: ${f.value}`).join('  ·  '), { size: 'Small', isSubtle: true }, { spacing: 'Small' }),
  ];

  const shown = jobs.slice(0, MAX_JOBS);
  for (const job of shown) {
    const steps = job.failedSteps?.length ? ` (step: ${job.failedSteps.join(', ')})` : '';
    body.push(plain(`${job.name}${steps}`, { weight: 'Bolder' }, { spacing: 'Medium', separator: true }));
    const { errors, more } = pickErrors(job.annotations);
    for (const e of errors) {
      const label = e.title ? `${e.title}: ` : '';
      body.push(plain(`${label}${e.message}`, { fontType: 'Monospace', size: 'Small' }, { spacing: 'Small', errorLine: true }));
    }
    if (more > 0) {
      body.push({ type: 'TextBlock', text: `…and ${more} more error line(s) in the run.`, wrap: true, spacing: 'Small', isSubtle: true, size: 'Small' });
    }
    if (errors.length === 0) {
      body.push({ type: 'TextBlock', text: 'No error message was recorded: open the job log.', wrap: true, spacing: 'Small', isSubtle: true, size: 'Small' });
    }
  }
  if (totalJobs > shown.length) {
    body.push({ type: 'TextBlock', text: `…and ${totalJobs - shown.length} more failed job(s): open the run.`, wrap: true, isSubtle: true });
  }
  if (jobsUnread) {
    body.push({ type: 'TextBlock', text: 'The failed jobs could not be read: open the run.', wrap: true, isSubtle: true });
  } else if (totalJobs === 0) {
    body.push({ type: 'TextBlock', text: 'The run failed before any job reported a failure (a refused start or a cancelled dependency): open the run.', wrap: true, isSubtle: true });
  }

  const actions = [{ type: 'Action.OpenUrl', title: 'Open the run', url: run.html_url }];
  if (shown[0]?.html_url) actions.push({ type: 'Action.OpenUrl', title: 'Open the first failed job', url: shown[0].html_url });

  const card = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    msteams: { width: 'Full' },
    body,
    actions,
  };

  fitCard(card);
  for (const b of card.body) delete b.errorLine;
  return card;
}

/** Drops error lines from the end until the card fits, then says so. Never drops the header. */
export function fitCard(card) {
  const size = () => Buffer.byteLength(JSON.stringify(card), 'utf8');
  if (size() <= MAX_CARD_BYTES) return card;
  let dropped = 0;
  while (size() > MAX_CARD_BYTES) {
    const i = card.body.findLastIndex((b) => b.errorLine === true);
    if (i === -1) break;
    card.body.splice(i, 1);
    dropped++;
  }
  if (dropped > 0) {
    card.body.push({ type: 'TextBlock', text: `${dropped} error line(s) left out to fit the card: open the run.`, wrap: true, isSubtle: true });
  }
  return card;
}

/** The body the Teams Workflows trigger ("when a Teams webhook request is received") expects. */
export function toWebhookMessage(card) {
  return {
    type: 'message',
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }],
  };
}

/**
 * Text going into a workflow command (::error::, ::warning::) is escaped as @actions/core does, so a
 * newline in a job name, an error or a response body cannot start a command of its own.
 */
export function escapeCommandData(text) {
  return String(text ?? '').replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * Checks the webhook before it is used, without ever repeating it: the sig parameter is the
 * credential. Returns a reason, or '' when it looks right.
 */
export function webhookProblem(url) {
  if (!url) return 'is empty';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (parsed.protocol !== 'https:') return 'is not https';
  if (url.includes('&amp;')) return 'contains &amp; (it was pasted HTML-encoded: replace each &amp; with &)';
  if (!parsed.searchParams.get('sig')) return 'has no sig parameter';
  return '';
}

/** Workflows answers 202 Accepted before the flow runs: a 2xx proves the post, not the delivery. */
function retryable(status) {
  return status === 0 || status === 429 || status >= 500;
}

/** Cuts the URL and its sig out of a text that is about to be logged. */
export function scrubWebhook(text, url) {
  let out = String(text ?? '');
  let sig = '';
  try {
    sig = new URL(url).searchParams.get('sig') ?? '';
  } catch {
    // not a URL: nothing more to cut than the text itself
  }
  for (const secret of [url, sig].filter((s) => s && s.length >= 8)) out = out.split(secret).join('<webhook>');
  return out;
}

/**
 * Posts once, and once more after delayMs on a network error or timeout, a 429 or a 5xx.
 * Returns { ok, status, detail }; detail never contains the URL or its sig.
 */
export async function postWithRetry(url, message, { fetchImpl = fetch, delayMs = 5000, timeoutMs = 20000 } = {}) {
  let result;
  for (let i = 0; i < 2; i++) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // A timeout or a network error. undici's own message can quote the URL ("Failed to parse URL from ...").
      result = { ok: false, status: 0, detail: scrubWebhook(e?.cause?.code ?? (e?.name === 'TimeoutError' ? 'timed out' : e?.message) ?? e, url).slice(0, 300) };
    }
    if (res) {
      let detail = '';
      if (!res.ok) {
        try {
          detail = scrubWebhook(await res.text(), url).slice(0, 300);
        } catch {
          detail = '(no readable body)';
        }
      }
      result = { ok: res.ok, status: res.status, detail };
    }
    if (result.ok || !retryable(result.status)) break;
    if (i === 0) await new Promise((r) => setTimeout(r, delayMs));
  }
  return result;
}
