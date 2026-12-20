/**
 * Refreshes and checks the Key Vault references of App Service and Function apps (EasyLife365/.github#214).
 *
 * Pure logic only: scripts/keyvault-references.mjs signs in through az and calls Azure Resource Manager.
 * The client and the clock are passed in, so the retry loop can be tested without a network.
 *
 * Why it exists (EasyLife365/Operations#321): our Bicep writes an app's settings, Key Vault references
 * included, when it creates the app, and grants the app's identity access to the vault afterwards. The first
 * read of each reference therefore fails, and App Service keeps that failure (6.5 hours and more in the live
 * test) until the settings change or someone asks for a refresh. The refresh endpoint below re-reads every
 * reference, answers with the status of each, and the platform restarts the app by itself about 2 minutes later.
 */

export const API_VERSION = '2022-03-01';
export const SITES_API_VERSION = '2024-04-01';
export const RESOLVED = 'Resolved';

/** Flex Consumption apps list every reference twice, once with this prefix. */
const FLEX_DUPLICATE_PREFIX = 'APPSETTING_';

/**
 * The statuses that can turn into Resolved by waiting: a role assignment that has not applied yet, or a read
 * that timed out. Only an app with one of these is refreshed again, because every refresh restarts the app;
 * a missing secret or vault, a wrong syntax or a missing identity does not heal by waiting and fails at once.
 */
export const RETRYABLE = new Set(['AccessToKeyVaultDenied', 'FetchTimedOut', 'Initialized', 'Unknown']);

export const ARM = 'https://management.azure.com';

export const DEFAULTS = Object.freeze({
  timeoutSeconds: 600,
  intervalSeconds: 30,
  restartWaitSeconds: 150,
  requestTimeoutSeconds: 60,
  requestAttempts: 4,
});

export const USAGE = `Usage: node scripts/keyvault-references.mjs --subscription <id> --resource-group <name> [--resource-group <name> ...]
       [--app <name> ...] [--check-only] [--timeout <seconds>] [--interval <seconds>] [--restart-wait <seconds>]

  --subscription     the subscription id of the resource groups (always explicit: the default az context is never used)
  --resource-group   a resource group whose App Service and Function apps are checked; repeat for several
  --app              only these apps of the resource groups; repeat for several (default: every app)
  --check-only       read the status only: no refresh, so no app restarts
  --timeout          refresh mode only: how long to keep refreshing an app whose access to the vault is still denied
                     (default ${DEFAULTS.timeoutSeconds}); --check-only reads once
  --interval         refresh mode only: seconds between two refreshes of such an app (default ${DEFAULTS.intervalSeconds})
  --restart-wait     seconds to wait after the refresh for the platform to restart the apps (default ${DEFAULTS.restartWaitSeconds}, 0 = do not wait)

Exit codes: 0 every reference is resolved; 1 a reference is still not resolved; 2 a wrong argument, no az sign-in,
a resource group or --app that does not exist, or Azure refused a call.`;

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Azure's own rules: resource group names 1-90 of letters, digits, _ - . ( ) and not ending in a dot; app names 2-60 of letters, digits and -.
const RESOURCE_GROUP = /^[\w\-.()]{1,90}$/;
const APP = /^[A-Za-z0-9][A-Za-z0-9-]{0,58}[A-Za-z0-9]$/;

/** Parses the command line. Returns { options } or { error }; never throws. */
export function parseArgs(argv) {
  const options = {
    subscription: null,
    resourceGroups: [],
    apps: [],
    checkOnly: false,
    ...DEFAULTS,
  };
  const seconds = (flag, value) => {
    if (!/^\d+$/.test(value ?? '')) return { error: `${flag} needs a whole number of seconds, got "${value ?? ''}".` };
    return { value: Number(value) };
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case '--subscription':
        options.subscription = value ?? null;
        i++;
        break;
      case '--resource-group':
        options.resourceGroups.push(value);
        i++;
        break;
      case '--app':
        options.apps.push(value);
        i++;
        break;
      case '--check-only':
        options.checkOnly = true;
        break;
      case '--timeout':
      case '--interval':
      case '--restart-wait': {
        const parsed = seconds(flag, value);
        if (parsed.error) return parsed;
        const key = { '--timeout': 'timeoutSeconds', '--interval': 'intervalSeconds', '--restart-wait': 'restartWaitSeconds' }[flag];
        options[key] = parsed.value;
        i++;
        break;
      }
      case '--help':
      case '-h':
        return { help: true };
      default:
        return { error: `Unknown argument "${flag}".` };
    }
  }

  if (!GUID.test(options.subscription ?? '')) return { error: `--subscription needs a subscription id (a GUID), got "${options.subscription ?? ''}".` };
  if (options.resourceGroups.length === 0) return { error: 'Give at least one --resource-group.' };
  // findIndex, not find: a flag given last without a value pushes undefined, which find could not tell from "none".
  const badGroup = options.resourceGroups.findIndex((g) => !RESOURCE_GROUP.test(g ?? '') || g.endsWith('.'));
  if (badGroup !== -1) return { error: `"${options.resourceGroups[badGroup] ?? ''}" is not a resource group name.` };
  const badApp = options.apps.findIndex((a) => !APP.test(a ?? ''));
  if (badApp !== -1) return { error: `"${options.apps[badApp] ?? ''}" is not an app name.` };
  if (options.intervalSeconds === 0) return { error: '--interval must be at least 1 second.' };
  // A group or app named twice is read once (Azure compares these names without regard to case).
  const unique = (list) => [...new Map(list.map((v) => [v.toLowerCase(), v])).values()];
  options.resourceGroups = unique(options.resourceGroups);
  options.apps = unique(options.apps);
  return { options };
}

