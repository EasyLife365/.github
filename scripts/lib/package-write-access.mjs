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

import { packageUrl } from './package-visibility.mjs';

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
 * One package: { name, url, access } with access write, refused or new, or { name, url, error }. Never throws.
 */
export async function readAccess({ api, feed, server, owner, name, token, fetchFn, wait }) {
  const url = packageUrl({ server, owner, type: 'nuget', name });
  const net = { fetchFn, wait };
  const basic = { Authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` };
  try {
    const list = await request(`${api}/orgs/${owner}/packages/nuget/${encodeURIComponent(name)}/versions?per_page=1`, () => ({
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    }), net);
    // Not there yet, or not readable by this token. Neither is a reason to stop: the push creates it or says so.
    if (list.status === 404) return { name, url, access: 'new' };
    if (!list.ok) return { name, url, error: `its versions could not be read, GitHub answered ${list.status}` };
    const version = (await list.json())?.[0]?.name;
    if (!version) return { name, url, access: 'new' };

    const file = `${name}.${version}.nupkg`;
    const path = [name, version, file].map(encodeURIComponent).join('/');
    const download = await request(`${feed}/${owner}/download/${path}`, () => ({ headers: basic }), net);
    if (!download.ok) return { name, url, error: `version ${version} could not be downloaded, GitHub answered ${download.status}` };
    const content = await download.blob();

    const push = await request(`${feed}/${owner}/`, () => {
      const body = new FormData();
      body.append('package', content, file);
      return { method: 'PUT', headers: basic, body };
    }, net);
    if (push.status === 409) return { name, url, access: 'write' };
    if (push.status === 401 || push.status === 403) return { name, url, access: 'refused' };
    return { name, url, error: `GitHub answered ${push.status} to the test push of version ${version}` };
  } catch (e) {
    return { name, url, error: e.message };
  }
}

export function evaluate(results) {
  const refused = results.filter((r) => r.access === 'refused');
  const unread = results.filter((r) => r.error);
  return { ok: results.length > 0 && refused.length === 0 && unread.length === 0, refused, unread };
}

export function errorLines({ refused, unread }, repository) {
  return [
    ...refused.map((r) => `${r.name} refuses a push from ${repository}. Open ${r.url}, choose Package settings > Manage Actions access and give ${repository} the Write role. This needs the Admin role on the package: if you do not see Package settings, ask an organization owner.`),
    ...unread.map((r) => `It is unknown whether ${r.name} accepts a push: ${r.error}. Re-run the failed job; if it stays, look at Manage Actions access in the Package settings of ${r.url}.`),
    'Nothing was published. When every package named above is corrected, re-run the failed job.',
  ];
}

const LABELS = { write: 'accepts the push', refused: 'refuses the push', new: 'no version found, not tested' };

export function describe(result) {
  return result.error ? `unknown: ${result.error}` : LABELS[result.access];
}

export function summary(results) {
  const rows = results.map((r) => `| ${r.name} | ${describe(r)} |`);
  return ['### Write access before publishing', '', '| Package | Result |', '|---|---|', ...rows, ''].join('\n');
}
