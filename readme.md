# GitHub Templates Repository

Welcome to our GitHub Templates repository! 🚀 This repository serves as a centralized location for various templates used across our GitHub repositories. Whether you're looking for issue templates, pull request templates, or any other standardized documents, you'll find them all here.

## Templates Available

Currently, we provide the following templates:
- **Issue Templates**: Standardized templates to help you report issues effectively.
- **Pull Request Template**: The body of a new pull request in every repository that has no template of its own. The same text is in `.github-private`: change both together, and keep it free of anything internal, because this repository is public. `scripts/lib/pull-request-template.test.mjs` checks the issue link, the review loop placeholder and a list of internal names, not that the two copies match.

## Reusable workflows

Every repository calls these rather than copying the steps, so a fix lands once.

| Workflow | Purpose |
|---|---|
| `ci_dotnet_v2.yml` | Restore, build, and test a .NET solution. Accepts a caller-supplied `checkout-ref` for Dependabot/Renovate PRs; carries no `id-token: write` and no Azure sign-in capability by design |
| `build_dotnet.yml` | Build one .NET project and upload the package, for a deployment or a release tag. Runs no tests, and its job is called `build`, so nothing reads as if it tested. Use it instead of `ci_dotnet_v2.yml` with `run-tests: false` |
| `ci_dotnet_azure_v2.yml` | Same as `ci_dotnet_v2.yml`, plus Azure OIDC sign-in for fixtures that resolve `@Microsoft.KeyVault(...)` references. Never accepts `checkout-ref` -- for a repository's trusted (non-Dependabot) PR lane only |
| `ci_react_build.yml`, `ci_react_unit_tests.yml`, `ci_react_publish_v2.yml`, `ci_react_storybook_tests.yml` | The React library pipeline |
| `security_gate.yml` | Secret scan, dependency advisories and dependency licence checks for .NET and npm; see "Security gate" below |
| `ci_wcag_check.yml` | Accessibility check that blocks merge in React Components |
| `spa_build_v2.yml`, `spa_deploy.yml` | Build and deploy a single-page app |
| `spa_deploy_v2.yml` | Deploy a single-page app to its primary and secondary Static Web App in one job, with the files of earlier builds when a storage container is given |
| `deployment_gate.yml` | The check and the approval of a deployment. A product deployment calls it twice: at the start without an approval, to require a green CI run of the tag and to name the run that still holds the backend package, and again once all builds have succeeded, to ask for the one approval (build, approve, deploy). A deployment without an approval, such as to Development, needs only the first call. In an emergency, `emergency-reason` lets one run go on without a green CI run, and with `deployment_gate_v2.yml` also when the infrastructure check fails; the approval stays, and the run shows the reason and what was set aside. Callers that ask for an approval compare `approved-attempt`, so a re-run never deploys on an earlier approval |
| `deployment_gate_v2.yml` | `deployment_gate.yml` for the gate behind the builds, and after the approval the infrastructure check (not on Development). The caller grants `id-token: write`. The check at the start of a deployment, and the tags released before this file, keep calling `deployment_gate.yml` |
| `infrastructure_check.yml` | Stops a deployment when the ring was not provisioned from a tag with the same infrastructure folder (EasyLife365/Operations#648). It only reads the provisioning records of the product's resource group. Going back to an older version whose infrastructure the ring had before needs no provisioning, only an emergency reason. In any other case an emergency reason on a release tag turns the stop into a warning. Development is never checked. `deployment_gate_v2.yml` calls it; a workflow without that gate calls it directly |
| `mail_templates_sync.yml` | Upload the mail templates of the deployed version to the ring, behind the gate and before any code (EasyLife365/Operations#791). It runs the product's own sync script as the deploy identity of the ring and keeps the templates that were stored before as an artifact of the run for 90 days. The caller template is at the top of the file |
| `ci_dotnet.yml`, `ci_dotnet_azure.yml`, `spa_build.yml`, `ci_react_publish.yml` | The names that versions released before the `_v2` files call. Do not use them in a new caller; see "Released versions keep calling" below |
| `release_nuget_packages.yml` | Check that every package accepts the push, publish the NuGet packages, then check that each one is internal; see "Write access before publishing", "When a NuGet push stops halfway" and "Package visibility" below |
| `hotfix_branch.yml` | Create `hotfix/vX.Y.N` from the tag that runs on a ring |
| `azure-storage-sync.yml` | Sync blob storage between rings |
| `notify_failure.yml` | Post a failed run to the Teams Pipelines channel; see "Pipeline alerts" below |
| `post_deploy_check.yml` | Check Insiders or Production after a deploy, without signing in to the product; see "Post-deploy checks" below |
| **`pr_compliance.yml`** | **Deterministic pull request checks — the facts** |
| **`pr_code_review.yml`** | **The EasyLife 365 review standard, run on the pull request — the judgement** |
| **`pr_agent_review.yml`** | **Verifies a Claude review exists for the pull request — the gate** |

### Package token

The private `EL.*` and `@easylife365` packages are internal, so every workflow of a repository in the
enterprise can read them with its own `GITHUB_TOKEN` and `packages: read` (EasyLife365/Operations#594,
EasyLife365/.github#219). `ci_dotnet_v2.yml`, `build_dotnet.yml`, `ci_dotnet_azure_v2.yml`, `spa_build_v2.yml`, `security_gate.yml` and
`dependabot_pin_indirect.yml` take no package token from the caller: the job that restores or installs
requests `packages: read` and puts its own token in the environment of the restore and install steps,
the .NET vulnerability listing, and the step of the licence jobs that reads `.licenceignore` through the
API. Checkouts, `actions/setup-node` and the publish action take it as their default token input;
checkouts never persist it.

- **No write scope next to unreviewed code.** Any code a job runs can read that job's token, and a job
  that restores runs code nobody reviewed (the packages, and with `checkout-ref` a Dependabot or
  Renovate bump). So those jobs hold no write scope, with two exceptions. `run-tests` in
  `ci_dotnet_azure_v2.yml` holds `id-token: write` for the Azure sign-in, and that file takes no
  `checkout-ref`. The publish job of `release_nuget_packages.yml` holds `packages: write` to publish. In `ci_dotnet_v2.yml` and `ci_dotnet_azure_v2.yml` a second job, `publish-test-results`,
  holds `checks: write` and `pull-requests: write`: it downloads the call's TRX files and publishes them,
  and never checks out or runs code. In `security_gate.yml` the secret scan keeps `contents: read`.
- **No fork code next to the token.** The jobs that check out and restore or install fail in their
  first step, before the checkout, for a pull request from a fork (any pull request event). A skipped
  job counts as passing for a required check, so a fork pull request would merge unscanned; the shared
  jobs fail instead. The contributor, or a maintainer, pushes the branch to the repository and opens
  the pull request from there. The `pin` job of `dependabot_pin_indirect.yml` has no such step: it
  checks out and installs only a Dependabot branch of the same repository, and passes for anything else.
- **No install step that holds the token runs scripts.** Scripts that run later in the same job can
  still read the token, which is read-only. The yarn and npm steps that hold it install with
  `--ignore-scripts` and refuse git dependencies, whose `prepare` script yarn v1 and npm run even then (a
  `yarn.lock` that resolves anything from git fails the step; npm gets `--allow-git=none`, which npm 11.10
  or later honours and an older npm only warns about). In `spa_build_v2.yml` a second pass without the token
  (`yarn install --offline` after removing `node_modules/.yarn-integrity`, or `npm rebuild`) runs the
  scripts. In `spa_build_v2.yml` and the npm job of `security_gate.yml`, every other step gets a non-secret
  placeholder in `GITHUB_PACKAGE_TOKEN` (and `NODE_AUTH_TOKEN` in `spa_build_v2.yml`), so yarn can still read
  the `.npmrc`.

**A caller job with a permissions block must grant every scope the workflow requests, `packages: read`
included; a caller with no block needs none.** A reusable workflow's permissions are a request capped by
the caller's job, and a scope a partial block leaves out makes GitHub refuse the whole run at startup.
The `_v2` files declare no package token secret, so a caller that passes one does not start.
`security_gate.yml` and `dependabot_pin_indirect.yml` still declare theirs, unused and optional, so a
caller that passes it keeps starting. `release_nuget_packages.yml` restores and publishes
with the job's own token too, and declares its old `PACKAGE-TOKEN` the same way (EasyLife365/.github#230). Its publish job restores, builds and packs
with a token that can publish, the second exception under *No write scope next to unreviewed code*.

The `ci_react_*` workflows and `ci_wcag_check.yml` use no package token for their checks, not even the job's
own: the React library installs public packages only (EasyLife365/.github#221). A dependency from the private
feed fails the install with an authentication error; a library that needs one takes the two-pass install of
`spa_build_v2.yml`. In the four check workflows (build, unit tests, Storybook, WCAG) the old secrets
(`GITHUB_PACKAGE_TOKEN`, `GITHUB_PACKAGE_TOKEN_READONLY`) stay declared, unused and optional. Two more rules:

- **Results.** In `ci_react_unit_tests.yml` and `ci_react_storybook_tests.yml` a `publish-test-results` job
  publishes the results of all shards as one check (`Test Results`, `Storybook Test Results`). As above, only
  that job holds `checks: write` and `pull-requests: write`, and it runs no code of the repository. The check
  is a report: it covers the shards that wrote `junit.xml` (on a re-run, a shard that writes none keeps its older
  file), and the run fails through the test jobs.
- **Publishing.** `ci_react_publish_v2.yml` publishes with the job's own token. Its publish job is the only one with
  `packages: write`, and it has no checkout, installs nothing and runs no package script: it publishes the file the
  build job packed, after checking its checksum and its `package.json`. The package must give the library's repository the
  **Write** role (*Package settings > Manage Actions access*); without it the publish answers `403`. The older
  `ci_react_publish.yml` needs a token from the caller, and the organization no longer has one: a hotfix of a library
  version that still calls it must also move its `build-and-release.yml` to `ci_react_publish_v2.yml` and grant
  `packages: write`.

### When a NuGet push stops halfway

The push goes package by package and stops at the first one the feed refuses. An error then names that package,
the reason and what to do next. The run's summary page also lists what was published and what was not.

- **`409`:** this version of the package was already pushed. No package setting has to be changed. When an earlier
  run of the release pushed it, publish a new release with the next version. When not, somebody else may have pushed it:
  tell an organization owner before you release again.
- **`403`:** the package does not give the repository the **Write** role. Give it only when this repository is the
  one that publishes the package.
- **After a partial push**, do not use that version in a product: publish a new release with the next version.
  Except after a `409`, when nothing was published, or for a pre-release, *Re-run failed jobs* is enough.

When the output does not show the package, the summary says so and names none.

### Write access before publishing

A package accepts the job's token only when it gives the releasing repository the **Write** role, and the push
stops at the first package that refuses. So `release_nuget_packages.yml` asks every package first and publishes
nothing when one refuses. It pushes a version the package already has: GitHub answers `409` when the role is
there and `403` when it is not, and publishes nothing either way. No API returns the role.

When *Check that every package accepts the push* fails:

1. Open each package that refuses the push and check that this repository is the one that publishes it. If it is,
   choose *Package settings > Manage Actions access* and give the repository the **Write** role. This needs the
   Admin role on the package; if you do not see *Package settings*, ask an organization owner. If it is not, the
   name belongs to another library: rename the package and publish a new release.
2. Re-run the failed job. That attempt did not start the push, and *Package visibility* below did not run.

A package with no version is not tested: the push creates it. A package the job cannot read looks the same, so
the check names both in a warning, and such a package can still stop the push halfway. The npm publishes do not have this check yet.

### Package visibility

Every package of the organization must be **internal**: the builds above read them with the job's own token, with no
access granted per package and repository. GitHub may create a new package as private. No publish command sets
the visibility and there is no API to change it, so `release_nuget_packages.yml` checks it after the push, in
the job *Package visibility*. When that job fails:

1. Open the package it names, then *Package settings > Change visibility > Internal*. This needs the Admin
   role on the package; if you do not see *Package settings*, ask an organization owner.
2. Re-run **only the failed job**. Publishing again would be refused, because the version exists.

When the publish job failed too, the push stopped halfway: follow "When a NuGet push stops halfway" above. A
new package the push never reached shows up as not found until it is published.

This is needed once per new package: the visibility belongs to the package, not to a version. A package whose
visibility cannot be read fails the job too. A **public** package is an exposure: tell an organization owner at
once, because GitHub does not let a public package become private again. The npm publishes do not have this check yet.

### Released versions keep calling

A product's released tags and hotfix branches call the shared workflows at `@main`, with the inputs,
secrets and permissions their caller files had on the day they were tagged. A tag cannot be changed, and
a rollback redeploys one. So a change to a shared workflow must keep every released caller starting
(EasyLife365/.github#224):

- **Never add a permission to a workflow file that callers already use.** GitHub refuses the run at startup when
  the caller's job does not grant it, also when the job would be skipped. Add the changed workflow under
  a new name (`ci_dotnet_v3.yml`), move the callers on `main`, and keep the permissions,
  inputs and secrets of the old file.
- **Never remove an input or a secret** that a released caller passes, and never add a required one.
- **A security fix goes into every version of the file.** Released versions run the old one at `@main`.
- `ci_dotnet.yml`, `ci_dotnet_azure.yml`, `spa_build.yml` and `ci_react_publish.yml` are such old names. Callers
  on `main` move to the `_v2` files (EasyLife365/.github#224, EasyLife365/.github#230).

### Security gate

`security_gate.yml` runs a TruffleHog secret scan, a Critical/High advisory check for the .NET solution
and the npm dependencies (yarn or npm), and a **licence check** of the same dependencies. Callers pass
`dotnet-solution` and/or `node: true`; the licence jobs run for whichever of those is set.

**yarn or npm.** `node: true` audits a yarn project by default, exactly as before. A repository whose
lockfile is `package-lock.json` (no `yarn.lock`) sets `node-package-manager: npm`. It is an explicit
input, not detected from the lockfile: a repository that has both files, or one that switches
tools, never changes what the gate checks by accident, and a typo fails the job instead of falling back
to yarn. A project whose lockfile is in a subfolder (a frontend next to a backend) sets
`node-working-directory` to that folder; it defaults to the repository root and applies to both package
managers.

```yaml
jobs:
  call-security:
    uses: EasyLife365/.github/.github/workflows/security_gate.yml@main
    with:
      node: true
      node-package-manager: npm
      node-working-directory: EL.Onboarding   # omit when package-lock.json is at the root
```

The npm mode runs `npm ci --ignore-scripts --allow-git=none` (the lockfile exactly; no install script and,
on npm 11.10 or later, no git dependency runs while the job's token is in reach) and then
`npm audit --audit-level=high --omit=dev`: as in the yarn mode, only **High or Critical advisories in
production dependencies fail**; development dependencies and anything below High do not. The two differ
when the advisory service cannot be reached: `npm audit` exits non-zero, so the job fails, whereas the yarn
mode lets that pass. A rerun clears a transient outage. The token handling is the same as in the yarn mode
(the job's own read-only token on the install only, no cache). Not covered: a repository with several
lockfiles in several folders needs one call per folder.

**The licence check reports first.** By default it only reports: findings are warnings, a summary on the
run page, and the job never fails. A caller opts in to failing with `licence-enforce: true`, and out of
the check altogether with `licence-check: false`. Existing callers need no change.

**The policy is `licence-policy/policy.json`** in this repository, and changing it is a reviewed pull
request. Every package gets one of four outcomes:

| Outcome | Meaning | Fails when enforcing |
|---|---|---|
| Allowed | Every licence that applies is on `allowed` (MIT, MIT-0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, CC0-1.0, MS-PL, Zlib, BlueOak-1.0.0, Python-2.0) | no |
| Needs review | A real SPDX licence on neither list (MPL-2.0, CC-BY-4.0, EPL-2.0, ...), or an npm licence guessed from a file | no, listed only |
| Unknown | No licence, a URL or file name instead of an SPDX id, `Custom: ...`, `UNLICENSED`, an expression that does not parse | no, listed and warned about |
| Forbidden | Matches `forbidden`: GPL, AGPL, LGPL, SSPL, EUPL, OSL, BUSL, CC-BY-NC, CC-BY-ND, Commons-Clause | **yes** |

**Only a forbidden licence fails the gate**, and only when a caller sets `licence-enforce: true`. An
unknown licence is accepted: it is listed in the job summary and raised as a warning so someone can
look, but it never blocks a pull request. A scan that did not run is different from an unknown
licence: a missing, unreadable or empty listing means the check checked nothing, so it warns when
reporting and fails when enforcing.

SPDX expressions are evaluated, not text-matched: `MIT OR GPL-3.0-only` is allowed (the consumer picks
MIT), `MIT AND CC-BY-4.0` needs review (both apply), and a `WITH` exception never rescues a forbidden
licence. Our own packages (`ownPackages`, matched case-sensitively: `@easylife365/*` and the published
`EL.Core.*`, `EL.Storage.*`, `EL.Cache.*`, `EL.Serialization.*`, `EL.Approvals.*`, `EL.Notification.*`,
`EL.EasyHub.*` families) are not checked.

**Excluding a reviewed package** is optional bookkeeping, not a way to get a green run: unknown licences
do not fail the gate, so nothing has to be excluded to pass. An exclusion records that someone looked
at a package, and takes it off the warning list. It goes in `.licenceignore` at the root of the caller
repository, read from its **default branch** (never from the pull request being checked, so a pull request cannot hide its own
findings; an entry takes effect once merged). One package per line, `*` is the wildcard, `name@version`
pins a single version, `#` starts a comment. Say why in the comment. Keep entries narrow:
`Microsoft.AspNetCore.*` is a decision about a family, `*` is a decision about everything. A package
that is excluded but whose current licence is forbidden still raises a warning, because a new version
can change the licence.

**Tools**, both pinned:
- [nuget-license](https://github.com/sensslen/nuget-license) 4.0.19 for .NET (the whole graph, transitive
  included), pinned by version in the workflow and installed from nuget.org only. It has no manifest
  for Dependabot to track, so bump it by hand. From 4.0.19 it runs on the .NET 10 SDK or later
  (the gate's `dotnet-version` default is 10.x).
- [license-checker-rseidelsohn](https://github.com/RSeidelsohn/license-checker-rseidelsohn) 5.0.1 for npm,
  pinned by `tools/licence-checker/package-lock.json` in this repository and installed with
  `npm ci --ignore-scripts`, so its own dependencies cannot drift or run a script. Dependabot tracks that
  directory for the lister itself; patch day checks the whole tree with `npm audit` every month.
  The `overrides` in its `package.json`, scoped under the lister, force tar, glob, minimatch and
  postcss-selector-parser to fixed releases. The tar, glob and minimatch fixes are a major above the range
  the lister's npm dependencies ask for, so Dependabot cannot
  propose them. `overridesNotes` next to them names the advisories, the parents and when each override goes.
  A Dependabot bump of the lister does not remove one: patch day checks each, and removes it only when every
  parent asks for the fixed version. To move an override, edit its version and run `npm install --ignore-scripts`
  in that directory. tar 8 breaks package extraction in pacote and node-gyp, which the lister never calls; the
  override is not safe for a tool that installs packages.

  It lists the installed `node_modules`, so it works the same for a yarn and an npm install. A
  repository with one `package.json` is listed for production dependencies only. A workspace (yarn or npm,
  detected by `workspaces` in the root `package.json`) is listed for everything installed, development
  tooling included, because the tool's `--production` reads only the root manifest and would miss packages
  only the workspace apps use. Committed build output (a `dist/` folder) is not read: only `node_modules` is.

`scripts/licence-report.mjs` classifies their output and writes the report; `scripts/lib/licence-policy.test.mjs`
and `scripts/lib/licence-report.test.mjs` test it, against output trimmed from real runs.

**Accepted risk.** The check inspects the pull request's own dependency graph, and the code of a pull
request from the same repository runs before the report step in the same job (project targets during
restore, a `yarn-path` setting). An author with write access can therefore influence the verdict, in
report-only mode and when enforcing alike. The check protects against honest mistakes, an AI assistant
pulling in an incompatible dependency, and licence changes upstream; it is not a control against a hostile
author. What a pull request cannot do: edit the exclusion list (it is read from the default branch), reach
a token that writes (the licence jobs hold only `contents: read` and `packages: read`), or change the
policy, reporter and lister lockfile, which come from this repository at the workflow's own commit. The
lister runs under Node 24 from a copy outside the scanned workspace.

### Pipeline alerts

`notify_failure.yml` posts a failed run to the **Pipelines** channel of the team *The SecOps Monsta*
(EasyLife365/Operations#538): the workflow, the repository, the trigger, the failed jobs and steps,
the first line of each failure annotation (one per failed test, written by `scripts/test-summary.mjs`)
and a link to the run. It is meant for scheduled integration tests, Production and Insiders deploys,
and scheduled security scans. A code search for `notify_failure.yml` lists the repositories that call it.

A repository adds one file, `.github/workflows/pipeline-alert.yml`, which listens on `workflow_run`
and names the workflows it watches; the watched workflows themselves do not change, and every job
in them is covered. The caller template is at the top of `notify_failure.yml`.

- **Names, not files.** `workflow_run` matches on the watched workflow's `name:`. Renaming a watched
  workflow silently ends its alerts: rename it in `pipeline-alert.yml` in the same pull request.
- **No pull request noise.** Runs triggered by `pull_request`, `pull_request_target` and
  `merge_group` never alert: the pull request already shows them. Every other failure of a watched
  workflow does, a manual run or a run from another branch included: deploys run from tags, so a
  branch filter would drop them.
- **The webhook** is the organization secret `TEAMS_PIPELINES_WEBHOOK_URL`, a Teams Workflows
  (Power Automate) trigger. Its `sig` parameter is the credential: never log or paste it. The flow
  needs a second owner, so that it does not stop with one person's account.
- **A refused post fails loudly.** An empty or malformed secret, or a post Teams refuses (after one
  retry on a network error, a 429 or a 5xx), fails the *Pipeline alert* run, and GitHub's failure
  mail is the fallback. Teams answers 202 *before* its flow runs, so a post the flow then drops (the
  flow is off, fails, or posts elsewhere) is not detected here: its run history shows it.
- **What leaves GitHub.** The card carries the run's job names, error lines and the login of whoever
  started a manual run. An error line can hold a tenant id or a name from a test fixture: the channel
  is internal.

Run the script by hand to see the card a run would produce, without posting:

```bash
GH_TOKEN=$(gh auth token) REPOSITORY=EasyLife365/EasyLife365-Identity RUN_ID=<run id> \
  node scripts/pipeline-alert.mjs --dry-run
```

### Key Vault references after provisioning

`scripts/keyvault-references.mjs` refreshes the Key Vault references (`@Microsoft.KeyVault(...)` app settings)
of every App Service and Function app in the resource groups it is given, and fails when one is still not
resolved (EasyLife365/.github#214). Run it after a ring is provisioned or recovered.

**Why.** Our Bicep writes an app's settings, Key Vault references included, when it creates the app, and
grants the app's identity its role on the vault afterwards. On a new or recreated app the first read of each
reference therefore fails, and App Service keeps that failure: in the live test it was still
`AccessToKeyVaultDenied` 6.5 hours after the role was granted, and the app received the raw reference text as
the setting's value. Deploying the Bicep again does not help, because unchanged settings are not written
again. This was the cause of the failure in the disaster recovery test (EasyLife365/Operations#310, cause in
EasyLife365/Operations#321).

**From a person's machine** (the `provision-environment-*` scripts run there, and so does a recovery). It needs
Node 20 or later and a signed-in Azure CLI; the CLI only gives the token. The subscription is always
explicit, so the default `az` context is never used:

```bash
node scripts/keyvault-references.mjs --subscription <id> --resource-group <rg> [--resource-group <rg> ...]
node scripts/keyvault-references.mjs --subscription <id> --resource-group <rg> --check-only   # read only
```

**From a workflow**, in the job that deployed the Bicep, after `azure/login`, **pinned to a full commit sha**:

```yaml
- uses: EasyLife365/.github/actions/keyvault-references@<full commit sha>
  with:
    subscription-id: ${{ vars.SUBSCRIPTIONID }}
    resource-groups: rg-el-d-eu-api-we rg-el-d-eu-eng-we
    # apps, check-only ('true'), timeout (600), restart-wait (150) are optional
```

Never `@main` here, unlike the reusable workflows above: the action runs inside a job that holds the deploy
identity's Azure sign-in, so whoever could change `main` of this public repository would otherwise run code with
that access in every caller. Dependabot (the `github-actions` ecosystem, which the product repositories have)
moves the pin forward in a pull request. Dependency updates skip the agent review, so the person who merges it
reads what changed in this repository between the two shas first.

What it does, and what to know:

- **Every app with references is refreshed**, whatever status it shows, through the documented
  `POST <app>/config/configreferences/appsettings/refresh`. A reference can show `Resolved` and still hold
  an old value, for example after a certificate was synced again in a recovery; only a refresh replaces it.
  An app without references is skipped.
- **A refresh restarts the app.** The platform restarts every refreshed app by itself, about 2 minutes after
  the call. The command then waits `--restart-wait` seconds (default 150, `0` to skip), so a health check
  run after it sees the new process. `--check-only` reads the status and restarts nothing.
- **It retries only what waiting can heal** (refresh mode only; `--check-only` reads once). A new role
  assignment can take a minute or more to apply (about 1 minute in the live test), so an app with a reference
  in `AccessToKeyVaultDenied` (or `FetchTimedOut`) is refreshed again every `--interval` seconds (default 30,
  command only) until `--timeout` (default 600). Each of those refreshes restarts the app, which is not
  working anyway while its access is denied. A reference that waiting cannot heal (`SecretNotFound`,
  `VaultNotFound`, a wrong syntax, no identity) is reported at once and its app is not refreshed again.
- **Calls to Azure** time out after 60 seconds and are tried up to 4 times on a 429, a 5xx or a network
  error. Paging links are followed only on `management.azure.com`, the one host that gets the token.
- **Exit codes:** `0` every reference is resolved; `1` one is still not resolved, and each is named with its
  status (`AccessToKeyVaultDenied`, `SecretNotFound`, ...) and Azure's reason; `2` a wrong argument, no
  `az` sign-in, a resource group or an `--app` that does not exist, or Azure refused a call. Nothing is
  refreshed on a `2` found before the first refresh.
- **Flex Consumption** apps list every reference a second time with an `APPSETTING_` prefix; the copy is
  counted once, and the setting is resolved only when both copies are.
- **Not covered:** deployment slots (only the production slot of an app is checked) and references in
  connection strings (our Bicep uses app settings only).
- **Permissions:** the caller needs to read the apps and write their configuration, which the identity
  that deploys the Bicep has (verified with an account that holds Contributor). The check-only mode was not
  tried with a Reader-only identity.

### Post-deploy checks

`post_deploy_check.yml` checks Insiders or Production right after a deploy, without signing in to
the product (EasyLife365/Operations#651). A product's Insiders and Production deploy workflows call
it as their last job, after every deploy job, so nobody has to start it. The caller template is at
the top of `post_deploy_check.yml`.

Two jobs run side by side:

- **Endpoints:** each URL in `health-urls` answers 200, and each page in `frontend-urls` answers
  with HTML and its main script answers too. A static app answers 200 with its `index.html` for any
  path, so the page alone proves little: the script proves the deployed bundle is complete. List
  the routes customers use (`https://api.<ring>/identity/health`), not `/svc/...`, which fall under
  the Front Door limit for inter-service calls, and the final URL of a page, since a redirect is
  reported, not followed. Each call is anonymous (no token, no cookie), waits up to 30 s and is
  tried three times, because a host that has just started can answer slowly. This job signs in
  nowhere and uses no environment, so it never waits for an approval.
- **Logs:** waits `delay-minutes` (5 by default) for the logs to arrive, signs in to Azure as the
  `AADAPPID` of `log-environment`, and looks in the ring's App Insights resource for a
  `ConfigurationInvalid:` line (Operations#650) that one of `role-names` logged since the run
  started. It names each setting it finds. A host that did not start logs nothing; the endpoint job
  covers that.

- **Report-only by default.** A problem is written to the job summary and as a warning, and the
  workflow does not fail. `enforce: true` fails the job instead; #651 has each product turn it on
  after its first two Production releases with the check. A problem with the inputs is a problem of
  the check and follows `enforce` too. Nothing is ever rolled back: a person decides on the release
  issue.
- **A reader environment for the logs.** `log-environment` is an environment of its own per ring,
  for example `Insiders Check`: no required reviewers, deployments limited to `v*` tags, and an
  `AADAPPID` whose identity holds only **Monitoring Reader** on the App Insights resource of its
  ring (`ai-i-we` for Insiders, `ai-p-we` for Production), with a federated credential for that
  environment only. The sign-in uses no subscription, so nothing else is needed. Without reviewers,
  only the tag policy keeps other runs from this identity, so a tag ruleset must limit who may push
  `v*` tags; Monitoring Reader reads all of the ring's telemetry, personal data included, so list the
  identity with the privileged identities. The logs job runs only for a run from a `v*` tag; for any
  other run the endpoint job says the logs were not read. Passing the deploy environment
  (`Insiders`, `Production`) works too, but then the deploy identity, which can write to the ring,
  signs in here, and the job waits for that environment's approval once more.
- **Permissions.** The calling job grants `actions: read`, `contents: read` and `id-token: write`;
  the endpoint job uses `contents: read` only.
- **What the run reads.** The endpoint job reads the status of each URL, and of a page its script
  address. The log job reads the host name, the setting name, the number of lines and the time,
  never the log message, and writes them to the job summary of the caller's run. No secret and no
  setting value is read.

Run the endpoint check by hand, or print the log query a run would send:

```bash
RING=Insiders HEALTH_URLS=https://api.insiders.easylife365.cloud/identity/health \
  FRONTEND_URLS=https://identity.insiders.easylife365.cloud/ \
  node scripts/post-deploy-check.mjs endpoints

APP_INSIGHTS_APP_ID=<application id> ROLE_NAMES=eid-i-eng-api-ne DEPLOY_STARTED_AT=2026-12-20T07:00:00Z \
  node scripts/post-deploy-check.mjs logs --dry-run
```

### React pipeline options

Four opt-in inputs make a large React library's pull request CI faster without dropping a test. Each
default keeps the behaviour from before they existed, so a caller that sets none of them sees no change.

| Input | Workflow | Default | When set |
|---|---|---|---|
| `shards` | `ci_react_unit_tests.yml` | `'["1/1"]'` | One job per Vitest shard (`unit-tests (n/N)`); the final `unit-tests` job keeps the name of the required check and fails unless every shard passed |
| `playwright-system-deps` | `ci_react_storybook_tests.yml` | `true` | `false` installs Chromium without `--with-deps`, so no apt mirror can stall a shard |
| `storybook-build-once` | `ci_react_storybook_tests.yml` | `false` | `true` builds Storybook in one `build-storybook` job and every shard downloads that build; a failed build fails every shard, never skips it |
| `dependency-cache` | the three above | `false` | `true` (Yarn only) restores `node_modules`, and Playwright's browsers in the Storybook job, before `yarn install --frozen-lockfile`, which then has nothing to do |

**A restored `node_modules` is trusted, not checked.** `yarn install` verifies downloads against the
hashes in `yarn.lock`; a restored folder skips that. Two rules follow:

- **No secret and no write scope next to it.** The jobs that restore the cache hold `contents: read` and no
  package token, so code from the cache never sits next to a token that can write or publish.
- **Only the default branch writes the entries.** The shared workflows never save a cache (#155). A
  pull request or merge-queue run can write only to its own ref's scope, which no other ref reads. A
  `pull_request_target` run shares the default branch's scope; GitHub gives it a read-only cache token
  by default (since 2026-06-26), so do not grant it more. The caller seeds the entries from its default
  branch with a workflow of its own that deletes an existing entry before saving (entries cannot be
  overwritten, so this is also how a bad entry is replaced), under exactly these keys:

```yaml
- uses: actions/cache/save@v6
  with:
    path: node_modules
    key: node-modules-${{ runner.os }}-<node-version input, e.g. 24.x>-${{ hashFiles('yarn.lock') }}
- uses: actions/cache/save@v6
  with:
    path: ~/.cache/ms-playwright
    key: playwright-${{ runner.os }}-${{ hashFiles('yarn.lock') }}
```

Every ref reads the entry its default branch saved, so there is one copy per lockfile instead of one per
ref. A pull request that changes `yarn.lock` misses it and installs from cold. On a hit,
`yarn install --frozen-lockfile` still runs: it fails a `package.json` that `yarn.lock` does not match,
and otherwise finds `node_modules` up to date.

### Versioning

Every caller today references these workflows at `@main` — there is no version tag yet to pin
against, and this repository has no history of ever cutting one. That is a real gap: `@main`
means every caller adopts a change to a reusable workflow the moment it merges, with no way to
stay on a known-good version while a fix is verified elsewhere first.

**The convention**: semantic version tags on the whole repository, one version line covering every
reusable workflow together rather than per-file versions, since a caller pins a commit of this
repository, not a single file in isolation.

- **`v1.2.3`** is an exact tag. It never moves once published — pin it for a frozen, reproducible
  reference.
- **`v1`** is a floating tag, moved to the newest `v1.x.x` release the moment it publishes. Pin it
  to always get the latest fix in that major line without a manual bump — the same convention
  `actions/checkout@v4` and every other third-party Action use.
- A **major** bump means a breaking change to an existing input, output, or default for an
  existing caller (removing an input, changing what a default does, renaming a secret). A
  **minor** bump adds something new and backward compatible (a new optional input, a new
  workflow file). A **patch** bump fixes a bug in existing behaviour without changing the
  interface — EasyLife365/.github#107's Test-step fix would have been a patch, had this
  convention existed when it merged.

**Cutting a release**: run the `Release` workflow (`workflow_dispatch`) with the version number
(`1.2.3`, the `v` is added for you). Use `dry_run: true` first to validate without publishing.
The actual tag/release/major-tag-move work is delegated to
[`EasyLife365/get-version-action`](https://github.com/EasyLife365/get-version-action)'s
`create-release` action rather than hand-rolled here -- this file used to duplicate that logic in
bash, which is exactly the kind of two-copies-that-drift this readme's own reusable-workflows
philosophy exists to avoid (see the table above: "Every repository calls these rather than copying
the steps, so a fix lands once" -- the same principle, one repository up). Release notes are
auto-generated from merged PR titles since the last tag — which is why a PR title must carry its
issue keyword (see the Pull request review section below): that keyword is what "What's Changed" is
built from.

**Pinning by tag is opt-in, not required yet.** No caller has been migrated off `@main` as part of
building this convention — that is a separate, later pass, once the convention itself has a real
release behind it to prove out. `pr_agent_review.yml` in particular has a standing reason to stay
unpinned regardless (see "The caller shape" below: pinning it would change whether `secrets:
inherit` is safe on the caller side).

### Pull request review

Review is three layers, and the split is deliberate.

**`pr_compliance.yml`** settles what a script can settle: the issue keyword, newly added
credential files, `react-table >= 9`, mixed `EL.*` package versions, a project missing from the
solution, test-folder placement, branch naming, and a notice on restricted paths. No model, no
token spend, no false positives — so this one is safe to make a **required check**.

**`pr_code_review.yml`** runs the `Code Reviewer` standard from `.github-private` and posts
inline comments. It is **advisory**: it never approves, never counts toward a required human
approval, and must not be a required check — an LLM finding is an opinion worth reading, and a
flaky merge gate teaches people to ignore the checks that are not flaky.

**`pr_agent_review.yml`** is the third layer and behaves unlike the other two. It does not read
the diff and forms no opinion. It answers one question: *did a Claude review happen on
this pull request?* The approver of record runs `/el-review` in their own session; that skill posts
the findings and records a marker naming the commit it reviewed, and this check looks for the
marker. One review per pull request is enough: a push after the review does not turn the check red.
When the reviewed commit is not the head, the status says so (`Reviewed by @user at fd0066f, 2
commits since`), so an approver can see how far the code has moved past the review and re-run
`/el-review` if that matters to them. A small first commit reviewed and a large change pushed
afterwards stays green; that trade-off is accepted (see `.github`#135).

Because it is a fact rather than a judgement, it is safe to require. It enforces the agent half
of the approval rule:

> One human approval plus a passing agent review on every pull request.

**`/el-review` is not `/code-review`.** Anthropic ships a built-in skill called `code-review`.
It prints findings in the terminal, posts nothing to the pull request unless given `--comment`,
and never writes the `easylife-review` marker — so it cannot clear this check. A reviewer who
runs it sees a full set of findings and reasonably believes they have reviewed the pull request,
while the pull request itself receives nothing and stays red. That is why ours carries the `el-`
prefix rather than sitting next to it as `review`.

**Who can satisfy it.** The marker is accepted only from a **review** (not a plain comment) by
someone with `OWNER`, `MEMBER` or `COLLABORATOR` standing, or with write access to the
repository. The second route is there because the check reads with `github.token`, which sees a
*private* org member as `CONTRIBUTOR`; the reviewer's repository permission does not depend on
whether their membership is public. A third route is a GitHub App bot account listed by its numeric
user id in the `trusted-review-bot-ids` input (default: `easylife-agents[bot]`, which runs the agent
review loop, EasyLife365/.github-private#609); an empty value trusts no bot. Such a marker counts only
in a comment review (never an approval) on a pull request the same bot opened, and the status then
reads *Agent loop ran* instead of *Reviewed* (a person's marker, when there is one, is named
first). That app also writes the code of agent pull requests, so its marker shows that the agent
loop ran, not that someone independent reviewed: on those pull requests the required human
approval is the gate. A pull request author *may* satisfy it
on their own pull request — running `/el-review` before asking anyone to look is a good habit and
banning it would only discourage it — but the status names who posted it, so an approver sees a
self-review and can re-run it. The human approval is a separate person regardless; GitHub
enforces that.

**This is not tamper-proof, and should not be described as such.** Anyone with push access can
post the `agent-review` status directly with their own token — commit statuses carry no
per-context write protection. The ceiling is "who can push". What the marker rules buy is that
the *lazy* path is no longer the wrong path: clearing the gate without a review takes deliberate
effort rather than a copied line.

**Read the status, not the job.** The `agent-review-check` job goes green whenever it posted a
status; the answer is in the `agent-review` **status** itself. A check run is never retracted, so
once a review lands the review-triggered run adds a second check run of the same name — you will
see two `agent-review-check / Agent review` entries on a pull request that went red then green.
That is the lifecycle showing its history, not a failure. The job only fails when it could not
post a status at all.

**A green `agent-review` is not an agent sign-off.** It means a review exists for this commit,
not that the review was favourable. The findings are in the review; the human approval is the
gate.

**Two kinds of pull request pass without a review, and the description says which.** A Dependabot
or Renovate update of dependency files only ("Exempt author"), and an **internal library bump**
("Internal library bump: …", also on a draft): every changed line moves an `@easylife365/*` or
`EL.*` version up to a plain `X.Y.Z` (in `package.json`, that package's own `yarn.lock` entry
on GitHub Packages, `.csproj` and `.props`; on a `hotfix/` base only a higher patch), and every
`nuget.config` of the base branch, one at the root included, takes `EL.*` from the EasyLife365 feed
only. `@easylife365/pricing-calculator` is not in it (its own job publishes it). Anything else is
reviewed. It is a recorded exception (EasyLife365/.github-private#593): `ci_react_publish_v2.yml` and
`release_nuget_packages.yml` publish a release version only from a release whose tag commit is on
`main` or a `hotfix/` branch, decided before any install or build runs. What remains: until the hotfix
and tag rulesets are active (EasyLife365/.github-private#325), anyone with Write on a library can create
a `hotfix/` branch with unreviewed code and release it; a person with package write access can push a
version by hand; versions published before the gate are trusted as they are. The approver reads the
Files tab (version lines only) and checks that each release's tag commit came through a merged pull
request. A caller switches it off with `internal-bump-exempt: false`.

Both compliance and the agent check are wired per repository, and every compliance check is
individually switchable, because the estate genuinely differs — Collaboration does not use the
feature-folder hierarchy, four repositories have no `.sln`, and EasyMeet 365 is on different
package versions on purpose.

#### The caller shape

Copy this. Every line that looks fussy is load-bearing, and the notes below say why.

```yaml
name: PR Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, edited]
  pull_request_review:
    types: [submitted]

concurrency:
  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: true

jobs:
  compliance-gate:
    if: github.event_name == 'pull_request'
    permissions:
      contents: read
    uses: EasyLife365/.github/.github/workflows/pr_compliance.yml@main
    with:
      solution-file: EL.Core.sln
    secrets: inherit

  agent-review-check:
    permissions:
      contents: read
      pull-requests: read
      statuses: write
    uses: EasyLife365/.github/.github/workflows/pr_agent_review.yml@main

  review:
    # A called workflow cannot hold more than the calling job grants, so the review job
    # needs these even though the reusable workflow declares them. `pull-requests: write`
    # is permission to comment, not to approve.
    permissions:
      contents: read
      pull-requests: write
      issues: read
      id-token: write
    uses: EasyLife365/.github/.github/workflows/pr_code_review.yml@main
    secrets: inherit
```

**`edited` is in the `pull_request` types on purpose.** `pr-compliance.mjs` reads the pull
request *body*, and its issue-keyword check is the one that fails most often. Without `edited`,
that failure cannot be cleared by the obvious action: editing the body fires no event, and
re-running the job does not help either — a re-run replays the *stored* event payload, so it
still sees the old body. What is left is a new commit or close-and-reopen, both worse than one
extra run.

**`pull_request_review: [submitted]` is not optional.** The agent review is posted *after* a
`pull_request`-triggered run has already finished, and posting a review does not re-fire
`pull_request`. A caller that triggers only on `pull_request` fails `agent-review` once and
never re-runs it, however many reviews follow — the pull request is then unmergeable until
someone re-runs the workflow by hand.

**The agent loop's replies start no runner.** `pr_agent_review.yml` skips its job on a
`pull_request_review` event whose review comes from a bot in `trusted-review-bot-ids` (the agent
loop's app) and whose body does not contain `easylife-review`. Those are the replies of the loop's
verify pass: each reply to a review thread is a submitted review, so one event each
(EasyLife365/.github-private#696). They cannot change the result. A person's review, an approval included, any other bot's review and any review
whose body contains `easylife-review` still run it. A skipped run still enters the caller's
concurrency group and can cancel the run of a review posted a moment before. The app normally replies
only during the loop, on a draft, and the loop's later events compute the status again: a body edit
(`edited`), a push (`synchronize`) and the close (`ready_for_review`).

**No job id may equal a required check name.** A caller job that can be skipped reports a check
run under its *bare job id*, and GitHub counts a skipped check as passing. `compliance-gate`
skips on every review-triggered run, so naming it `compliance` would let anyone with read access
submit a review and shadow a **failing** `compliance / Compliance` with a passing bare
`compliance`. Hence `compliance-gate` and `agent-review-check`, not `compliance` and
`agent-review`. The required contexts stay `compliance / Compliance` and the `agent-review`
commit status.

**The guard is written in the positive form.** `if: github.event_name == 'pull_request'` rather
than `!= 'pull_request_review'`, so a trigger added later has to opt in deliberately instead of
silently inheriting a payload `pr-compliance.mjs` cannot parse.

**Dismissing a review takes it back, but only at the next run.** `agent-review` ignores dismissed reviews. Because a later push no longer retires a review, a caller that wants a dismissal to turn the status red straight away adds `dismissed` to its `pull_request_review` types; without it the status is recomputed on the next push, body edit or review that runs the job (every review except a trusted bot's review without `easylife-review`).

**The concurrency group is keyed by event.** The two event types do not run the same job set — a
review run skips compliance — so sharing a group with `cancel-in-progress` lets a review
submission cancel an in-flight push run's compliance job and never replace it, leaving the
required check *cancelled*. The `run_id` fallback degrades safe: an absent pull request number
gives a group unique per run rather than a shared ref key that would cancel other pull requests.

**`agent-review-check` takes no `secrets: inherit`.** `pr_agent_review.yml` declares no secrets
and runs entirely on `github.token`. Callers reference it unpinned, so inheriting would hand a
step added there later every one of your repository's secrets with no caller-side change ever
being reviewed.

**`merge_group` is deliberately absent.** Neither reusable workflow can serve a merge group
today: `pr-compliance.mjs` exits when `event.pull_request` is absent, and `pr_agent_review.yml`
reads the pull request number from the same place. Adding the trigger ahead of that support does
not make a queue ready — it guarantees every queued pull request fails one check and waits
forever on the other. Teach both scripts to resolve the pull request from
`github.event.merge_group.head_ref` (a full ref, `refs/heads/gh-readonly-queue/main/pr-123-<sha>`)
first.

**Fork pull requests are not supported.** On a fork `pull_request` the token is read-only
regardless of the `permissions:` block, so the status POST fails and *no* status is posted —
leaving a required `agent-review` at "Expected" indefinitely. Every repository in the estate is
branch-PR-only today; do not make `agent-review` required anywhere that takes fork
contributions without fixing this first.

Prerequisites, the rules the review applies, and the rollout order are documented in
[`docs/agents/pr-review.md`](https://github.com/EasyLife365/.github-private/blob/main/docs/agents/pr-review.md).

## Scripts

| Path | Purpose |
|---|---|
| `scripts/check-wcag.mjs` | Accessibility rules for the WCAG check |
| `scripts/pr-compliance.mjs` | The deterministic pull request checks run by `pr_compliance.yml` |
| `scripts/pr-agent-review.mjs` | The agent-review check run by `pr_agent_review.yml` |
| `scripts/keyvault-references.mjs` | Refreshes and checks the Key Vault references of a ring's apps; wrapped by the action `actions/keyvault-references`. See "Key Vault references after provisioning" |
| `scripts/check-package-write-access.mjs` | The check before a NuGet publish; see "Write access before publishing" |
| `scripts/report-publish-failure.mjs` | Names the package that stopped a NuGet push; see "When a NuGet push stops halfway" |
| `scripts/check-package-visibility.mjs` | The visibility check after a publish; see "Package visibility" |
| `scripts/post-deploy-check.mjs` | The check after a deploy run by `post_deploy_check.yml` |