/**
 * Turns the value list of a configreferences answer into one entry per setting. A Flex Consumption app lists
 * each reference a second time as APPSETTING_<name>; that copy is folded into the setting it repeats, and the
 * setting counts as resolved only when every copy is.
 */
export function collapseReferences(values) {
  const names = new Set((values ?? []).map((v) => v?.name).filter(Boolean));
  const bySetting = new Map();
  for (const v of values ?? []) {
    if (!v?.name) continue;
    const stripped = v.name.startsWith(FLEX_DUPLICATE_PREFIX) ? v.name.slice(FLEX_DUPLICATE_PREFIX.length) : null;
    const setting = stripped && names.has(stripped) ? stripped : v.name;
    const status = v.properties?.status ?? 'Unknown';
    const entry = {
      setting,
      status,
      details: v.properties?.details ?? '',
      reference: v.properties?.reference ?? '',
    };
    const known = bySetting.get(setting);
    // Keep the copy that is not resolved, so a disagreement between the two copies is never hidden.
    if (!known || (known.status === RESOLVED && status !== RESOLVED)) bySetting.set(setting, entry);
  }
  return [...bySetting.values()].sort((a, b) => a.setting.localeCompare(b.setting));
}

export const isResolved = (references) => references.every((r) => r.status === RESOLVED);

/** One line per reference, for the log. The reference text names a vault and a secret, never a value. */
export function formatReferences(app, references) {
  return references.map((r) => `${r.status === RESOLVED ? 'ok  ' : 'FAIL'} ${app} ${r.setting}: ${r.status}${r.status === RESOLVED ? '' : ` (${r.details})`}`);
}

/**
 * The paths of Azure Resource Manager this command calls. Everything is built from parsed, validated names,
 * and each part is encoded on top of that.
 */
export const paths = {
  sites: (subscription, group) =>
    `/subscriptions/${subscription}/resourceGroups/${encodeURIComponent(group)}/providers/Microsoft.Web/sites?api-version=${SITES_API_VERSION}`,
  references: (siteId) => `${siteId}/config/configreferences/appsettings?api-version=${API_VERSION}`,
  refresh: (siteId) => `${siteId}/config/configreferences/appsettings/refresh?api-version=${API_VERSION}`,
};

