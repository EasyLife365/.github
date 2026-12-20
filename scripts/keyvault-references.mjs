#!/usr/bin/env node
/**
 * Refreshes and checks the Key Vault references of the App Service and Function apps in one or more resource
 * groups (EasyLife365/.github#214, cause in EasyLife365/Operations#321).
 *
 * Run it after a ring is provisioned or recovered, from a person's machine or from a workflow job
 * (actions/keyvault-references wraps it). It needs Node 20 or later and a signed-in Azure CLI: the CLI is
 * only asked for a token, every other call goes to Azure Resource Manager directly.
 *
 *   node scripts/keyvault-references.mjs --subscription <id> --resource-group <rg> [--resource-group <rg> ...]
 *
 * Without --check-only every app with references is refreshed, and the platform restarts it about 2 minutes
 * later. The usage text and the exit codes are in lib/keyvault-references.mjs (USAGE).
 */

import { spawnSync } from 'node:child_process';
import { DEFAULTS, USAGE, missingApps, parseArgs, paths, selectSites, syncReferences } from './lib/keyvault-references.mjs';

const ARM = 'https://management.azure.com';
const inActions = process.env.GITHUB_ACTIONS === 'true';

/** Workflow commands are read from the log; a % or a line break in a message must not end the command early. */
const escapeCommandData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

function exitWith(code, message) {
  if (message) console.error(inActions ? `::error title=Key Vault references::${escapeCommandData(message)}` : `ERROR: ${message}`);
  process.exit(code);
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.help) {
  console.log(USAGE);
  process.exit(0);
}
if (parsed.error) exitWith(2, `${parsed.error}\n\n${USAGE}`);
const options = parsed.options;

/** A token for Azure Resource Manager from the signed-in Azure CLI; the subscription is named so the default context is never used. */
function armToken() {
  // az is az.cmd on Windows, which Node only starts through a shell, so there the command is one string. Every
  // part of it is a literal or the subscription id, which parseArgs accepted only as a GUID.
  const args = ['account', 'get-access-token', '--subscription', options.subscription, '--resource', `${ARM}/`, '--query', 'accessToken', '-o', 'tsv'];
  const result = process.platform === 'win32'
    ? spawnSync(`az ${args.join(' ')}`, { encoding: 'utf8', shell: true })
    : spawnSync('az', args, { encoding: 'utf8' });
  if (result.error) exitWith(2, `The Azure CLI could not be started (${result.error.message}). Install it and sign in with az login.`);
  if (result.status !== 0 || !result.stdout.trim()) {
    exitWith(2, `The Azure CLI gave no token for subscription ${options.subscription}. Sign in with az login (or azure/login in a workflow) with an identity that can read the subscription.\n${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

let token = armToken();

async function call(method, path) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${ARM}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
    if (res.ok) {
      const text = await res.text();
      return text ? JSON.parse(text) : {};
    }
    // A token that ran out during a long wait is renewed once; anything else is reported as Azure gave it.
    if (res.status === 401 && attempt === 1) {
      token = armToken();
      continue;
    }
    const body = await res.text();
    const error = new Error(`${method} ${path.split('?')[0]}: ${res.status} ${body.slice(0, 500)}`);
    error.status = res.status;
    throw error;
  }
}

const client = { get: (path) => call('GET', path), post: (path) => call('POST', path) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listSites() {
  const sites = [];
  for (const group of options.resourceGroups) {
    let next = paths.sites(options.subscription, group);
    while (next) {
      let page;
      try {
        page = await client.get(next);
      } catch (e) {
        if (e.status === 404) exitWith(2, `Resource group "${group}" was not found in subscription ${options.subscription}. Nothing was refreshed.`);
        throw e;
      }
      sites.push(...(page.value ?? []));
      next = page.nextLink ? page.nextLink.replace(ARM, '') : null;
    }
  }
  return sites;
}

try {
  const all = await listSites();
  const missing = missingApps(all, options.apps);
  if (missing.length > 0) exitWith(2, `Not found in the resource groups given: ${missing.join(', ')}. Nothing was refreshed.`);
  const sites = selectSites(all, options.apps);
  if (sites.length === 0) {
    console.log('No App Service or Function apps in the resource groups given: nothing to do.');
    process.exit(0);
  }

  console.log(`${options.checkOnly ? 'Checking' : 'Refreshing'} the Key Vault references of ${sites.length} app(s) in ${options.resourceGroups.join(', ')}.`);
  const { results, unresolved } = await syncReferences({
    client,
    sites,
    checkOnly: options.checkOnly,
    timeoutSeconds: options.timeoutSeconds,
    intervalSeconds: options.intervalSeconds,
    now: () => Date.now(),
    sleep,
    log: (line) => console.log(line),
  });

  if (unresolved.length > 0) {
    for (const r of unresolved) {
      for (const ref of r.references.filter((x) => x.status !== 'Resolved')) {
        console.error(inActions
          ? `::error title=Key Vault reference not resolved::${escapeCommandData(`${r.name} ${ref.setting}: ${ref.status} (${ref.details})`)}`
          : `NOT RESOLVED: ${r.name} ${ref.setting}: ${ref.status} (${ref.details})`);
      }
    }
    exitWith(1, `${unresolved.length} app(s) still have Key Vault references that are not resolved${options.checkOnly ? '' : ` after ${options.timeoutSeconds}s`}. Check the app's identity, its role on the vault, the vault's firewall and the secret's name.`);
  }

  const refreshed = results.filter((r) => r.refreshed).length;
  if (refreshed > 0 && options.restartWaitSeconds > 0) {
    console.log(`All references resolved. Waiting ${options.restartWaitSeconds}s for the platform to restart the ${refreshed} refreshed app(s), so a health check after this sees the new process.`);
    await sleep(options.restartWaitSeconds * 1000);
  } else if (refreshed > 0) {
    console.log(`All references resolved. The platform restarts the ${refreshed} refreshed app(s) within about ${DEFAULTS.restartWaitSeconds}s.`);
  } else {
    console.log('All references resolved.');
  }
} catch (e) {
  exitWith(2, e.message);
}
