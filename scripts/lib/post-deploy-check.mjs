/**
 * The pure part of the post-deploy check (EasyLife365/Operations#651): reading the inputs, calling an
 * endpoint with retries, finding the main script of a frontend, the App Insights query for the
 * start-up configuration check (Operations#650), the verdict and the texts. No I/O of its own: the
 * environment, the fetch, the clock and the wait are passed in, so every function here runs in a
 * test without a network.
 */

export const MAX_URLS = 30;
export const ATTEMPTS = 3;
export const TIMEOUT_MS = 30_000;
export const RETRY_DELAY_MS = 15_000;
/** Only this many characters of a frontend page are searched for its script; the timeout bounds the read itself. */
export const MAX_PAGE_CHARS = 2_000_000;
/** The query looks back at most this far, so a long wait for an approval cannot turn into a scan of the whole retention. */
export const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** The prefix Core's start-up check writes (EasyLife365-Core docs/configuration-check.md): the contract of the query. */
export const CONFIGURATION_INVALID_PREFIX = 'ConfigurationInvalid:';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The ring as the report names it: one line, no control characters, so it cannot start a workflow command. */
export function ringName(text) {
  const clean = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 40);
  return clean || 'the ring';
}

/**
 * Splits a list input (one URL per line; commas and spaces separate too) and checks each entry.
 * Returns the URLs and, for every entry that is not usable, a reason.
 */
export function parseUrlList(text, max = MAX_URLS) {
  const entries = String(text ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const urls = [];
  const problems = [];
  for (const entry of entries) {
    const problem = urlProblem(entry);
    if (problem) problems.push(`${entry} ${problem}`);
    else if (!urls.includes(entry)) urls.push(entry);
  }
  if (urls.length > max) problems.push(`lists ${urls.length} URLs; at most ${max} are checked in one run`);
  return { urls, problems };
}

/** A URL the check may call: https, a host name (not an address), and no credentials in it (the check signs in to no product). */
export function urlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (parsed.protocol !== 'https:') return 'is not https';
  if (parsed.username || parsed.password) return 'carries credentials; the check calls without signing in';
  if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)) return 'names an IP address, not the public host name';
  if (!parsed.hostname.includes('.')) return 'has no public host name';
  return '';
}

/** Splits the role names (cloud_RoleName of the hosts the deploy changed) and checks they are plain names. */
export function parseRoleNames(text) {
  const names = String(text ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const plain = (n) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(n);
  return {
    names: [...new Set(names.filter(plain))],
    problems: names.filter((n) => !plain(n)).map((n) => `"${n}" is not a role name`),
  };
}

/** The App Insights application id (a GUID, from the resource's connection string as ApplicationId). */
export function appIdProblem(appId) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(appId ?? '')) ? '' : 'is not an application id (a GUID)';
}

/**
 * The time the deploy started, as an ISO 8601 UTC time in the past. A start more than a day back (a
 * run that waited for its approval over a weekend) is moved to a day back, with a note: the deploy
 * jobs ran after the approval, so what they caused is inside that day. Returns { start, note } or
 * { problem }.
 */
