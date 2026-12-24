# Pull Request

## In short

> 3 to 6 bullets, one line each: what this pull request changes, in words someone who has not read the code understands. Lead each bullet with the outcome in **bold**, then say it plainly. No file names here.

- **<outcome>:** <what changed, in one sentence>

---

## Issue Reference

> **Required.** Keep one line, delete the others, and put the issue number after the `#`. For an issue in another repository, also put `owner/repository` before the `#`.

- Closes #<!-- issue number -->
- Fixes #<!-- issue number -->
- Associates #<!-- issue number -->

---

## Summary

> The same points as *In short*, in depth: one `###` subsection per area, saying what changed, why, and how. Name the files, settings and contracts a reviewer needs. Include known gaps, accepted risks (with the tracking issue), the effect on existing customers and data, and the deployment order and rollback notes when they matter.

### <area>

---

## Basic validation steps

> Numbered steps a reviewer or tester follows on an environment to see the change working: where to go, what to do, and what they should see. Start with any setup (feature flag, configuration, test data). Keep it to the main path; edge cases belong in the tests or a linked test plan.

1. <setup>
2. <action> → <what you should see>

---

## Review loop

_Filled in when the review loop closes._

---

## Test

> Add the test artifacts if there are any (screenshots, recordings, a test plan or a shared folder). Take screenshots and recordings only with test accounts in test tenants. They never show real customer data: hide real people and the signed-in account. Never commit them to this repository. Then the tests added or updated, and the results: a link to the CI run, or the local commands and their counts.

**Test artifacts:** <!-- link, or "none" -->

**Manual test plan:** <!-- link to the plan the Feature Owner owns, or "not needed" with the reason (required for user-facing or risky changes) -->

**E2E decision:** <!-- E2E tests added / not needed, with the reason. Required when the change crosses a service boundary, touches provisioning, permissions or data migration, or changes a multi-step user flow. The approver decides and records it here. Documentation-only and configuration-only changes are exempt. -->

### Tests Added / Updated

- [ ] Unit tests added for new logic (happy path + edge cases)
- [ ] Existing tests updated to cover the changed behaviour
- [ ] Retention tests: automated tests cover how long data is kept and when it is deleted (products that store customer data), or this change does not touch stored data
- [ ] No tests needed — reason: <!-- explain why -->

### Test Run Results

```
CI Run: https://github.com/EasyLife365/<repo>/actions/runs/<id>
```

---

## AI assistance

- [ ] AI-assisted: parts of this change were written or generated with an AI tool (for example GitHub Copilot or an agent)

If AI-assisted, the reviewer confirms:

- [ ] Security: no secrets, no unsafe input handling, permissions unchanged or justified
- [ ] Licences: no copied third-party code with an incompatible licence
- [ ] Tests: the generated code is covered by tests and the tests pass

---

## Breaking change

> Fill in only if this change is breaking: it disrupts expected behaviour, or consumers need non-trivial refactoring to move to it, not only a fix for compile errors. Apply the `breaking` label. A second human approver is required: name them below, and the first approver confirms here, before the merge, that the second has approved.

- Epic or migration issue: <!-- link, listing every affected repository, library and product with one named owner -->
- Migration plan and transition period: <!-- how old and new behaviour both work until every consumer has moved -->
- Second approver (named here; their approval on the PR is the approval): <!-- login -->

---

## Documentation Impact

> Does this change affect customer-facing documentation? The Feature Owner owns the changelog and the documentation; they are updated before the release goes to Insiders.

- [ ] **No** — internal-only change, no customer-facing documentation affected
- [ ] **Yes** — customer-facing docs PR opened or updated: <!-- link to docs PR -->
- [ ] **Yes** — customer-facing docs update is deferred: <!-- link to tracking issue -->

---

## Go-live questions

> A new feature or product is not released until its pre-go-live questions are answered by the Feature Owner. Ask the Feature Owner if you do not know them. Link the issue or epic that carries the questions, or write "not a new feature".

<!-- link -->

---

## Checklist

- [ ] PR title is a statement ending with the keyword and issue, for example `Add the export button. Closes #<number>` (`Fixes` for a bug, `Associates` when the issue stays open)
- [ ] Secrets are not hard-coded
- [ ] Input is validated: every new or changed endpoint, including import and file-based ones, checks the type, format and length of what it receives (for example a GUID is parsed as a GUID) and encodes it where it is output, or no endpoint changes in this PR
- [ ] Stored data does not grow by accident: every new or changed table says whether it keeps old versions (`isVersioningEnabled`, on by default), and data a job rewrites often (scans, status, history, logs) has it off or is written with `systemUpdate: true` (when it is switched off on an existing table, the old version rows are removed too), or no stored data changes in this PR
- [ ] Backwards compatible: existing customers, data and integrations keep working, or the break is labelled `breaking` and explained in the Summary
- [ ] Dry-run mode works for any skill with external effects (if applicable)
- [ ] Structured logging is implemented (if applicable)
- [ ] Deployment and rollback notes are documented (if applicable)
