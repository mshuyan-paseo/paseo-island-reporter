import assert from 'node:assert/strict';
import test from 'node:test';
import { readWorkbenchReview } from '../server/session-workbench-review.ts';
import { classifyState } from '../server/classify.ts';
import {
  NOW,
  mainAgent,
  makeQaDoc,
  orangeTopic,
  withQa,
} from './helpers/r146-qa-fixture.mjs';

/**
 * R146 r7 — sync with real R145 feat/r145-qa-v3-panel r2 (ffd733b3, D9):
 * per-topic `awaiting.cardIds` upper bound increased from 4 to 8 (same as choices per-turn cap).
 * One to eight unique legal card ids are valid; nine is rejected fail-closed.
 */
const fullAgent = (over = {}) => mainAgent({ id: 'main', status: 'running', ...over });

function awaitingCardsDoc(count) {
  const cardIds = Array.from({ length: count }, (_, index) => `c-${index + 1}`);
  return makeQaDoc({
    updatedAt: NOW,
    alertRevision: 2,
    topics: [orangeTopic('qa-1', NOW + 5000, {
      updatedAt: NOW,
      title: `${count} awaiting cards`,
      awaiting: { cardIds, expiresAt: NOW + 5000 },
    })],
  });
}

test('R146 review r7 R145-r2 D9: awaiting.cardIds accepts 1 through 8 unique cards and rejects 9', () => {
  for (let count = 1; count <= 8; count += 1) {
    const doc = awaitingCardsDoc(count);
    assert.equal(doc.topics['qa-1'].awaiting.cardIds.length, count);
    const agent = withQa(fullAgent(), doc);
    const review = readWorkbenchReview(agent, NOW);
    assert.equal(review.source, 'qa-v1', `${count} unique awaiting cards is within the R145-r2 limit of 8`);
    assert.equal(review.alertRevision, 2);
    assert.equal(review.actionable, true);
    assert.equal(review.pendingCount, 1);
    assert.equal(review.unreadCount, 0);
    assert.equal(review.actionableCount, 1);
    assert.equal(review.earliestExpiresAt, NOW + 5000);
    assert.equal(classifyState(agent, undefined, NOW), 'waiting');
  }

  const nine = awaitingCardsDoc(9);
  assert.equal(nine.topics['qa-1'].awaiting.cardIds.length, 9);
  const nineAgent = withQa(fullAgent(), nine);
  const rejected = readWorkbenchReview(nineAgent, NOW);
  assert.equal(rejected.source, 'invalid', '9 unique awaiting cards exceeds maxAwaitingCardsPerTopic=8');
  assert.equal(rejected.alertRevision, null);
  assert.equal(rejected.actionable, false);
  assert.equal(rejected.pendingCount, 0);
  assert.equal(rejected.unreadCount, 0);
  assert.equal(rejected.actionableCount, 0);
  assert.equal(rejected.earliestExpiresAt, null);
  assert.equal(classifyState(nineAgent, undefined, NOW), 'running', '9-card awaiting document never elevates');
});
