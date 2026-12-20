/**
 * The pure part of the check after a deploy (EasyLife365/Operations#651): reading the inputs, calling
 * an endpoint with retries, finding the main script of a frontend, the App Insights query for the
 * start-up configuration check (Operations#650) and the verdict. No I/O of its own: the fetch, the
 * clock and the wait are passed in, so every function here runs in a test without a network.
 */

export const MAX_URLS = 30;
export const ATTEMPTS = 3;
export const TIMEOUT_MS = 30_000;
export const RETRY_DELAY_MS = 15_000;
/** A frontend's index.html is a few kilobytes; a page larger than this is not read further. */
export const MAX_PAGE_BYTES = 2_000_000;
/** The query looks back at most this far, so a wrong start cannot turn into a scan of the whole retention. */
export const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** The prefix Core's start-up check writes (EasyLife365-Core docs/configuration-check.md): the contract of the query. */
export const CONFIGURATION_INVALID_PREFIX = 'ConfigurationInvalid:';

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

/** A URL the check may call: https, a host name, and no credentials in it (the check never signs in). */
export function urlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (parsed.protocol !== 'https:') return 'is not https';
  if (parsed.username || parsed.password) return 'carries credentials; the check calls without signing in';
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
 * The time the deploy started, as an ISO 8601 UTC time. It must lie in the past and at most a day
 * back. Returns { start } or { problem }.
 */
export function parseDeployStart(text, now = new Date()) {
  const value = String(text ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) return { problem: `"${value}" is not an ISO 8601 UTC time such as 2026-12-20T07:00:00Z` };
  const start = new Date(value);
  if (Number.isNaN(start.getTime())) return { problem: `"${value}" is not a valid time` };
  if (start.getTime() > now.getTime() + 60_000) return { problem: `${value} lies in the future` };
  if (now.getTime() - start.getTime() > MAX_LOOKBACK_MS) return { problem: `${value} lies more than a day back` };
  return { start };
}

/**
 * The query: every ConfigurationInvalid line the given hosts logged since the deploy started, one row
 * per host and setting. The start comes from parseDeployStart and the names from parseRoleNames, so
 * neither can carry a quote; they are written as KQL literals all the same.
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
 * followed, so the check never ends up on another host). Returns { status, contentType, body } or
 * { error }. The body is read only when readBody is set, and at most MAX_PAGE_BYTES of it.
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
    if (readBody) out.body = (await res.text()).slice(0, MAX_PAGE_BYTES);
    else await res.body?.cancel?.();
    return out;
  } catch (err) {
    return { error: controller.signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : String(err?.cause?.code ?? err?.message ?? err) };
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

/** What an answer that is not the one expected says, in a few words. */
export function describeAnswer(answer) {
  if (answer.error) return answer.error;
  if (answer.status >= 300 && answer.status < 400) return `${answer.status}, redirect to ${answer.location || 'nowhere'}`;
  return `${answer.status}`;
}

/** The health endpoint answers 200. */
export async function checkHealth(url, options = {}) {
  const answer = await getWithRetry(url, (a) => a.status === 200, options);
  const ok = !answer.error && answer.status === 200;
  return { kind: 'health', url, ok, detail: ok ? '200' : `answered ${describeAnswer(answer)} after ${answer.attempts} attempts` };
}

/**
 * The address of the page's main script, resolved against the page: the first module script, else
 * the first script with a src. Returns '' when the page has none.
 */
export function findMainScript(html, pageUrl) {
  const tags = String(html ?? '').match(/<script\b[^>]*>/gi) ?? [];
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
  const page = await getWithRetry(url, (a) => a.status === 200, { ...options, readBody: true });
  if (page.error || page.status !== 200) return { kind: 'frontend', url, ok: false, detail: `page answered ${describeAnswer(page)} after ${page.attempts} attempts` };
  if (!/text\/html/i.test(page.contentType)) return { kind: 'frontend', url, ok: false, detail: `page is ${page.contentType || 'of no type'}, not HTML` };
  const script = findMainScript(page.body, url);
  if (!script) return { kind: 'frontend', url, ok: false, detail: 'page references no script' };
  if (new URL(script).host !== new URL(url).host) return { kind: 'frontend', url, ok: false, detail: `main script ${script} is on another host; not called` };
  const asset = await getWithRetry(script, (a) => a.status === 200, options);
  if (asset.error || asset.status !== 200) return { kind: 'frontend', url, ok: false, detail: `main script ${script} answered ${describeAnswer(asset)} after ${asset.attempts} attempts` };
  if (/text\/html/i.test(asset.contentType)) return { kind: 'frontend', url, ok: false, detail: `main script ${script} answered with an HTML page, not the script` };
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

/** Text in a Markdown table cell: no pipe and no line break can break the table. */
export function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

/** The job summary of the endpoint checks. */
export function endpointSummary(ring, results, enforce) {
  const failed = results.filter((r) => !r.ok).length;
  const lines = [
    `### Check after the deploy to ${cell(ring)}: endpoints`,
    '',
    failed === 0 ? (results.length === 1 ? 'The endpoint answered as expected.' : `All ${results.length} endpoints answered as expected.`) : `${failed} of ${results.length} endpoints did not answer as expected.${enforce ? '' : ' **Report-only:** this run does not fail the workflow.'}`,
    '',
    '| Result | Check | URL | Answer |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.ok ? 'pass' : '**fail**'} | ${r.kind} | ${cell(r.url)} | ${cell(r.detail)} |`),
  ];
  return `${lines.join('\n')}\n`;
}

/** The job summary of the log check. */
export function logSummary(ring, { start, roleNames, findings, problem }, enforce) {
  const head = [`### Check after the deploy to ${cell(ring)}: start-up configuration`, ''];
  const scope = `Hosts: ${roleNames.map((n) => `\`${cell(n)}\``).join(', ')}. Since: ${start.toISOString()}.`;
  if (problem) {
    return `${[...head, `The logs could not be read: ${cell(problem)}.${enforce ? '' : ' **Report-only:** this run does not fail the workflow.'}`, '', scope].join('\n')}\n`;
  }
  if (findings.length === 0) return `${[...head, 'No host logged `ConfigurationInvalid` since the deploy started.', '', scope].join('\n')}\n`;
  return `${[
    ...head,
    `${findings.length} setting(s) are missing or invalid.${enforce ? '' : ' **Report-only:** this run does not fail the workflow.'}`,
    '',
    scope,
    '',
    '| Host | Setting | Lines | Last seen |',
    '|---|---|---|---|',
    ...findings.map((f) => `| ${cell(f.role)} | ${cell(f.setting)} | ${f.lines} | ${cell(f.lastSeen)} |`),
  ].join('\n')}\n`;
}
