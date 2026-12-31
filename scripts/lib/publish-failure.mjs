/**
 * Reads the output of a failed `dotnet nuget push` and says which package stopped it, why, what was published
 * and what to do next.
 *
 * Why it exists: the push goes package by package and stops at the first one the feed refuses. The run then
 * shows only an exit code, and the package visibility table lists every package without naming that one.
 *
 * Pure functions, so everything is tested without a network. scripts/report-publish-failure.mjs reads the files.
 */

/** Feed text ends up in Markdown and in a table: one line, no markup, not endless. */
const plain = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[`|<>[\]]/g, '').trim().slice(0, 300);

/**
 * { failed, published, existed, notPublished }. `existed` is only for a pre-release, whose push goes on past a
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
    const status = Number((last.text.match(/does not indicate success: (\d{3})/) ?? [])[1]) || undefined;
    const detail = plain((last.text.match(/^\s*(?:warn\s*:\s*)?error\s*:\s*(.+)$/im) ?? [])[1]);
    failed = { name: last.name, status, detail };
  }
  const existed = [...new Set(read.slice(0, -1).filter((b) => !b.pushed).map((b) => b.name))];
  const notPublished = names.filter((n) => !published.includes(n) && !existed.includes(n) && n !== failed?.name);
  return { failed, published, existed, notPublished };
}

/** What the feed refused, and what a person does about it. */
export function explain({ failed, published }, { version, repository, url }) {
  const again = published.length > 0
    ? `Do not use version ${version}: it is published only in part.`
    : `Nothing of version ${version} was published by this run.`;
  if (!failed) {
    return {
      reason: 'The output does not show which package stopped the push.',
      next: `Open the step Publish packages of the failed job and read its last lines. ${again}`,
    };
  }
  if (failed.status === 409) {
    return {
      reason: `The feed answered 409: it already has version ${version} of this package, and a version can be published only once.`,
      next: `No setting of the package has to be changed. Publish a new release with the next version. ${again}`,
    };
  }
  if (failed.status === 401 || failed.status === 403) {
    return {
      reason: `The feed answered ${failed.status}: the package does not let ${repository} publish.`,
      next: `Open ${url(failed.name)}, choose Package settings > Manage Actions access and give ${repository} the Write role. This needs the Admin role on the package: if you do not see Package settings, ask an organization owner. Then publish a new release with the next version. ${again}`,
    };
  }
  return {
    reason: failed.status ? `The feed answered ${failed.status}.` : 'The feed gave no status.',
    next: `Read the last lines of the step Publish packages. If the feed was only unavailable, publish a new release with the next version. ${again}`,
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
    `- **Published:** ${published.length} of ${total} packages`,
    ...list('Published', published),
    ...list('Already on the feed before', existed),
    ...list(failed ? 'Not tried' : 'Not published, or not known', notPublished),
    '',
    '',
  ].join('\n');
}