export function parseDeployStart(text, now = new Date()) {
  const value = String(text ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return { problem: `"${value}" is not an ISO 8601 UTC time such as 2026-12-20T07:00:00Z` };
  const start = new Date(value);
  if (Number.isNaN(start.getTime())) return { problem: `"${value}" is not a valid time` };
  if (start.getTime() > now.getTime() + 60_000) return { problem: `${value} is in the future` };
  if (now.getTime() - start.getTime() > MAX_LOOKBACK_MS) {
    return { start: new Date(now.getTime() - MAX_LOOKBACK_MS), note: `The deploy start ${value} is more than a day back, so the last 24 hours are read.` };
  }
  return { start, note: '' };
}

/**
 * The endpoint inputs from the environment: { ring, enforce, health, frontends, problems, logNote }.
 * logNote says why the logs job does not run: the reader environment accepts v* tags only, so the
 * workflow runs the logs job only for a run from a v* tag (GITHUB_REF).
 */
export function readEndpointInputs(env) {
  const health = parseUrlList(env.HEALTH_URLS);
  const frontends = parseUrlList(env.FRONTEND_URLS);
  const problems = [...health.problems.map((p) => `health-urls: ${p}`), ...frontends.problems.map((p) => `frontend-urls: ${p}`)];
  if (health.urls.length === 0) problems.push('health-urls lists no URL');
  // The logs job runs only with both inputs: without this, a missing log-environment would skip it in silence.
  if (String(env.ROLE_NAMES ?? '').trim() && !String(env.LOG_ENVIRONMENT ?? '').trim()) {
    problems.push('role-names is set but log-environment is empty, so the logs are not read');
  }
  const ref = String(env.GITHUB_REF ?? '');
  const logNote =
    String(env.ROLE_NAMES ?? '').trim() && String(env.LOG_ENVIRONMENT ?? '').trim() && !ref.startsWith('refs/tags/v')
      ? `The logs are not read: this run is from ${ref || 'an unknown ref'}, and the reader environment accepts runs from v* tags only. Deploy from a release tag to have them read.`
      : '';
  return { ring: ringName(env.RING), enforce: env.ENFORCE === 'true', health: health.urls, frontends: frontends.urls, problems, logNote };
}

/**
 * The log inputs from the environment: { ring, enforce, appId, roleNames, startText, problems,
 * delayProblem }. A delay-minutes the wait step could not use does not stop the query (the wait fell
 * back to 5 minutes): it is reported next to the result.
 */
export function readLogInputs(env) {
  const appId = String(env.APP_INSIGHTS_APP_ID ?? '').trim();
  const roles = parseRoleNames(env.ROLE_NAMES);
  const problems = roles.problems.map((p) => `role-names: ${p}`);
  if (roles.names.length === 0) problems.push('role-names lists no host');
  const idProblem = appIdProblem(appId);
  if (idProblem) problems.push(`app-insights-app-id ${idProblem}`);
  return {
    ring: ringName(env.RING),
    enforce: env.ENFORCE === 'true',
    appId,
    roleNames: roles.names,
    startText: String(env.DEPLOY_STARTED_AT ?? '').trim(),
    problems,
    delayProblem: String(env.DELAY_INPUT_PROBLEM ?? '').trim(),
  };
}

/** What a sign-in that did not succeed means for the report, or '' when it succeeded. */
export function signInProblem(outcome) {
  const value = String(outcome ?? '').trim() || 'success';
  if (value === 'success') return '';
  return `the sign-in to Azure ended with ${value}. The identity of the log environment needs a federated credential for that environment`;
}

/**
 * The start of this run attempt, read from the GitHub API: the deploy jobs ran after it, so nothing
 * they caused is older. Throws with a reason the person can act on.
 */
export async function readRunStart(env, fetchImpl = fetch) {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const { GH_TOKEN: token, REPOSITORY: repository, RUN_ID: runId, RUN_ATTEMPT: attempt } = env;
  const advice = 'Pass deploy-started-at, or grant the calling workflow actions: read';
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^\d+$/.test(runId ?? '') || !/^\d+$/.test(attempt ?? '')) {
    throw new Error(`deploy-started-at is empty and this run's start could not be read: the run is not named. ${advice}`);
  }
  const res = await fetchImpl(`${api}/repos/${repository}/actions/runs/${runId}/attempts/${attempt}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!res.ok) throw new Error(`deploy-started-at is empty and this run's start could not be read (GitHub answered ${res.status}). ${advice}`);
  const run = await res.json();
  return String(run.run_started_at ?? '').replace(/\.\d+Z$/, 'Z');
}

/** The environment for the Azure CLI: everything but the GitHub token, which az and its extensions do not need. */
export function azureCliEnv(env) {
  const out = { ...env };
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN']) delete out[name];
  return out;
}

/**
 * The query: every ConfigurationInvalid line the given hosts logged since the deploy started, one row
 * per host and setting. The start comes from parseDeployStart and the names from parseRoleNames, so
 * neither can carry a quote; they are written as KQL literals all the same. Only the host, the
 * setting, the count and the time are read, never the message: Core never puts a value in it, and
 * the check does not rely on that.
 */
export function buildConfigurationQuery(start, roleNames) {
  const roles = roleNames.map((n) => `'${n.replace(/['\\]/g, '')}'`).join(', ');
  return [
    'traces',
    `| where timestamp >= datetime(${start.toISOString()})`,
    `| where cloud_RoleName in (${roles})`,
    `| where message startswith '${CONFIGURATION_INVALID_PREFIX}'`,
    `| extend setting = coalesce(tostring(customDimensions['Setting']), extract(@'^${CONFIGURATION_INVALID_PREFIX}\\s*(\\S+)', 1, message))`,
    '| summarize lines = count(), lastSeen = max(timestamp) by cloud_RoleName, setting',
    '| order by cloud_RoleName asc, setting asc',
  ].join('\n');
}

/**
 * Turns the answer of `az monitor app-insights query` (tables[0] with columns and rows) into one
 * finding per host and setting. Returns { findings } or { problem } when the answer has no such table.
 */
export function readConfigurationRows(answer) {
  const table = answer?.tables?.[0];
  if (!table || !Array.isArray(table.columns) || !Array.isArray(table.rows)) return { problem: 'the answer has no result table' };
  const index = Object.fromEntries(table.columns.map((c, i) => [c.name, i]));
  for (const name of ['cloud_RoleName', 'setting', 'lines']) {
    if (!(name in index)) return { problem: `the result has no ${name} column` };
  }
  const findings = table.rows.map((row) => ({
    role: String(row[index.cloud_RoleName] ?? ''),
    setting: String(row[index.setting] ?? '') || '(not named)',
    lines: Number(row[index.lines] ?? 0),
    lastSeen: index.lastSeen === undefined ? '' : String(row[index.lastSeen] ?? ''),
  }));
  return { findings };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One GET without credentials and without following a redirect (a redirect is reported, not
 * followed, so the check never ends up on another host). Returns { status, contentType, location,
 * body } or { error, timedOut }. The body is read only when readBody is set; otherwise it is cancelled.
 */
export async function getOnce(url, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, readBody = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: readBody ? 'text/html,application/javascript,*/*' : 'application/json,*/*', 'User-Agent': 'EasyLife-post-deploy-check' },
    });
    const out = { status: res.status, contentType: res.headers?.get?.('content-type') ?? '', location: res.headers?.get?.('location') ?? '' };
    if (readBody) out.body = (await res.text()).slice(0, MAX_PAGE_CHARS);
    else await res.body?.cancel?.();
    return out;
  } catch (err) {
    if (controller.signal.aborted) return { error: 'timeout', timedOut: true, timeoutMs };
    return { error: String(err?.cause?.code ?? err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Calls until accept() takes the answer or the attempts are used up; a host that has just started may answer late. */
export async function getWithRetry(url, accept, { attempts = ATTEMPTS, delayMs = RETRY_DELAY_MS, sleep = wait, ...options } = {}) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    last = await getOnce(url, options);
    last.attempts = attempt;
    if (!last.error && accept(last)) return last;
    if (attempt < attempts) await sleep(delayMs);
  }
  return last;
}

/** What an answer that is not the one expected says, with the number of attempts. */
export function describeFailure(answer) {
  const tries = plural(answer.attempts ?? 1, 'attempt');
  if (answer.timedOut) return `did not answer within ${Math.round((answer.timeoutMs ?? TIMEOUT_MS) / 1000)} s (${tries})`;
  if (answer.error) return `could not be reached: ${answer.error} (${tries})`;
  if (answer.status >= 300 && answer.status < 400) return `answered ${answer.status}, a redirect to ${answer.location || 'nowhere'} (${tries}); list the final URL instead`;
  return `answered ${answer.status} (${tries})`;
}

/** The health endpoint answers 200. */
export async function checkHealth(url, options = {}) {
  const answer = await getWithRetry(url, (a) => a.status === 200, options);
  const ok = !answer.error && answer.status === 200;
  return { kind: 'health', url, ok, detail: ok ? '200' : describeFailure(answer) };
}

/**
 * The address of the page's main script, resolved against the page: the first module script, else
 * the first script with a src. Returns '' when the page has none.
 */
export function findMainScript(html, pageUrl) {
  const tags = String(html ?? '').replace(/<!--[\s\S]*?-->/g, '').match(/<script\b[^>]*>/gi) ?? [];
  const withSrc = tags.map((tag) => ({ tag, src: /\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag) })).filter((t) => t.src);
  const pick = withSrc.find((t) => /\stype\s*=\s*["']?module/i.test(t.tag)) ?? withSrc[0];
  if (!pick) return '';
  const src = pick.src[1] ?? pick.src[2] ?? pick.src[3];
  try {
    return new URL(src.replace(/&amp;/g, '&'), pageUrl).href;
  } catch {
    return '';
  }
}

/**
 * The frontend loads: the page answers 200 with HTML, and the main script it references answers 200
 * from the same host. A static app answers 200 with its index.html for any path, so the page alone
 * proves little; the script proves the deployed bundle is complete.
 */
export async function checkFrontend(url, options = {}) {
  const fail = (detail) => ({ kind: 'frontend', url, ok: false, detail });
  const page = await getWithRetry(url, (a) => a.status === 200, { ...options, readBody: true });
  if (page.error || page.status !== 200) return fail(`page ${describeFailure(page)}`);
  if (!/text\/html/i.test(page.contentType)) return fail(`page answered ${page.contentType || 'without a content type'}, not HTML`);
  const script = findMainScript(page.body, url);
  if (!script) return fail('page references no script');
  if (urlProblem(script) || new URL(script).host !== new URL(url).host) return fail(`main script ${script} is not https on the same host; not called`);
  const asset = await getWithRetry(script, (a) => a.status === 200, options);
  if (asset.error || asset.status !== 200) return fail(`main script ${new URL(script).pathname} ${describeFailure(asset)}`);
  if (/text\/html/i.test(asset.contentType)) return fail(`main script ${new URL(script).pathname} answered with an HTML page, not the script`);
  return { kind: 'frontend', url, ok: true, detail: `200, main script ${new URL(script).pathname} 200` };
}

/**
 * The outcome of a job: whether it found a problem and how it ends. Report-only (enforce false) never
 * fails the workflow; it says what would have failed it.
 */
export function verdict(problemCount, enforce) {
  if (problemCount === 0) return { passed: true, exitCode: 0, level: 'notice' };
  return enforce ? { passed: false, exitCode: 1, level: 'error' } : { passed: false, exitCode: 0, level: 'warning' };
}

/** The lines a job prints for its problems (escaped workflow commands, then one closing line) and its exit code. */
export function report(title, problems, enforce, escape) {
  const result = verdict(problems.length, enforce);
  const property = escapeProperty(title, escape);
  const lines = problems.map((p) => `::${result.level} title=${property}::${escape(p)}`);
  if (result.passed) lines.push(`${title}: passed.`);
  else lines.push(`${title}: ${plural(problems.length, 'problem')}${enforce ? ', so the job fails.' : ', report-only, so the workflow does not fail.'}`);
  return { lines, exitCode: result.exitCode };
}

/** Text in a Markdown table cell: no pipe and no line break can break the table. */
export function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

/**
 * A workflow command property (title=...) escaped like data, plus ':' and ',' as @actions/core does, so
 * a value cannot end the property early.
 */
export function escapeProperty(value, escape) {
  return escape(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

const reportOnly = (enforce) => (enforce ? '' : ' **Report-only:** this run does not fail the workflow.');
const nothingRolledBack = 'A person decides on the release issue what to do; nothing is rolled back.';

/** The job summary when the inputs are not usable. */
export function inputSummary(title, problems, enforce) {
  return `### ${cell(title)}\n\nThe check is not set up correctly: ${cell(problems.join('; '))}.${reportOnly(enforce)}\n\nNext: fix the inputs of the call in the deploy workflow.\n`;
}

/** The job summary of the endpoint checks. */
export function endpointSummary(title, results, enforce, logNote = '') {
  const failed = results.filter((r) => !r.ok).length;
  const lines = [
    `### ${cell(title)}`,
    '',
    failed === 0
      ? results.length === 1
        ? 'The endpoint answered as expected.'
        : `All ${results.length} endpoints answered as expected.`
      : `${failed} of ${results.length} endpoints did not answer as expected.${reportOnly(enforce)}`,
    '',
    '| Result | Check | URL | Answer |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.ok ? 'pass' : '**fail**'} | ${r.kind} | ${cell(r.url)} | ${cell(r.detail)} |`),
  ];
  if (logNote) lines.push('', cell(logNote));
  if (failed > 0) {
    lines.push('', `Next: open each failing URL. An error or a 5xx usually means the host did not start after the deploy; a 404 means the route or the deploy of that host is missing. ${nothingRolledBack}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The job summary of the log check. */
export function logSummary(title, { start, note = '', roleNames, findings, problem, delayProblem = '' }, enforce) {
  const head = [`### ${cell(title)}`, ''];
  // A delay-minutes the wait step could not use is reported next to the result; it did not stop the query.
  if (delayProblem) head.push(`Input problem: ${cell(delayProblem)}.${reportOnly(enforce)}`, '');
  const scope = `Hosts: ${roleNames.map((n) => `\`${cell(n)}\``).join(', ')}. Since: ${start.toISOString()}.${note ? ` ${cell(note)}` : ''}`;
  if (problem) {
    return `${[
      ...head,
      `The logs could not be read: ${cell(problem.replace(/\.$/, ''))}.${reportOnly(enforce)}`,
      '',
      scope,
      '',
      'Next: check the federated credential of the log environment and its Monitoring Reader role on the App Insights resource. Until then this run says nothing about the settings.',
    ].join('\n')}\n`;
  }
  if (findings.length === 0) {
    return `${[...head, 'No host logged `ConfigurationInvalid` since the deploy started. A host that did not start logs nothing either: the endpoint check covers that.', '', scope].join('\n')}\n`;
  }
  return `${[
    ...head,
    `${findings.length === 1 ? '1 setting is' : `${findings.length} settings are`} missing or invalid.${reportOnly(enforce)}`,
    '',
    scope,
    '',
    '| Host | Setting | Lines | Last seen |',
    '|---|---|---|---|',
    ...findings.map((f) => `| ${cell(f.role)} | ${cell(f.setting)} | ${f.lines} | ${cell(f.lastSeen)} |`),
    '',
    `Next: set or fix each setting in the app settings of the host and restart or redeploy it; the host's start-up log line says why it is wrong. ${nothingRolledBack}`,
  ].join('\n')}\n`;
}

/** The problem line of a finding, for the workflow command. */
export function findingProblem(f) {
  return `${f.role} logged ConfigurationInvalid for ${f.setting} (${plural(f.lines, 'line')}, last ${f.lastSeen}).`;
}
