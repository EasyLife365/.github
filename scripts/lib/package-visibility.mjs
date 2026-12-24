/**
 * Decides whether the packages a release published are all internal.
 *
 * Pure functions plus one reader that takes its fetch and its wait, so everything is tested without a
 * network. scripts/check-package-visibility.mjs reads the environment and writes the result.
 *
 * Why it exists: our builds restore the private packages with the job's own token and rely on every
 * package being internal. GitHub may create a new package as private, no publish command sets the
 * visibility, and there is no API to change it, so the release has to report it.
 */

export const REQUIRED_VISIBILITY = 'internal';

/** Statuses worth another try: a package just created can answer 404 for a moment. */
const RETRY_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504]);

export function apiHeaders(token) {
  return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

/** npm names lose their scope: the packages API knows @easylife365/react as react. */
export function parsePackages(text, type) {
  const names = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .map((n) => (type === 'npm' ? n.replace(/^@[a-z0-9._-]+\//, '') : n));
  const bad = names.filter((n) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n));
  if (bad.length > 0) throw new Error(`Not a package name: ${bad.map((n) => JSON.stringify(n)).join(', ')}.`);
  return [...new Set(names)];
}

/** The package's page, known without an answer from the API: a package that cannot be read needs the link most. */
export function packageUrl({ server, owner, type, name }) {
  return `${server}/orgs/${owner}/packages/${type}/package/${encodeURIComponent(name)}`;
}

/** One package: { name, url, visibility } or { name, url, error }. Never throws. */
export async function readPackage({ api, server, owner, type, name, token, fetchFn, wait, attempts = 4 }) {
  const url = packageUrl({ server, owner, type, name });
  let error = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let retry = true;
    try {
      const res = await fetchFn(`${api}/orgs/${owner}/packages/${type}/${encodeURIComponent(name)}`, {
        headers: apiHeaders(token),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data?.visibility === 'string' && data.visibility) return { name, url, visibility: data.visibility };
        return { name, url, error: 'the answer has no visibility' };
      }
      error = `GitHub answered ${res.status}`;
      retry = RETRY_STATUSES.has(res.status);
    } catch (e) {
      error = `the request failed (${e.message})`;
    }
    if (!retry) break;
    if (attempt < attempts) await wait(attempt * 5000);
  }
  return { name, url, error };
}

export function evaluate(results) {
  const wrong = results.filter((r) => !r.error && r.visibility !== REQUIRED_VISIBILITY);
  const unread = results.filter((r) => r.error);
  // Nothing checked is not a pass: the publish job always names at least one package.
  return { ok: results.length > 0 && wrong.length === 0 && unread.length === 0, wrong, unread };
}

export const WHO = 'This needs the Admin role on the package: if you do not see Package settings, ask an organization owner.';
const RERUN = 'Then re-run only this failed job; do not publish again.';
const REPAIR = 'The publish job did not succeed either, so a package may be missing because it was never pushed: follow the section Release stopped on the summary page of this run.';

export function errorLines({ wrong, unread }, published = true) {
  const next = published ? RERUN : REPAIR;
  return [
    ...wrong.map((r) => (r.visibility === 'public'
      ? `${r.name} is public: anyone can read it, and GitHub does not let a public package become private again. Tell an organization owner now, with this link: ${r.url}. Do not publish again.`
      : `${r.name} is ${r.visibility}, not ${REQUIRED_VISIBILITY}. Open ${r.url} and choose Package settings > Change visibility > Internal. ${WHO} ${next}`)),
    ...unread.map((r) => `The visibility of ${r.name} could not be read: ${r.error}. Open ${r.url} and, if it is not internal, choose Package settings > Change visibility > Internal. ${WHO} ${next}`),
  ];
}

/** What has to be changed comes first; the packages that are fine are folded away, so that none of them looks like a finding. */
export function summary(results) {
  const { ok, wrong, unread } = evaluate(results);
  const good = results.filter((r) => !r.error && r.visibility === REQUIRED_VISIBILITY);
  const lines = ['### Package visibility', ''];
  if (ok) {
    lines.push(`Every package is ${REQUIRED_VISIBILITY}. No visibility has to be changed.`, '');
  } else {
    lines.push(`Visibility to change: ${wrong.length} of ${results.length} packages. Could not be read: ${unread.length}. The error of this job says what to do for each.`, '');
    lines.push('| Package | Visibility |', '|---|---|');
    lines.push(...[...wrong, ...unread].map((r) => `| [${r.name}](${r.url}) | ${r.error ? `not read: ${r.error}` : r.visibility} |`), '');
  }
  if (good.length > 0) {
    lines.push(`<details><summary>Internal, nothing to do (${good.length})</summary>`, '', ...good.map((r) => `- ${r.name}`), '', '</details>', '');
  }
  return lines.join('\n');
}
