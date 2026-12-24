#!/usr/bin/env node
/**
 * Fails when a package a release just published is not internal. Run by release_nuget_packages.yml in
 * a job of its own, so that it can be re-run alone: publishing an existing version again is refused.
 *
 * Environment:
 *   GH_TOKEN        a token that can read the packages (packages: read)
 *   PACKAGE_OWNER   the organization
 *   PACKAGE_TYPE    nuget or npm
 *   PACKAGES        the package names, one per line
 *   PUBLISH_RESULT  the result of the publish job; anything but success changes the advice
 */

import { appendFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { errorLines, evaluate, parsePackages, readPackage, summary } from './lib/package-visibility.mjs';
import { escapeCommandData } from './lib/pipeline-alert.mjs';

function fail(message) {
  console.log(`::error title=Package visibility::${escapeCommandData(message)}`);
  process.exitCode = 1;
}

const { GH_TOKEN: token, PACKAGE_OWNER: owner, PACKAGE_TYPE: type, PACKAGES, PUBLISH_RESULT } = process.env;
const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const server = process.env.GITHUB_SERVER_URL || 'https://github.com';

async function main() {
  if (!token) return fail('GH_TOKEN is not set.');
  if (!/^[A-Za-z0-9-]+$/.test(owner ?? '')) return fail('PACKAGE_OWNER is not an organization name.');
  if (type !== 'nuget' && type !== 'npm') return fail('PACKAGE_TYPE must be nuget or npm.');
  const names = parsePackages(PACKAGES, type);
  if (names.length === 0) return fail('The publish job named no package, so nothing was checked. Check the published packages by hand; do not publish again.');

  const results = [];
  for (let i = 0; i < names.length; i += 10) {
    results.push(...await Promise.all(names.slice(i, i + 10)
      .map((name) => readPackage({ api, server, owner, type, name, token, fetchFn: fetch, wait }))));
  }
  for (const r of results) console.log(`${r.name}: ${escapeCommandData(r.error ?? r.visibility)}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(results));

  const verdict = evaluate(results);
  if (!verdict.ok) errorLines(verdict, PUBLISH_RESULT === 'success').forEach(fail);
}

main().catch((e) => fail(e.message));
