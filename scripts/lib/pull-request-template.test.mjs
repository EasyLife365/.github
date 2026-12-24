// The template GitHub puts in every new pull request. Left unchanged it must not pass the issue link
// check, and it must not show anything internal: this repository is public. The list of internal names
// below catches the usual ones only; never add a real tenant or customer name to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const template = readFileSync(join(root, '.github', 'pull_request_template.md'), 'utf8').replace(/\r\n/g, '\n');

// Runs the real compliance script on a pull request with this body and no changed files.
function compliance(body) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-template-'));
  try {
    const eventPath = join(dir, 'event.json');
    writeFileSync(eventPath, JSON.stringify({
      pull_request: {
        number: 1, title: 'Add the export button. Closes #1', body,
        user: { login: 'someone', type: 'User' }, head: { ref: 'pr1' }, base: {},
      },
    }));
    // rule-copies compares real commits, which this made-up pull request does not have.
    const env = { ...process.env, GITHUB_EVENT_PATH: eventPath, INPUT_SKIP_CHECKS: 'rule-copies' };
    delete env.GITHUB_STEP_SUMMARY;
    return spawnSync(process.execPath, [join(root, 'scripts', 'pr-compliance.mjs')], { cwd: root, env, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a pull request that keeps the template unchanged fails the issue link check', () => {
  const run = compliance(template);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /::error.*The pull request body has no issue keyword/);
});

test('the template passes once an issue number is filled in', () => {
  const run = compliance(template.replace('- Closes #<!-- issue number -->', '- Closes #1'));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('the review loop finds its placeholder exactly once, under its heading', () => {
  assert.equal(template.split('## Review loop\n\n_Filled in when the review loop closes._\n').length, 2);
});

test('the template shows nothing internal and no link that breaks in another repository', () => {
  assert.doesNotMatch(template, /github-private|EasyLife365-|Operations#|key ?vault|vault\.azure|onmicrosoft|sharepoint|enforce|\.(ps1|[cm]?js|sh)\b/i);
  assert.doesNotMatch(template, /\]\((?!https:\/\/)/);
});
