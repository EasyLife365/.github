#!/usr/bin/env node
/**
 * Fails when a NuGet package would refuse the push this job is about to make. Run by
 * release_nuget_packages.yml right before the push, so that a refusal publishes nothing instead of half a
 * version. It publishes nothing itself: see lib/package-write-access.mjs.
 *
 * Environment:
 *   GH_TOKEN            the token the push uses (packages: write)
 *   PACKAGE_OWNER       the organization
 *   PACKAGES            the package names, one per line
 *   GITHUB_REPOSITORY   the releasing repository, named in the message
 */

import { appendFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { parsePackages } from './lib/package-visibility.mjs';
import { describe, errorLines, evaluate, readAccess, summary, warningLine } from './lib/package-write-access.mjs';
import { escapeCommandData } from './lib/pipeline-alert.mjs';

function fail(message) {
  console.log(`::error title=Package write access::${escapeCommandData(message)}`);
  process.exitCode = 1;
}

const { GH_TOKEN: token, PACKAGE_OWNER: owner, PACKAGES, GITHUB_REPOSITORY: repository } = process.env;
const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
const feed = 'https://nuget.pkg.github.com';

async function main() {
  if (!token) return fail('GH_TOKEN is not set.');
  if (!/^[A-Za-z0-9-]+$/.test(owner ?? '')) return fail('PACKAGE_OWNER is not an organization name.');
  const names = parsePackages(PACKAGES, 'nuget');
  if (names.length === 0) return fail('No package was named, so nothing was checked and nothing was published.');

  const results = [];
  for (let i = 0; i < names.length; i += 10) {
    results.push(...await Promise.all(names.slice(i, i + 10)
      .map((name) => readAccess({ api, feed, server, owner, name, token, fetchFn: fetch, wait }))));
  }
  for (const r of results) console.log(`${r.name}: ${escapeCommandData(describe(r))}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(results));

  const verdict = evaluate(results);
  const warning = warningLine(verdict);
  if (warning) console.log(`::warning title=Package write access::${escapeCommandData(warning)}`);
  if (!verdict.ok) errorLines(verdict, repository).forEach(fail);
}

main().catch((e) => fail(e.message));
