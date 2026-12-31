#!/usr/bin/env node
/**
 * Names the package that stopped a NuGet publish, on the run's summary page and as an error. Run by
 * release_nuget_packages.yml only after the push failed. It reports and never changes the result.
 *
 * Environment:
 *   PUSH_LOG            the file with the output of the push
 *   PACKAGES            the names of the packed packages, one per line
 *   VERSION             the version that was published
 *   PACKAGE_OWNER       the organization
 *   GITHUB_REPOSITORY   the releasing repository, named in the message
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { packageUrl, parsePackages } from './lib/package-visibility.mjs';
import { escapeCommandData } from './lib/pipeline-alert.mjs';
import { errorLine, parsePush, summary } from './lib/publish-failure.mjs';

const { PUSH_LOG, PACKAGES, VERSION: version, PACKAGE_OWNER: owner, GITHUB_REPOSITORY: repository } = process.env;
const server = process.env.GITHUB_SERVER_URL || 'https://github.com';

const log = PUSH_LOG && existsSync(PUSH_LOG) ? readFileSync(PUSH_LOG, 'utf8') : '';
const result = parsePush(log, parsePackages(PACKAGES, 'nuget'), version);
const context = { version, repository, url: (name) => packageUrl({ server, owner, type: 'nuget', name }) };

console.log(`::error title=Publish packages::${escapeCommandData(errorLine(result, context))}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(result, context));