/** Deployment slots are separate sites/slots resources and are not listed here; only the production slot of an app is checked. */
export function selectSites(sites, apps) {
  const wanted = new Set(apps.map((a) => a.toLowerCase()));
  const byId = new Map();
  for (const s of sites) {
    if (wanted.size === 0 || wanted.has(String(s.name).toLowerCase())) byId.set(String(s.id).toLowerCase(), { id: s.id, name: s.name, kind: s.kind ?? '' });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The path of a nextLink, or null when there is none. The bearer token only ever goes to Resource Manager, so a
 * link to any other origin is refused rather than followed.
 */
export function nextPath(nextLink) {
  if (!nextLink) return null;
  const url = new URL(nextLink);
  if (url.origin !== ARM) throw new Error(`Refused a nextLink outside ${ARM}: ${url.origin}`);
  return `${url.pathname}${url.search}`;
}

/**
 * A client for Azure Resource Manager: get(path) and post(path) return the parsed body and throw on an error
 * answer, with the HTTP status on error.status.
 *
 * Every request has a timeout. A 429, a 5xx, a timeout or a network error is tried again (requestAttempts in
 * all, waiting Retry-After or 2, 4, 8 s); a 401 gets one new token, because a token can run out during a long
 * wait. Anything else is reported as Azure gave it. fetchImpl, getToken and sleep are passed in for the tests.
 */
export function createArmClient({ fetchImpl, getToken, sleep, requestTimeoutSeconds = DEFAULTS.requestTimeoutSeconds, requestAttempts = DEFAULTS.requestAttempts }) {
  let token = getToken();
  async function call(method, path) {
    let renewed = false;
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(`${ARM}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(requestTimeoutSeconds * 1000),
        });
      } catch (e) {
        if (attempt < requestAttempts) {
          await sleep(2 ** attempt * 1000);
          continue;
        }
        throw new Error(`${method} ${path.split('?')[0]}: no answer after ${requestAttempts} attempts (${e.name}: ${e.message})`);
      }
      if (res.ok) {
        const text = await res.text();
        return text ? JSON.parse(text) : {};
      }
      if (res.status === 401 && !renewed) {
        renewed = true;
        token = getToken();
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < requestAttempts) {
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        await sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) : 2 ** attempt) * 1000);
        continue;
      }
      const body = await res.text();
      const error = new Error(`${method} ${path.split('?')[0]}: ${res.status} ${body.slice(0, 500)}`);
      error.status = res.status;
      throw error;
    }
  }
  return { get: (path) => call('GET', path), post: (path) => call('POST', path) };
}

/**
 * Every App Service and Function app of the resource groups, all pages. A resource group that does not exist
 * throws an error with notFound set to its name, before anything is refreshed.
 */
export async function listSites(client, subscription, groups) {
  const sites = [];
  for (const group of groups) {
    let next = paths.sites(subscription, group);
    while (next) {
      let page;
      try {
        page = await client.get(next);
      } catch (e) {
        if (e.status === 404) {
          const notFound = new Error(`Resource group "${group}" was not found in subscription ${subscription}. Nothing was refreshed.`);
          notFound.notFound = group;
          throw notFound;
        }
        throw e;
      }
      sites.push(...(page.value ?? []));
      next = nextPath(page.nextLink);
    }
  }
  return sites;
}

/** The apps asked for with --app that no resource group holds. */
export function missingApps(sites, apps) {
  const found = new Set(sites.map((s) => String(s.name).toLowerCase()));
  return apps.filter((a) => !found.has(a.toLowerCase()));
}

/**
 * Refreshes (or, with checkOnly, reads) the references of every site until all are resolved or the time is up.
 *
 * client.get(path) / client.post(path) return the parsed JSON body and throw on an error answer.
 * Returns { results: [{ name, references, skipped }], unresolved: [{ name, references }] }.
 *
 * The first pass reads every site, so a site without references is skipped and never refreshed (a refresh
 * restarts the app). In refresh mode every site with references is then refreshed once, whatever its status:
 * a reference can show Resolved and still hold an old value, for example after a certificate was synced again
 * in a recovery. Then only a site with a reference whose status can heal by waiting (RETRYABLE, above all
 * AccessToKeyVaultDenied while a new role assignment applies) is refreshed again every interval until the
 * timeout. A site whose only problems cannot heal that way (a missing secret, a wrong syntax) is not refreshed
 * again, so it is not restarted again and again; it is reported at once.
 */
export async function syncReferences({ client, sites, checkOnly, timeoutSeconds, intervalSeconds, now, sleep, log }) {
  const results = new Map();
  for (const site of sites) {
    const answer = await client.get(paths.references(site.id));
    const references = collapseReferences(answer?.value);
    if (references.length === 0) {
      results.set(site.name, { name: site.name, references: [], skipped: true });
      log(`skip ${site.name}: no Key Vault references`);
      continue;
    }
    results.set(site.name, { name: site.name, references, skipped: false, site });
  }

  // Waiting helps a site only while one of its unresolved references has a status that can heal by waiting.
  const pending = () => [...results.values()].filter((r) => !r.skipped && r.references.some((x) => x.status !== RESOLVED && RETRYABLE.has(x.status)));
  const started = now();

  // A refresh answer that lists no references is not taken as "all resolved" (every() on an empty list is true):
  // the site had references a moment ago, so its status is read again, and a site that still lists none is an error.
  const refresh = async (result) => {
    let references = collapseReferences((await client.post(paths.refresh(result.site.id)))?.value);
    if (references.length === 0) references = collapseReferences((await client.get(paths.references(result.site.id)))?.value);
    if (references.length === 0) throw new Error(`${result.name}: the refresh answered with no Key Vault references, and so did a second read, although the app has ${result.references.length}.`);
    result.references = references;
    result.refreshed = true;
  };

  // Check-only reads once: retrying a read changes nothing, because only a refresh or a settings change makes App Service read the vault again.
  if (!checkOnly) {
    for (const result of results.values()) {
      if (!result.skipped) await refresh(result);
    }
    while (pending().length > 0 && (now() - started) / 1000 + intervalSeconds <= timeoutSeconds) {
      const waiting = pending();
      log(`waiting ${intervalSeconds}s for ${waiting.length} app(s) whose access to the vault is not resolved yet: ${waiting.map((r) => r.name).join(', ')}`);
      await sleep(intervalSeconds * 1000);
      for (const result of waiting) await refresh(result);
    }
  }

  for (const result of results.values()) {
    if (!result.skipped) for (const line of formatReferences(result.name, result.references)) log(line);
  }

  const list = [...results.values()].map(({ site, ...rest }) => rest);
  return { results: list, unresolved: list.filter((r) => !r.skipped && !isResolved(r.references)) };
}
