/**
 * Decides, before a release publishes anything, whether every package accepts a push of this job's token.
 *
 * Why it exists: a package accepts the token only when it gives the repository the Write role, and a push
 * goes package by package and stops at the first refusal, which leaves a version published halfway. GitHub
 * shows that role on a settings page only; no API returns it.
 *
 * How it asks: it pushes the newest version the package already has, unchanged, as downloaded from the feed.
 * The feed checks the role first and the version second (tried on 2026-12-24), so the answer is 409 with the
 * role and 403 without it, and nothing is published either way.
 *
 * Takes its fetch and its wait, so everything is tested without a network.
 */

import { apiHeaders, packageUrl, WHO } from './package-visibility.mjs';

const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** The response, tried again when GitHub is busy or the connection fails. Throws when it gets none. */
async function request(url, options, { fetchFn, wait, attempts = 3 }) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchFn(url, { ...options(), signal: AbortSignal.timeout(30000) });
      if (!RETRY_STATUSES.has(res.status)) return res;
      last = `GitHub answered ${res.status}`;
    } catch (e) {
      last = `the request failed (${e.message})`;
    }
    if (attempt < attempts) await wait(attempt * 5000);
  }
  throw new Error(last);
}

/**
 * One package: { name, url, access } with access write, refused, untested or published, or
 * { name, url, error }. Never throws.
 */
export async function readAccess({ api, feed, server, owner, name, token, fetchFn, wait }) {
  const url = packageUrl({ server, owner, type: 'nuget', name });
  const net = { fetchFn, wait };
  const basic = { Authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` };
  try {
    const list = await request(`${api}/orgs/${owner}/packages/nuget/${encodeURIComponent(name)}/versions?per_page=1`, () => ({
      headers: apiHeaders(token),
    }), net);
    // A new package, or one this token cannot read: GitHub answers 404 to both, so they cannot be told apart.
    // A new one must not stop the release, so the caller warns about it instead.
    if (list.status === 404) return { name, url, access: 'untested' };
    if (!list.ok) return { name, url, error: `its versions could not be read, GitHub answered ${list.status}` };
    const version = (await list.json())?.[0]?.name;
    if (!version) return { name, url, access: 'untested' };

    const file = `${name}.${version}.nupkg`;
    const path = [name, version, file].map(encodeURIComponent).join('/');
    const download = await request(`${feed}/${owner}/download/${path}`, () => ({ headers: basic }), net);
    if (!download.ok) return { name, url, error: `version ${version} could not be downloaded, GitHub answered ${download.status}` };
    const content = await download.blob();

    // Sent once: were a push accepted and its answer lost, a second one would get the 409 of a good package.
    const push = await request(`${feed}/${owner}/`, () => {
      const body = new FormData();
      body.append('package', content, file);
      return { method: 'PUT', headers: basic, body };
    }, { ...net, attempts: 1 });
    if (push.status === 409) return { name, url, access: 'write' };
    if (push.status === 401 || push.status === 403) return { name, url, access: 'refused' };
    if (push.ok) return { name, url, access: 'published', version };
    return { name, url, error: `GitHub answered ${push.status} to the test push of version ${version}` };
  } catch (e) {
    return { name, url, error: e.message };
  }
}

export function evaluate(results) {
  const refused = results.filter((r) => r.access === 'refused');
  const published = results.filter((r) => r.access === 'published');
  const unread = results.filter((r) => r.error);
  const untested = results.filter((r) => r.access === 'untested');
  const ok = results.length > 0 && refused.length + published.length + unread.length === 0;
  return { ok, refused, published, unread, untested };
}

export function errorLines({ refused, published, unread }, repository) {
  return [
    ...refused.map((r) => `${r.name} refuses a push from ${repository}. Open ${r.url} and check that ${repository} is the repository that publishes this package. If it is, choose Package settings > Manage Actions access and give it the Write role. ${WHO} If it is not, the name belongs to another library: rename the package and publish a new release.`),
    ...published.map((r) => `GitHub accepted the test push of ${r.name}, so its version ${r.version} was published again: somebody probably deleted it a moment ago. Open ${r.url} and delete that version again if it should be gone.`),
    ...unread.map((r) => `It is unknown whether ${r.name} accepts a push: ${r.error}. Re-run the failed job. If it fails again, open ${r.url}. If ${repository} is the repository that publishes this package, choose Package settings > Manage Actions access and check that it has the Write role. ${WHO}`),
    'This attempt did not start the push of this release. Fix what is named above, then re-run the failed job.',
  ];
}

/** The warning for packages the check cannot answer for, or nothing. */
export function warningLine({ untested }) {
  if (untested.length === 0) return undefined;
  return `Not tested, because no version was found: ${untested.map((r) => r.name).join(', ')}. That is expected for a new package. A package that exists but that this job cannot read looks the same, and its push may be refused.`;
}

const LABELS = { write: 'accepts the push', refused: 'refuses the push', untested: 'not tested: new, or not readable by this job', published: 'accepted the test push: an old version was published again' };

export function describe(result) {
  return result.error ? `unknown: ${result.error}` : LABELS[result.access];
}

export function summary(results) {
  const rows = results.map((r) => `| ${r.name} | ${describe(r)} |`);
  return ['### Write access before publishing', '', '| Package | Result |', '|---|---|', ...rows, ''].join('\n');
}
