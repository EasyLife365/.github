import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorLine, parsePush, summary } from './publish-failure.mjs';

const context = { version: '6.0.14', repository: 'EasyLife365/EasyLife365-Core', url: (n) => `https://gh/${n}` };
const pushing = (name) => `Pushing ${name}.6.0.14.nupkg to 'https://nuget.pkg.github.com/EasyLife365'...\n  PUT https://nuget.pkg.github.com/EasyLife365/`;
const pushed = (name) => `${pushing(name)}\n  OK https://nuget.pkg.github.com/EasyLife365/ 382ms\nYour package was pushed.`;
// As the release of Core v6.0.14 wrote it.
const conflict = (name) => `${pushing(name)}
warn : Error: Version 6.0.14 of "${name}" has already been pushed.
  Conflict https://nuget.pkg.github.com/EasyLife365/ 438ms
To skip already published packages, use the option --skip-duplicate
error: Response status code does not indicate success: 409 (Conflict).`;
const forbidden = (name) => `${pushing(name)}\n  Forbidden https://nuget.pkg.github.com/EasyLife365/ 90ms\nerror: Response status code does not indicate success: 403 (Forbidden).`;
const names = ['EL.Core', 'EL.Storage.Images', 'EL.Storage.Queues'];

test('409: names the package, what was published and what was not tried', () => {
  const result = parsePush([pushed('EL.Storage.Queues'), conflict('EL.Storage.Images')].join('\n'), names, '6.0.14');
  assert.equal(result.failed.name, 'EL.Storage.Images');
  assert.equal(result.failed.status, 409);
  assert.deepEqual(result.published, ['EL.Storage.Queues']);
  assert.deepEqual(result.notPublished, ['EL.Core']);
  const text = summary(result, context);
  assert.match(text, /^### Release stopped at EL\.Storage\.Images\n/);
  assert.match(text, /version 6\.0\.14 of this package was already pushed/);
  assert.match(text, /No setting of the package has to be changed\. Do not use version 6\.0\.14.*next version.*somebody else may have pushed it: tell an organization owner/);
  assert.match(text, /Published \(1\)<\/summary>\n\n- EL\.Storage\.Queues\n/);
  assert.match(text, /Not tried \(1\)<\/summary>\n\n- EL\.Core\n/);
  assert.match(text, /1 of 3 packages/);
  assert.match(errorLine(result, context), /^EL\.Storage\.Images 6\.0\.14 stopped the release\./);
});

test('403: asks for the Write role, with the link of the package', () => {
  const result = parsePush(forbidden('EL.Core'), names, '6.0.14');
  assert.match(errorLine(result, context), /EL\.Core 6\.0\.14 stopped.*does not let EasyLife365\/EasyLife365-Core publish.*https:\/\/gh\/EL\.Core.*If it is, .*Write role.*Then choose Re-run failed jobs\. If it is not.*This run published no package of version 6\.0\.14/);
});

test('another answer of the feed is reported as it is', () => {
  const result = parsePush(conflict('EL.Core').replace('409 (Conflict)', '503 (Service Unavailable)'), names, '6.0.14');
  assert.match(errorLine(result, context), /EL\.Core.*answered 503.*only unavailable, choose Re-run failed jobs\./);
});

test('401: the token is the cause, not the package', () => {
  const line = errorLine(parsePush(forbidden('EL.Core').replace('403 (Forbidden)', '401 (Unauthorized)'), names, '6.0.14'), context);
  assert.match(line, /did not accept the token.*not a setting of the package/);
  assert.doesNotMatch(line, /Write role/);
});

test('after a partial push a release needs the next version, a pre-release only a re-run', () => {
  const log = [pushed('EL.Storage.Queues'), forbidden('EL.Core')].join('\n');
  assert.match(errorLine(parsePush(log, names, '6.0.14'), context), /Then publish a new release with the next version\..*published only in part/);
  const pre = parsePush(log.replaceAll('6.0.14', '6.1.0-pr1'), names, '6.1.0-pr1');
  assert.equal(pre.failed.name, 'EL.Core');
  assert.match(errorLine(pre, { ...context, version: '6.1.0-pr1' }), /Then choose Re-run failed jobs: a pre-release skips/);
});

test('the last answer of the feed counts', () => {
  const log = forbidden('EL.Core').replace('403 (Forbidden)', '503 (Service Unavailable)') + '\nerror: Response status code does not indicate success: 403 (Forbidden).';
  assert.equal(parsePush(log, names, '6.0.14').failed.status, 403);
});

test('nothing is claimed about what was published when the output does not show it', () => {
  const text = summary(parsePush('', names, '6.0.14'), context);
  assert.match(text, /does not show whether a package of version 6\.0\.14 was published/);
  assert.match(text, /\*\*Published:\*\* not known/);
  assert.match(errorLine(parsePush(names.map(pushed).join('\n'), names, '6.0.14'), context), /every package of version 6\.0\.14 was pushed/);
});

test('no package is named when the output does not show one', () => {
  for (const log of ['', undefined, 'error: File does not exist (nupkgs/*.nupkg).', pushed('EL.Core')]) {
    const result = parsePush(log, names, '6.0.14');
    assert.equal(result.failed, undefined);
    assert.match(summary(result, context), /^### Release stopped while publishing\n[^]*does not show which package/);
  }
});

test('a name that was not packed is never reported', () => {
  assert.equal(parsePush(conflict('EL.Other'), names, '6.0.14').failed, undefined);
});

test('a name that starts like another one is not mixed up with it', () => {
  const result = parsePush([pushed('EL.Storage'), conflict('EL.Storage.Tables')].join('\n'), ['EL.Storage', 'EL.Storage.Tables'], '6.0.14');
  assert.equal(result.failed.name, 'EL.Storage.Tables');
  assert.deepEqual(result.published, ['EL.Storage']);
});

test('pre-release: a version the push skipped is not the one that failed', () => {
  const result = parsePush([conflict('EL.Core').replace(/\nerror:.*/, ''), pushed('EL.Storage.Queues'), forbidden('EL.Storage.Images')].join('\r\n'), names, '6.0.14');
  assert.equal(result.failed.name, 'EL.Storage.Images');
  assert.deepEqual(result.existed, ['EL.Core']);
  assert.deepEqual(result.notPublished, []);
});

test('text of the feed cannot add markup to the summary', () => {
  const log = conflict('EL.Core').replace('has already been pushed', '<img src=x> [a](https://evil) | x');
  assert.doesNotMatch(summary(parsePush(log, names, '6.0.14'), context), /<img|\[a\]|https:\/\/evil/);
});
