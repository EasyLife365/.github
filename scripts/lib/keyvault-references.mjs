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

export const DEFAULTS = Object.freeze({
  timeoutSeconds: 600,
  intervalSeconds: 30,
  restartWaitSeconds: 150,
});

export const USAGE = `Usage: node scripts/keyvault-references.mjs --subscription <id> --resource-group <name> [--resource-group <name> ...]
       [--app <name> ...] [--check-only] [--timeout <seconds>] [--interval <seconds>] [--restart-wait <seconds>]

  --subscription     the subscription id of the resource groups (always explicit: the default az context is never used)
  --resource-group   a resource group whose App Service and Function apps are checked; repeat for several
  --app              only these apps of the resource groups; repeat for several (default: every app)
  --check-only       read the status only: no refresh, so no app restarts
  --timeout          how long to keep retrying a reference that is not resolved (default ${DEFAULTS.timeoutSeconds})
  --interval         seconds between two attempts (default ${DEFAULTS.intervalSeconds})
  --restart-wait     seconds to wait after the refresh for the platform to restart the apps (default ${DEFAULTS.restartWaitSeconds}, 0 = do not wait)

Exit codes: 0 every reference is resolved, 1 a reference is still not resolved, 2 wrong arguments or Azure refused a call.`;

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
  return sites
    .filter((s) => wanted.size === 0 || wanted.has(String(s.name).toLowerCase()))
    .map((s) => ({ id: s.id, name: s.name, kind: s.kind ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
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
 * in a recovery. A site whose references are not all resolved is refreshed again every interval until the
 * timeout, because a new role assignment takes minutes to apply.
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

  const pending = () => [...results.values()].filter((r) => !r.skipped && !isResolved(r.references));
  const started = now();

  if (!checkOnly) {
    for (const result of results.values()) {
      if (result.skipped) continue;
      const answer = await client.post(paths.refresh(result.site.id));
      result.references = collapseReferences(answer?.value);
      result.refreshed = true;
    }
  }

  // Check-only reads once: retrying a read changes nothing, because only a refresh or a settings change makes App Service read the vault again.
  if (!checkOnly) {
    while (pending().length > 0 && (now() - started) / 1000 + intervalSeconds <= timeoutSeconds) {
      const waiting = pending();
      log(`waiting ${intervalSeconds}s for ${waiting.length} app(s) with references not resolved: ${waiting.map((r) => r.name).join(', ')}`);
      await sleep(intervalSeconds * 1000);
      for (const result of waiting) {
        const answer = await client.post(paths.refresh(result.site.id));
        result.references = collapseReferences(answer?.value);
      }
    }
  }

  for (const result of results.values()) {
    if (!result.skipped) for (const line of formatReferences(result.name, result.references)) log(line);
  }

  const list = [...results.values()].map(({ site, ...rest }) => rest);
  return { results: list, unresolved: list.filter((r) => !r.skipped && !isResolved(r.references)) };
}
