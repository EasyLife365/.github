// Generated rule copies (EasyLife365/.github-private#663).
//
// A product repository carries copies of EasyLife365/.github-private project-rules/<name>.md as
// .claude/rules/<name>.md. The source carries a marker line, and so does every copy, because a copy is
// written byte for byte as the source by scripts/agents/Sync-RuleCopies.ps1 in .github-private, which
// opens the pull request as the EasyLife Agents app on a rule-copies/... branch with one commit. Any other
// change to a copy is refused: it would be lost at the next sync, and it is how the copies drifted before.
//
// This is a guard against drift, not an authorization control. The sync is recognized by the pull
// request's author and branch, and anyone with Write can push to a branch an app pull request was opened
// from; the one-commit and marker-name rules below narrow that, and every pull request still needs a
// human approval. The content of the source cannot be compared here: .github-private is private.

export const RULE_COPY_PATH = /^\.claude\/rules\/[^/]+\.md$/;
// The same line Sync-RuleCopies.ps1 requires ($MarkerPattern there): the name, then the rest of the
// comment, closed on the same line. A CRLF checkout keeps its \r before the line end.
export const RULE_COPY_MARKER =
  /^<!-- rule-copy: source EasyLife365\/\.github-private project-rules\/([a-z0-9-]+)\.md\b[^\n]*-->\r?$/m;
export const SYNC_AUTHOR = 'easylife-agents[bot]';
export const SYNC_BRANCH_PREFIX = 'rule-copies/';

/** True when the text is a generated copy: it carries the marker line. */
export const isGeneratedCopy = (text) => typeof text === 'string' && RULE_COPY_MARKER.test(text);

/** The source name the marker line names, or null. */
export const markerName = (text) => (typeof text === 'string' ? (RULE_COPY_MARKER.exec(text)?.[1] ?? null) : null);

/** True when the pull request is the sync's own: opened by the app from a rule-copies/ branch. */
export const isSyncPullRequest = (author, branch) =>
  author === SYNC_AUTHOR && typeof branch === 'string' && branch.startsWith(SYNC_BRANCH_PREFIX);

const fileName = (path) => path.replace(/^\.claude\/rules\//, '').replace(/\.md$/, '');

/**
 * The generated copies a pull request changes that it may not change.
 * files: [{ path, before, after }], the text at the merge base and at the head (null when absent). List
 * the files without rename detection, so a copy moved away shows as deleted.
 * commits: the number of commits the pull request adds (checked for the sync's own pull request only).
 * Returns [{ path, reason }], reason one of:
 *   'edited'          a change to a generated copy outside the sync
 *   'sync-commits'    the sync's pull request carries more than its one commit
 *   'sync-marker'     the sync's pull request writes a copy whose marker does not name its own file
 */
export function refusedCopyChanges(files, { author, branch, commits }) {
  const copies = files
    .filter((f) => RULE_COPY_PATH.test(f.path))
    .filter((f) => f.before !== f.after && (isGeneratedCopy(f.before) || isGeneratedCopy(f.after)));
  if (!isSyncPullRequest(author, branch)) return copies.map((f) => ({ path: f.path, reason: 'edited' }));
  if (commits !== 1) return copies.map((f) => ({ path: f.path, reason: 'sync-commits' }));
  return copies
    .filter((f) => f.after !== null && markerName(f.after) !== fileName(f.path))
    .map((f) => ({ path: f.path, reason: 'sync-marker' }));
}
