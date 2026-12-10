#!/usr/bin/env node
// EasyLife 365 pull request compliance checks.
//
// The deterministic half of PR review: facts a script can settle, with no model involved and
// no false positives. The judgement half -- correctness, conformance, reuse, simplification --
// runs separately in pr_code_review.yml and is told not to restate anything checked here.
//
// Everything below was an honour-system checkbox in the contributing guide, self-attested by
// the author of the change.
//
// Design rules for anything added here:
//
//   1. A check fails only on something the author of THIS pull request can fix. Pre-existing
//      state is a warning, never an error -- an unrelated change must not be blocked by a
//      condition it did not create.
//   2. A check reads the checkout, not the diff, wherever the checkout gives a clearer answer,
//      but only runs when the pull request touched the relevant files.
//   3. Every finding names the file and says what to do. An annotation nobody can act on is
//      noise, and noise is how a required check gets disabled.
//
// Configuration arrives as environment variables set from the reusable workflow's inputs.
// See .github/workflows/pr_compliance.yml.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isValidBranchName, branchNameMessage } from './lib/branch-name.mjs';
import { RULE_COPY_PATH, refusedCopyChanges } from './lib/rule-copies.mjs';

const env = process.env;

const cfg = {
  solutionFile: (env.INPUT_SOLUTION_FILE || '').trim(),
  testFolderPolicy: (env.INPUT_TEST_FOLDER_POLICY || 'off').trim(),
  failOnBranchName: (env.INPUT_FAIL_ON_BRANCH_NAME || 'false') === 'true',
  strictPackageVersions: (env.INPUT_STRICT_PACKAGE_VERSIONS || 'false') === 'true',
  skipChecks: (env.INPUT_SKIP_CHECKS || '').split(',').map((s) => s.trim()).filter(Boolean),
};

const errors = [];
const warnings = [];
const notices = [];

/** GitHub Actions annotation, plus a row for the job summary. */
function report(level, check, message, file, line) {
  const bucket = level === 'error' ? errors : level === 'warning' ? warnings : notices;
  bucket.push({ check, message, file });

  const props = [];
  if (file) props.push(`file=${file}`);
  if (line) props.push(`line=${line}`);
  const location = props.length ? ` ${props.join(',')}` : '';
  // A literal newline would terminate the workflow command, so fold the message onto one line.
  const flat = message.replace(/\r?\n/g, ' ');
  console.log(`::${level}${location},title=${check}::${flat}`);
}

const fail = (check, message, file, line) => report('error', check, message, file, line);
const warn = (check, message, file, line) => report('warning', check, message, file, line);
const note = (check, message, file, line) => report('notice', check, message, file, line);

const enabled = (check) => !cfg.skipChecks.includes(check);

// ---------------------------------------------------------------------------------------------
// Pull request context
//
// MERGE QUEUE
//
// A merge_group event carries no pull_request field at all -- GitHub's own schema for the
// payload has no such field. The CONTENT checks (secrets, react-table, el-package-versions,
// solution-membership, test-folder, restricted-paths, prerelease-pin) don't need it: they read
// the diff and the checkout, and merge_group supplies its own base_sha/head_sha for exactly
// that purpose -- the merge group's temporary commit, the actual merged result being tested.
//
// DECISION, recorded here per EasyLife365/.github#96's own acceptance criteria: the PR-metadata
// checks (pr-title, branch-name) are SKIPPED on merge_group, explicitly and visibly (a notice
// naming why), not silently passed. A prior version of this file re-fetched the pull request's
// current title/body over the API instead to close the small TOCTOU gap that skipping leaves
// (a body edit after queue admission isn't re-checked) -- reverted (EasyLife365/.github#127)
// because the extra pull-requests: read permission it needed broke workflow startup for every
// caller that hadn't also been updated to grant it, taking down BOTH required checks (not just
// this one) org-wide. Redo the re-fetch only alongside a coordinated caller-side permissions
// rollout, not as a same-file change here.

if (!env.GITHUB_EVENT_PATH || !existsSync(env.GITHUB_EVENT_PATH)) {
  console.error('No GITHUB_EVENT_PATH. This script runs on a pull_request or merge_group event.');
  process.exit(1);
}

const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
const pr = event.pull_request;
const mergeGroup = event.merge_group;

if (!pr && !mergeGroup) {
  console.error('Event payload has no pull_request or merge_group. Trigger this on one of those.');
  process.exit(1);
}

