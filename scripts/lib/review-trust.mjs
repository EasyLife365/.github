// Which GitHub App bot accounts may satisfy the agent-review check (EasyLife365/.github-private#609).
//
// The agent review loop runs as the EasyLife Agents app, so its review marker has to count. A bot is
// trusted by its numeric user id only: an id never changes and nobody else can take it, unlike a
// display name. The same app writes the code, so its marker shows that the agent loop ran, not that
// someone independent reviewed: the required human approval is the gate (owner decision 2026-12-03).

/**
 * Parses the trusted-review-bot-ids input: comma-separated numeric user ids. An empty string trusts no
 * bot (the way a caller opts out). Entries that are not numbers are dropped and reported through warn.
 */
export function parseTrustedBotIds(raw, warn = () => {}) {
  const ids = new Set();
  for (const token of String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (/^[0-9]+$/.test(token)) ids.add(token);
    else warn(`trusted-review-bot-ids: "${token.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 60)}" is not a numeric user id and is ignored (list bot accounts by id, not by name)`);
  }
  return ids;
}

/**
 * A review counts through this route only when all of these hold:
 * - its author is a Bot account whose id is listed;
 * - the same bot opened the pull request (the agent loop reviews the app's own pull requests; a
 *   pull request a person opened is reviewed by a person, whose marker counts through write access);
 * - it is a plain comment review: the loop never approves, so an app approval never carries a
 *   marker that counts.
 */
export function isTrustedBotReview(review, ids, pull) {
  const id = review?.user?.id;
  return review?.user?.type === 'Bot' && id != null && ids.has(String(id))
    && review.state === 'COMMENTED'
    && pull?.user?.id != null && String(pull.user.id) === String(id);
}
