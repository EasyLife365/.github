/**
 * Reads the output of a failed `dotnet nuget push` and says which package stopped it, why, what was published
 * and what to do next.
 *
 * Why it exists: the push goes package by package and stops at the first one the feed refuses. The run then
 * shows only an exit code, and the package visibility table lists every package without naming that one.
 *
 * Pure functions, so everything is tested without a network. scripts/report-publish-failure.mjs reads the files.
 */

/** Feed text ends up in Markdown: one line, no markup, no link, not endless. */
const plain = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[`|<>[\]]/g, '').replaceAll('://', ' ').trim().slice(0, 300);

/**
 * { failed, published, existed, notPublished, started }. `started` says whether the output shows a push at all.
 * `existed` is only for a pre-release, whose push goes on past a
 * version the feed already has. `failed` is { name, status, detail }, or undefined when the output does
 * not show which package it was: then nothing is guessed.
 */
export function parsePush(log, names, version) {
  const blocks = [];
  for (const line of String(log ?? '').split(/\r?\n/)) {
    const start = line.match(/^\s*Pushing (\S+)\.nupkg to /);
    if (start) blocks.push({ file: start[1], lines: [] });
    else blocks.at(-1)?.lines.push(line);
  }
  const suffix = `.${version}`;
  const read = blocks.map(({ file, lines }) => {
    const text = lines.join('\n');
    const name = file.endsWith(suffix) ? file.slice(0, -suffix.length) : file;
    return { name, text, pushed: /^\s*Your package was pushed\./m.test(text) };
  }).filter((b) => names.includes(b.name));

  const published = [...new Set(read.filter((b) => b.pushed).map((b) => b.name))];
  // The push stops at the first refusal, so only the last package can be the one that failed.
  const last = read.at(-1);
  let failed;
  if (last && !last.pushed) {
    // The last answer counts: the client may have tried again after an earlier one.
    const status = Number([...last.text.matchAll(/does not indicate success: (\d{3})/g)].at(-1)?.[1]) || undefined;
    const detail = plain((last.text.match(/^\s*(?:warn\s*:\s*)?error\s*:\s*(.+)$/im) ?? [])[1]);
    failed = { name: last.name, status, detail };
  }
  const existed = [...new Set(read.slice(0, -1).filter((b) => !b.pushed).map((b) => b.name))];
  const notPublished = names.filter((n) => !published.includes(n) && !existed.includes(n) && n !== failed?.name);
  return { failed, published, existed, notPublished, started: read.length > 0 };
}

/** What is on the feed now, as far as the output shows it. */
function state({ failed, published, notPublished, started }, version) {
  if (!started) return `The output does not show whether a package of version ${version} was published.`;
  if (published.length === 0) return `This run published no package of version ${version}.`;
  if (!failed && notPublished.length === 0) return `The output shows that every package of version ${version} was pushed.`;
  return `Version ${version} is published only in part: do not use it in a product.`;
}

/**
 * How to go on once the cause is gone. A re-run pushes every package again: that works when nothing was
 * published, and for a pre-release, whose push skips what is there. Otherwise the version stays incomplete.
 */
function goOn({ published, started }, version) {
  if (version.includes('-')) return 'choose Re-run failed jobs: a pre-release skips the packages that are already published.';
  if (started && published.length === 0) return 'choose Re-run failed jobs.';
  return 'publish a new release with the next version.';
}

/** What the feed refused, and what a person does about it. */
export function explain(result, { version, repository, url }) {
  const { failed } = result;
  const now = state(result, version);
  const then = goOn(result, version);
  if (!failed) {
    return {
      reason: 'The output does not show which package stopped the push.',
      next: `Open the step Publish packages of the failed job and read its last lines. ${now}`,
    };
  }
  if (failed.status === 409) {
    // Without --skip-duplicate on purpose: a version pushed from elsewhere has to be noticed.
    return {
      reason: `The feed answered 409: version ${version} of this package was already pushed, even if the package page does not list it. A version can be pushed only once.`,
      next: `No setting of the package has to be changed. Do not use version ${version} in a product. If an earlier run of this release pushed the package, publish a new release with the next version. If not, somebody else may have pushed it: tell an organization owner before you release again.`,
    };
  }
  if (failed.status === 401) {
    return {
      reason: 'The feed answered 401: it did not accept the token of the job.',
      next: `This is not a setting of the package. Check that the workflow of ${repository} grants packages: write. If you have to change the workflow, publish a new release with the next version, because a re-run uses the old one. If not, ${then} ${now}`,
    };
  }
  if (failed.status === 403) {
    return {
      reason: `The feed answered 403: the package does not let ${repository} publish.`,
      next: `Open ${url(failed.name)} and check that ${repository} is the repository that publishes this package. If it is, choose Package settings > Manage Actions access and give it the Write role. This needs the Admin role on the package: if you do not see Package settings, ask an organization owner. Then ${then} If it is not, the name belongs to another library: rename the package. ${now}`,
    };
  }
  return {
    reason: failed.status ? `The feed answered ${failed.status}.` : 'The feed gave no status.',
    next: `Read the last lines of the step Publish packages. If the feed was only unavailable, ${then} ${now}`,
  };
}

export function errorLine(result, context) {
  const { reason, next } = explain(result, context);
  const what = result.failed ? `${result.failed.name} ${context.version} stopped the release. ` : '';
  return `${what}${reason} ${next}`;
}

export function summary(result, context) {
  const { failed, published, existed, notPublished } = result;
  const { reason, next } = explain(result, context);
  const list = (title, names) => (names.length === 0 ? [] : ['', `<details><summary>${title} (${names.length})</summary>`, '', ...names.map((n) => `- ${n}`), '', '</details>']);
  const total = published.length + existed.length + notPublished.length + (failed ? 1 : 0);
  return [
    failed ? `### Release stopped at ${failed.name}` : '### Release stopped while publishing',
    '',
    `- **Why:** ${reason}`,
    ...(failed?.detail ? [`- **Answer of the feed:** ${failed.detail}`] : []),
    `- **What to do:** ${next}`,
    `- **Published:** ${result.started ? `${published.length} of ${total} packages` : 'not known'}`,
    ...list('Published', published),
    ...list('Already on the feed before', existed),
    ...list(failed ? 'Not tried' : 'Not published, or not known', notPublished),
    '',
    '',
  ].join('\n');
}