// The queue's temporary branch name looks like "refs/heads/gh-readonly-queue/main/pr-123-<sha>".
const PR_NUMBER_IN_REF = /\/pr-(\d+)-[0-9a-f]+$/;

const title = pr ? pr.title || '' : '';
const body = pr ? pr.body || '' : '';
const branch = pr ? pr.head?.ref || '' : '';
const baseSha = pr ? pr.base?.sha : mergeGroup.base_sha;
const headSha = pr ? pr.head?.sha : mergeGroup.head_sha;
const author = pr ? pr.user?.login || '' : '';
const prNumber = pr ? pr.number : PR_NUMBER_IN_REF.exec(mergeGroup.head_ref || '')?.[1];

const isBot = pr ? pr.user?.type === 'Bot' || /\[bot\]$/.test(author) : false;

// ---------------------------------------------------------------------------------------------
// Changed files
//
// Three-dot diff against the merge base, so a stale branch is not blamed for what has landed
// on main since it was cut. Requires fetch-depth: 0 in the caller.

function changedFiles() {
  if (!baseSha || !headSha) return [];
  let raw;
  try {
    raw = execFileSync('git', ['diff', '--name-status', '-M', `${baseSha}...${headSha}`], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    console.error(`Could not diff ${baseSha}...${headSha}. Is the caller using fetch-depth: 0?`);
    console.error(err.stderr?.toString?.() ?? err.message);
    process.exit(1);
  }

  return raw
    .split('\n')
    .filter(Boolean)
    .map((row) => {
      const parts = row.split('\t');
      const status = parts[0][0];
      // A rename row is "R100\told\tnew": the new path is what the pull request adds.
      const path = parts[parts.length - 1];
      return { status, path };
    });
}

const files = changedFiles();
const added = files.filter((f) => f.status === 'A' || f.status === 'R').map((f) => f.path);
const touched = files.filter((f) => f.status !== 'D').map((f) => f.path);
const touchedSet = new Set(touched);

const touchedAny = (pattern) => touched.some((p) => pattern.test(p));

console.log(
  pr
    ? `Pull request #${prNumber} by ${author}${isBot ? ' (bot)' : ''}`
    : `Merge group for pull request #${prNumber ?? '?'} (${mergeGroup.head_ref})`,
);
console.log(`Branch: ${branch || '(none -- merge group)'}`);
console.log(`Changed files: ${files.length} (${added.length} added)`);
console.log('');

// ---------------------------------------------------------------------------------------------
// 1. Issue keyword
//
// The body is the hard requirement: GitHub links on the body, so a missing keyword there is a
// failure -- nothing can recover it and the traceability record is lost.
//
// A missing keyword in the title stays a warning. It used to be one because sync-pr-title.yml
// was about to append it; that workflow is gone, so the title is now written by hand. The
// warning is kept rather than promoted to a failure because that is a policy decision, not a
// consequence of removing the automation. Promote it if titles start drifting.
//
// BOTS ARE EXEMPT, as of 2026-09-21. Dependabot and Renovate never reference an issue -- there is
// no issue to reference, the dependency graph is the traceability record -- so every dependency
// bump PR was failing this check unconditionally before this exemption existed, on every
// repository, with no way to fix it from the PR itself. That made `compliance-gate / Compliance`
// a required check a bot-authored PR could NEVER pass, which is the same class of defect fixed for
// `agent-review` on 2026-09-18 (issue #150): a required check that can never report -- or here,
// can never pass -- blocks a pull request forever. `branch-name` a few lines below already exempts
// bots for the same reason; this check simply hadn't been given the same guard.

// An issue reference is either GitHub's short form (bare #n, or owner/repo#n for a cross-repo
// reference) or a full github.com/.../issues|pull/n URL -- GitHub's own keyword-linking and
// auto-linking treat both forms identically, so this check must too. Missing the URL form here
// rejected a genuinely valid PR body (EasyLife365-Exchange#1826, "Associates
// https://github.com/.../issues/336") that GitHub itself linked correctly.
const ISSUE_REF = String.raw`(?:[\w.-]+\/[\w.-]+)?#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+`;
const KEYWORD_IN_BODY = new RegExp(String.raw`\b(Closes|Fixes|Associates|Resolves)\s+(?:${ISSUE_REF})`, 'i');
// Symmetric with KEYWORD_IN_BODY: a title correctly ending in "Associates owner/repo#n" or the
// full URL form used to trigger this (advisory) warning for using the "wrong" form, when neither
// is wrong -- only a bare, unqualified "#n" ever needed narrowing down to that one shape.
const KEYWORD_SUFFIX = new RegExp(String.raw`\.\s*(Closes|Fixes|Associates)\s+(?:${ISSUE_REF})\.?\s*$`, 'i');

if (enabled('pr-title') && !pr) {
  note(
    'pr-title',
    'Skipped under merge_group -- the pull_request-triggered run already checked this before ' +
      'the pull request entered the queue, and nothing about its title or body changes by ' +
      'entering it.',
  );
} else if (enabled('pr-title') && !isBot) {
  if (!KEYWORD_IN_BODY.test(body)) {
    fail(
      'pr-title',
      'The pull request body has no issue keyword. Add "Closes #<n>", "Fixes #<n>" for a bug, ' +
        'or "Associates #<n>" when the work does not fully resolve the issue. GitHub links the ' +
        'issue from the body, which is what makes the pull request traceable.',
    );
  } else if (!KEYWORD_SUFFIX.test(title)) {
    warn(
      'pr-title',
      `The title does not end with the keyword and issue number: "${title}". ` +
        'The expected form is "<statement>. Closes #<n>".',
    );
  }
}

// ---------------------------------------------------------------------------------------------
// 2. Secrets and credential artifacts
//
// Only newly added paths. Several repositories already track files matching these patterns --
// Exchange has seven integration settings files holding live keys -- and blocking every
// unrelated pull request in those repositories would achieve nothing but getting this check
// switched off. Removing what is already tracked is separate, deliberate work.

const DENIED = [
  { re: /(^|\/)local\.settings\.json$/i, why: 'holds connection strings and tenant secrets' },
  { re: /\.(pfx|p12|pem|key|jks)$/i, why: 'is a private key or certificate store' },
  { re: /(^|\/)integration\.json$/i, why: 'holds live tenant credentials in this estate' },
  { re: /(^|\/)appsettings\.Integration\.json$/i, why: 'holds live tenant credentials in this estate' },
  { re: /\.publishsettings$/i, why: 'holds deployment credentials' },
  { re: /(^|\/)\.env$/i, why: 'holds environment secrets; commit .env.example instead' },
  { re: /(^|\/)secrets?\.(json|ya?ml)$/i, why: 'is named as a secret store' },
];

if (enabled('secrets')) {
  for (const path of added) {
    for (const rule of DENIED) {
      if (rule.re.test(path)) {
        fail(
          'secrets',
          `${basename(path)} ${rule.why}, and this pull request adds it to the repository. ` +
            'Remove it from the branch and rotate anything it contained -- git history keeps ' +
            'it even after a later deletion.',
          path,
        );
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 3. react-table
//
// A hard estate rule: both React libraries pin the peer dependency below 9, and v9 is a
// different library with an incompatible API. Only checked when the pull request touched
// dependency manifests, so it cannot block unrelated work.

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function majorOf(range) {
  const m = String(range).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

if (enabled('react-table') && touchedAny(/(^|\/)(package\.json|yarn\.lock|package-lock\.json)$/)) {
  const manifests = touched.filter((p) => /(^|\/)package\.json$/.test(p) && existsSync(p));
  for (const manifest of manifests) {
    const pkg = readJson(manifest);
    if (!pkg) continue;
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'resolutions']) {
      const range = pkg[section]?.['react-table'];
      if (!range) continue;
      const major = majorOf(range);
      if (major !== null && major >= 9) {
        fail(
          'react-table',
          `${section}.react-table is "${range}". react-table 9 is a different library with an ` +
            'incompatible API, and both EasyLife React libraries pin their peer dependency ' +
            'below 9. This upgrade is declined by standing decision, not deferred.',
          manifest,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 4. EL.* package version uniformity
//
// Mixed versions of the shared suite in one repository produce NU1605. Warned rather than
// failed by default: a repository can arrive at this state without the current pull request
// having caused it, and the three published client packages version independently on purpose.

const INDEPENDENT_PACKAGES = new Set([
  'EL.Approvals.Interface',
  'EL.EasyHub.Client',
  'EL.Notification.Client',
]);

if (enabled('el-package-versions') && touchedAny(/\.csproj$|(^|\/)Directory\.Packages\.props$/i)) {
  const projects = execFileSync('git', ['ls-files', '*.csproj', 'Directory.Packages.props'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);

  /** package name -> Map(version -> [files]) */
  const versions = new Map();

  for (const project of projects) {
    if (!existsSync(project)) continue;
    const xml = readFileSync(project, 'utf8');
    const re = /<PackageReference\s+(?:Update|Include)="(EL\.[^"]+)"[^>]*?Version="([^"]+)"/gi;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const [, name, version] = m;
      if (INDEPENDENT_PACKAGES.has(name)) continue;
      if (!versions.has(name)) versions.set(name, new Map());
      const byVersion = versions.get(name);
      if (!byVersion.has(version)) byVersion.set(version, []);
      byVersion.get(version).push(project);
    }
  }

  // The suite moves together, so compare across packages as well as within one.
  const suiteVersions = new Map();
  for (const [name, byVersion] of versions) {
    for (const [version, inFiles] of byVersion) {
      if (!suiteVersions.has(version)) suiteVersions.set(version, []);
      suiteVersions.get(version).push(`${name} in ${inFiles.length} project(s)`);
    }
  }

  if (suiteVersions.size > 1) {
    const detail = [...suiteVersions.entries()]
      .map(([version, uses]) => `${version} (${uses.join('; ')})`)
      .join(' vs ');
    const message =
      `The EL.* suite is on more than one version in this repository: ${detail}. ` +
      'Mixed versions produce NU1605 at restore. Upgrade the suite together.';
    if (cfg.strictPackageVersions) fail('el-package-versions', message);
    else warn('el-package-versions', message);
  }
}

// ---------------------------------------------------------------------------------------------
// 5. Solution membership
//
// A project missing from the solution builds locally through a project reference and is
// invisible to CI, which builds the solution.

if (enabled('solution-membership') && cfg.solutionFile) {
  const newProjects = added.filter((p) => /\.csproj$/i.test(p));
  if (newProjects.length > 0) {
    if (!existsSync(cfg.solutionFile)) {
      warn(
        'solution-membership',
        `solution-file input is "${cfg.solutionFile}", which does not exist in this repository. ` +
          'Correct the caller workflow.',
      );
    } else {
      const solution = readFileSync(cfg.solutionFile, 'utf8');
      for (const project of newProjects) {
        const name = basename(project);
        // .sln stores backslash paths, .slnx forward -- match on the file name, which both carry.
        if (!solution.includes(name)) {
          fail(
            'solution-membership',
            `${name} is not in ${cfg.solutionFile}. It will build locally through a project ` +
              'reference and never build in CI, which builds the solution.',
            project,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 6. Test folder placement
//
// Opt-in, because it is true of exactly one repository today. Collaboration's PR CI selects unit
// tests by namespace with the xunit v3 query filter "/*/*Unit*/*/*", so a test outside a Unit/
// folder is never executed on a pull request. It does not fail -- it does not run, and its
// green status means nothing.

if (enabled('test-folder') && cfg.testFolderPolicy === 'unit-integration') {
  const newTests = added.filter(
    (p) => /\.cs$/i.test(p) && /(Tests?|UnitTests)[./\\]/i.test(p) && /Tests?\b/i.test(p),
  );
  for (const path of newTests) {
    const segments = path.split(/[\\/]/);
    const inUnit = segments.some((s) => /^Unit$/i.test(s));
    const inIntegration = segments.some((s) => /^Integration$/i.test(s));
    if (!inUnit && !inIntegration) {
      fail(
        'test-folder',
        `${basename(path)} is outside a Unit/ or Integration/ folder. PR CI selects unit tests ` +
          'by namespace with --filter-query "/*/*Unit*/*/*", so this test will not run on a ' +
          'pull request and its passing status would be meaningless. Move it under Unit/ ' +
          '(or Integration/ if it needs a tenant or Azurite).',
        path,
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 7. Branch naming
//
// Warned by default. The convention is real but predates most live branches, and renaming a
// branch mid-review costs more than it returns. Bots are exempt: their branch names are theirs.

const BRANCH_OK = /^[a-z][a-z-]*\/(pr\d+|[A-Za-z0-9._-]*\d+)(-\d+)?$/;

if (enabled('branch-name') && !pr) {
  note(
    'branch-name',
    'Skipped under merge_group -- the pull_request-triggered run already checked this before ' +
      'the pull request entered the queue, and the queue\'s own temporary branch name is not ' +
      'the pull request\'s real branch.',
  );
} else if (enabled('branch-name') && !isBot && branch && !isValidBranchName(branch)) {
  const message = branchNameMessage(branch);
  if (cfg.failOnBranchName) fail('branch-name', message);
  else warn('branch-name', message);
}

// ---------------------------------------------------------------------------------------------
// 8. Restricted paths
//
// A notice, not a gate. The rule these carry is a human one: workflow and infrastructure
// changes always need explicit human approval, and an automated approval is not sufficient.
// A workflow cannot enforce that -- branch protection and a reviewer can -- so this exists to
// make sure nobody merges one without noticing what it was.

const RESTRICTED = [
  { re: /^\.github\/workflows\//, what: 'a GitHub Actions workflow' },
  { re: /^(bicep|infra)\//, what: 'infrastructure as code' },
];

if (enabled('restricted-paths')) {
  const hits = new Map();
  for (const path of touched) {
    for (const rule of RESTRICTED) {
      if (rule.re.test(path)) {
        if (!hits.has(rule.what)) hits.set(rule.what, []);
        hits.get(rule.what).push(path);
      }
    }
  }
  for (const [what, paths] of hits) {
    note(
      'restricted-paths',
      `This pull request changes ${what} (${paths.length} file(s), e.g. ${paths[0]}). ` +
        'These always require explicit human approval before merge -- an automated approval is ' +
        'not sufficient. Tag a tech lead as a required reviewer and tick the restricted-path ' +
        'box in the pull request body.',
      paths[0],
    );
  }
}

// ---------------------------------------------------------------------------------------------
// 9. Prerelease pins on main
//
// A required check, not advisory: Stage 4 publishes prerelease packages precisely so a lane or a
// fan-out draft can pin one before the library it depends on has actually released. That pin is
// meant to be temporary, swapped for the released version before merge -- if it reaches main,
// either the fan-out merged out of order or someone bypassed the swap. Scoped to files THIS pull
// request touched, the same as react-table above: a stale pin sitting untouched elsewhere in the
// repository is not something this pull request's author can fix in scope, so it is not this
// pull request's failure to report (design rule 1 at the top of this file).

const PRERELEASE_PIN = /-(collab|mail|identity|meet|hub|approvals|notification|core|react)\d+\b|-local\b/i;

if (
  enabled('prerelease-pin') &&
  touchedAny(/\.csproj$|(^|\/)Directory\.Packages\.props$|(^|\/)package\.json$/i)
) {
  const nugetManifests = touched.filter(
    (p) => /\.csproj$|(^|\/)Directory\.Packages\.props$/i.test(p) && existsSync(p),
  );
  for (const manifest of nugetManifests) {
    let xml;
    try {
      xml = readFileSync(manifest, 'utf8');
    } catch {
      continue;
    }
    // Matches both quote styles -- MSBuild accepts either, and a check that only recognises
    // one is a check an author can silently step around by using the other.
    const re = /Version=(?:"([^"]+)"|'([^']+)')/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const version = m[1] ?? m[2];
      if (PRERELEASE_PIN.test(version)) {
        fail(
          'prerelease-pin',
          `${version} is a prerelease pin. Prerelease versions are published for review in a lane, ` +
            'never for main to depend on -- swap it for the released version before merging.',
          manifest,
        );
      }
    }
  }

  const npmManifests = touched.filter((p) => /(^|\/)package\.json$/.test(p) && existsSync(p));
  for (const manifest of npmManifests) {
    const pkg = readJson(manifest);
    if (!pkg) continue;
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'resolutions']) {
      for (const [name, version] of Object.entries(pkg[section] || {})) {
        if (typeof version === 'string' && PRERELEASE_PIN.test(version)) {
          fail(
            'prerelease-pin',
            `${section}.${name} is "${version}", a prerelease pin. Prerelease versions are ` +
              'published for review in a lane, never for main to depend on -- swap it for the ' +
              'released version before merging.',
            manifest,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 10. Generated rule copies
//
// A failure. A .claude/rules/<name>.md file that carries the rule-copy marker is a copy of
// EasyLife365/.github-private project-rules/<name>.md, written there by Sync-RuleCopies.ps1 as the
// EasyLife Agents app on a rule-copies/ branch with one commit (.github-private#663). An edit anywhere
// else is lost at the next sync, and it is how the copies drifted before; the fix belongs in the source.
// Deleted files count too (removing a copy, or its marker, is a change to it), and the files are listed
// here without rename detection, so moving a copy away is seen as deleting it. It is a drift guard, not
// an authorization control (scripts/lib/rule-copies.mjs says why). On merge_group there is no author or
// branch: the pull request already passed this on pull_request, so it is skipped there.

const gitText = (args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

const RULE_COPY_MESSAGES = {
  edited: (path, name) =>
    `${path} is a generated copy of project-rules/${name} in EasyLife365/.github-private. Revert this change here, ` +
    'make it in the source there and release the plugin: Sync-RuleCopies.ps1 then opens a pull request that updates ' +
    'the copy in every repository that carries it. To retire a copy, remove it from config/rule-copies.json in ' +
    '.github-private; the next sync removes it here.',
  'sync-commits': (path) =>
    `${path}: a pull request from a rule-copies/ branch must carry only the one commit Sync-RuleCopies.ps1 made. ` +
    'Close this pull request, delete its branch, then run the sync again.',
  'sync-marker': (path) =>
    `${path}: this file has no rule-copy marker, or its marker names another file. Sync-RuleCopies.ps1 always writes ` +
    'the marker of the file it writes. Close this pull request, delete its branch, then run the sync again; never edit ' +
    'a generated copy by hand.',
};

if (enabled('rule-copies')) {
  if (!pr) {
    if (files.some((f) => RULE_COPY_PATH.test(f.path))) {
      note('rule-copies', 'Skipped on merge_group: the pull request was checked on pull_request, with its author and branch.');
    }
  } else {
    // Listed again, without rename detection: `files` keeps only the new path of a rename, so a copy
    // moved out of .claude/rules would not be seen at all.
    const mergeBase = (gitText(['merge-base', baseSha, headSha]) || '').trim() || baseSha;
    const listing = gitText(['diff', '--name-status', '--no-renames', `${mergeBase}..${headSha}`]);
    if (listing === null) {
      fail('rule-copies', `Could not list the changed files of ${mergeBase}..${headSha} without rename detection.`);
    }
    const listed = (listing || '')
      .split('\n')
      .filter(Boolean)
      .map((row) => row.split('\t').pop())
      .filter((path) => RULE_COPY_PATH.test(path));
    const commits = Number((gitText(['rev-list', '--count', `${mergeBase}..${headSha}`]) || '').trim());
    const contents = listed.map((path) => ({
      path,
      before: gitText(['show', `${mergeBase}:${path}`]),
      after: gitText(['show', `${headSha}:${path}`]),
    }));
    for (const { path, reason } of refusedCopyChanges(contents, { author, branch, commits })) {
      const name = path.replace(/^\.claude\/rules\//, '');
      fail('rule-copies', RULE_COPY_MESSAGES[reason](path, name), path);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Summary

const rows = [
  ...errors.map((f) => ({ ...f, level: 'Error' })),
  ...warnings.map((f) => ({ ...f, level: 'Warning' })),
  ...notices.map((f) => ({ ...f, level: 'Notice' })),
];

if (env.GITHUB_STEP_SUMMARY) {
  const lines = ['## PR compliance', ''];
  if (rows.length === 0) {
    lines.push('No findings. Every deterministic check passed.', '');
  } else {
    lines.push('| | Check | Where | Finding |', '|---|---|---|---|');
    for (const r of rows) {
      const icon = r.level === 'Error' ? ':x:' : r.level === 'Warning' ? ':warning:' : ':information_source:';
      const where = r.file ? `\`${r.file}\`` : '—';
      lines.push(`| ${icon} | ${r.check} | ${where} | ${r.message.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  lines.push(
    `Checked ${files.length} changed file(s).`,
    '',
    'These are facts, not opinions. Judgement-level review runs separately in `pr_code_review.yml`.',
    '',
  );
  appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}

console.log('');
console.log(`Errors: ${errors.length}  Warnings: ${warnings.length}  Notices: ${notices.length}`);

if (errors.length > 0) {
  console.log('');
  console.log('Failing checks:');
  for (const e of errors) console.log(`  - ${e.check}: ${e.file ?? '(pull request)'}`);
  process.exit(1);
}

process.exit(0);
