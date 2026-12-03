import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTrustedBotIds, isTrustedBotReview } from './review-trust.mjs';

test('ids are parsed from a comma list; names are dropped with a warning', () => {
  const warnings = [];
  const ids = parseTrustedBotIds(' 329893983, 12 ,easylife-agents[bot],', (w) => warnings.push(w));
  assert.deepEqual([...ids], ['329893983', '12']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not a numeric user id/);
  parseTrustedBotIds('a\n::error::x', (w) => warnings.push(w));
  assert.doesNotMatch(warnings[1], /\n/, 'a control character never reaches the workflow log');
});

test('an empty input trusts no bot', () => {
  assert.equal(parseTrustedBotIds('').size, 0);
  assert.equal(parseTrustedBotIds(undefined).size, 0);
});

test('only a listed Bot, commenting on its own pull request, is trusted', () => {
  const ids = parseTrustedBotIds('329893983');
  const own = { user: { id: 329893983 } };
  const bot = (extra = {}) => ({ user: { type: 'Bot', id: 329893983 }, state: 'COMMENTED', ...extra });
  assert.equal(isTrustedBotReview(bot(), ids, own), true);
  assert.equal(isTrustedBotReview(bot({ user: { type: 'Bot', id: '329893983' } }), ids, own), true);
  assert.equal(isTrustedBotReview(bot({ user: { type: 'User', id: 329893983 } }), ids, own), false);
  assert.equal(isTrustedBotReview(bot({ user: { type: 'Bot', id: 1 } }), ids, own), false);
  assert.equal(isTrustedBotReview(bot({ user: { type: 'Bot' } }), ids, own), false);
  assert.equal(isTrustedBotReview(bot({ state: 'APPROVED' }), ids, own), false);
  assert.equal(isTrustedBotReview(bot({ state: 'CHANGES_REQUESTED' }), ids, own), false);
  assert.equal(isTrustedBotReview(bot({ state: 'PENDING' }), ids, own), false);
  assert.equal(isTrustedBotReview(bot(), ids, { user: null }), false, 'a pull request whose author was deleted');
  assert.equal(isTrustedBotReview(bot(), ids, { user: { id: 42 } }), false, 'a pull request a person opened');
  assert.equal(isTrustedBotReview(bot(), ids, undefined), false);
  assert.equal(isTrustedBotReview({}, ids, own), false);
});
