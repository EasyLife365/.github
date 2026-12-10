// Generated rule copies (EasyLife365/.github-private#663).
//
// A product repository carries copies of EasyLife365/.github-private project-rules/<name>.md as
// .claude/rules/<name>.md. The source carries a marker line, and so does every copy, because a copy is
// written byte for byte as the source by scripts/agents/Sync-RuleCopies.ps1 in .github-private, which
// opens the pull request as the EasyLife Agents app on a rule-copies/... branch. Any other change to a
// copy is refused: it would be lost at the next sync, and it is how the copies drifted before.

export const RULE_COPY_PATH = /^\.claude\/rules\/[^/]+\.md$/;
export const RULE_COPY_MARKER = /^<!-- rule-copy: source EasyLife365\/\.github-private project-rules\/[a-z0-9-]+\.md\b/m;
export const SYNC_AUTHOR = 'easylife-agents[bot]';
export const SYNC_BRANCH_PREFIX = 'rule-copies/';

/** True when the text is a generated copy: it carries the marker line. */
export const isGeneratedCopy = (text) => typeof text === 'string' && RULE_COPY_MARKER.test(text);

/** True when the pull request is the sync's own: opened by the app from a rule-copies/ branch. */
export const isSyncPullRequest = (author, branch) =>
  author === SYNC_AUTHOR && typeof branch === 'string' && branch.startsWith(SYNC_BRANCH_PREFIX);

/**
 * The generated copies a pull request changes that it may not change.
 * files: [{ path, before, after }], the text at the base and at the head (null when absent).
 * Returns the paths to refuse; empty for the sync's own pull request.
 */
export function refusedCopyChanges(files, { author, branch }) {
  if (isSyncPullRequest(author, branch)) return [];
  return files
    .filter((f) => RULE_COPY_PATH.test(f.path))
    .filter((f) => f.before !== f.after && (isGeneratedCopy(f.before) || isGeneratedCopy(f.after)))
    .map((f) => f.path);
}
