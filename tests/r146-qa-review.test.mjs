import assert from 'node:assert/strict';
import test from 'node:test';
import * as classify from '../server/classify.ts';
import {
  CHOICES_KEY,
  NOW,
  QA_ANSWERS_KEY,
  QA_KEY,
  blueTopic,
  clone,
  legacyAnswer,
  legacyAnswersDoc,
  legacyChoicesDoc,
  mainAgent,
  makeQaDoc,
  orangeTopic,
  qaTopic,
  withMeta,
  withQa,
} from './helpers/r146-qa-fixture.mjs';

/**
 * R146 (paseo-island-reporter v0.2.0 integration, version kept at 0.1.27 by dispatch):
 * unified read-only review registry `agent.metadata["session-workbench-qa"]` v1 with strict
 * fail-closed projection and absent-only legacy fallback (R143 choices + R122 qa-answers).
 *
 * The new production module does not exist on the red baseline, so it is loaded dynamically inside
 * each test: every vector then reports its own behavioral red instead of crashing the whole file.
 */
async function loadReview() {
  return import('../server/session-workbench-review.ts');
}

const ZERO_COUNTS = { pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null };

function assertCounts(review, expected, message) {
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(review[key], value, `${message ?? 'review'}: ${key}`);
  }
}

function assertInvalid(review, label) {
  assert.equal(review.actionable, false, `${label}: must not be actionable`);
  assert.equal(review.alertRevision, null, `${label}: no trusted alert generation`);
  assertCounts(review, ZERO_COUNTS, label);
}

function assertNonActionable(review, label) {
  assert.equal(review.actionable, false, `${label}: must not be actionable`);
  assertCounts(review, ZERO_COUNTS, label);
}

test('R146 review: metadata key export and strict v1 orange/blue/mixed counts are recomputed from items and now', async () => {
  const { readWorkbenchReview, SESSION_WORKBENCH_QA_METADATA_KEY } = await loadReview();
  assert.equal(typeof readWorkbenchReview, 'function');
  assert.equal(SESSION_WORKBENCH_QA_METADATA_KEY, QA_KEY);
  assert.equal(classify.SESSION_WORKBENCH_QA_METADATA_KEY, QA_KEY, 'classify re-exports the unified metadata key');

  const doc = makeQaDoc({
    alertRevision: 4,
    updatedAt: NOW,
    topics: [
      orangeTopic('qa-1', NOW + 5000),
      orangeTopic('qa-2', NOW + 3000, { unreadAssistant: true }),
      blueTopic('qa-3'),
    ],
  });
  assert.equal(doc.review.pendingCount, 2);
  assert.equal(doc.review.unreadCount, 1);
  const agent = withQa(mainAgent({ status: 'running' }), doc);

  const atNow = readWorkbenchReview(agent, NOW);
  assert.equal(atNow.source, 'qa-v1');
  assert.equal(atNow.archived, false);
  assert.equal(atNow.alertRevision, 4);
  assert.equal(atNow.actionable, true);
  assertCounts(atNow, { pendingCount: 2, unreadCount: 1, actionableCount: 3, earliestExpiresAt: NOW + 3000 });

  // Persisted counts are only the updatedAt snapshot; consumers must never trust them after time moves.
  const at3000 = readWorkbenchReview(agent, NOW + 3000);
  assert.equal(at3000.actionable, true);
  assert.equal(at3000.alertRevision, 4);
  assertCounts(at3000, { pendingCount: 1, unreadCount: 2, actionableCount: 3, earliestExpiresAt: NOW + 5000 });

  const at4999 = readWorkbenchReview(agent, NOW + 4999);
  assertCounts(at4999, { pendingCount: 1, unreadCount: 2, actionableCount: 3, earliestExpiresAt: NOW + 5000 });

  // expiresAt === now is already expired: an orange+unread topic falls back to blue.
  const at5000 = readWorkbenchReview(agent, NOW + 5000);
  assert.equal(at5000.actionable, true);
  assertCounts(at5000, { pendingCount: 0, unreadCount: 2, actionableCount: 2, earliestExpiresAt: null });

  for (const later of [NOW + 5001, NOW + 10_000_000]) {
    const result = readWorkbenchReview(agent, later);
    assert.equal(result.actionable, true, 'blue unread never expires');
    assertCounts(result, { pendingCount: 0, unreadCount: 2, actionableCount: 2, earliestExpiresAt: null });
  }
  assert.equal(classify.classifyState(agent, undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(agent, undefined, NOW + 5000), 'waiting');
  assert.equal(doc.review.pendingCount, 2, 'readers never mutate the authoritative metadata');
});

test('R146 review: pure blue unread assistant reply elevates every official bucket and goal green to waiting', async () => {
  const { readWorkbenchReview } = await loadReview();
  const blueDoc = makeQaDoc({ alertRevision: 9, updatedAt: NOW, topics: [blueTopic('qa-7')] });
  const orangeDoc = makeQaDoc({ alertRevision: 10, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 9000)] });

  const running = mainAgent({ status: 'running' });
  const blueOnly = readWorkbenchReview(withQa(running, blueDoc), NOW);
  assert.equal(blueOnly.actionable, true);
  assert.equal(blueOnly.alertRevision, 9);
  assertCounts(blueOnly, { pendingCount: 0, unreadCount: 1, actionableCount: 1, earliestExpiresAt: null });
  assert.equal(classify.classifyState(running, undefined, NOW), 'running');
  assert.equal(classify.classifyState(withQa(running, blueDoc), undefined, NOW), 'waiting');

  const waitingOnChildren = mainAgent({ status: 'idle', waitingOn: 3, backgroundWork: { count: 3, runningCount: 2 } });
  assert.equal(classify.classifyState(waitingOnChildren, undefined, NOW), 'running');
  assert.equal(classify.classifyState(withQa(waitingOnChildren, blueDoc), undefined, NOW), 'waiting');

  const errored = mainAgent({ status: 'error', requiresAttention: true, attentionReason: 'error' });
  assert.equal(classify.classifyState(errored, undefined, NOW), 'error');
  assert.equal(classify.classifyState(withQa(errored, blueDoc), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(withQa(errored, orangeDoc), undefined, NOW), 'waiting');

  const finished = mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished' });
  assert.equal(classify.classifyState(finished, undefined, NOW), 'completed');
  assert.equal(classify.classifyState(withQa(finished, blueDoc), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(withQa(finished, orangeDoc), undefined, NOW), 'waiting');

  const idle = mainAgent({ status: 'idle', requiresAttention: false, attentionReason: null });
  assert.equal(classify.classifyState(idle, undefined, NOW), null);
  assert.equal(classify.classifyState(withQa(idle, blueDoc), undefined, NOW), 'waiting');

  const legacyGoal = { active: true, archivedAt: null, loop: { state: 'running' } };
  const newGoal = { active: true, archivedAt: null, lastTurn: { outcome: 'completed' } };
  const goalFinished = mainAgent({
    status: 'idle',
    requiresAttention: true,
    attentionReason: 'finished',
    metadata: { 'session-workbench-goal': legacyGoal },
  });
  assert.equal(classify.classifyState(goalFinished, undefined, NOW), 'running');
  assert.equal(classify.classifyState(withQa(goalFinished, blueDoc), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(withQa(goalFinished, orangeDoc), undefined, NOW), 'waiting');
  const goalRunning = mainAgent({ status: 'idle', metadata: { 'session-workbench-goal': newGoal } });
  assert.equal(classify.classifyState(goalRunning, undefined, NOW), 'running');
  assert.equal(classify.classifyState(withQa(goalRunning, blueDoc), undefined, NOW), 'waiting');

  const needsInput = mainAgent({ status: 'running', pendingPermissions: [{ id: 'p' }] });
  assert.equal(classify.classifyState(needsInput, undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(withQa(needsInput, blueDoc), undefined, NOW), 'waiting');
});

test('R146 review: present new key is authoritative even when valid empty, ignoring legacy choices and legacy answers', async () => {
  const { readWorkbenchReview } = await loadReview();
  const empty = makeQaDoc({ topics: [], alertRevision: 0 });
  const agent = withMeta(mainAgent({ status: 'running' }), {
    [QA_KEY]: empty,
    [CHOICES_KEY]: legacyChoicesDoc(),
    [QA_ANSWERS_KEY]: legacyAnswersDoc(),
  });
  const review = readWorkbenchReview(agent, NOW);
  assert.equal(review.source, 'qa-v1');
  assert.equal(review.archived, false);
  assert.equal(review.alertRevision, 0);
  assertNonActionable(review, 'authoritative empty');
  assert.equal(classify.classifyState(agent, undefined, NOW), 'running', 'legacy orange must not leak through an authoritative empty new doc');

  // A valid new doc that merely has no actionable items is equally authoritative over both legacy keys.
  const settled = qaTopic({ topicId: 'qa-4', unreadAssistant: false, awaiting: null, settledAt: NOW - 10, lastAssistantTurnId: 'turn-1' });
  const nonActionable = makeQaDoc({ alertRevision: 5, topics: [settled] });
  const agent2 = withMeta(mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }), {
    [QA_KEY]: nonActionable,
    [CHOICES_KEY]: legacyChoicesDoc(),
    [QA_ANSWERS_KEY]: legacyAnswersDoc(),
  });
  const review2 = readWorkbenchReview(agent2, NOW);
  assert.equal(review2.source, 'qa-v1');
  assert.equal(review2.alertRevision, 5);
  assert.equal(review2.actionable, false);
  assertCounts(review2, ZERO_COUNTS);
  assert.equal(classify.classifyState(agent2, undefined, NOW), 'completed', 'legacy unread/choices are ignored; official completed applies');
});

test('R146 review: legacy R143 choices and R122 unread answers are consulted only when the new key is completely absent', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  assert.equal(readWorkbenchReview(running, NOW).actionable, false);
  assert.equal(classify.classifyState(running, undefined, NOW), 'running');

  const choicesOnly = withMeta(running, { [CHOICES_KEY]: legacyChoicesDoc() });
  const fromChoices = readWorkbenchReview(choicesOnly, NOW);
  assert.equal(fromChoices.source, 'legacy');
  assert.equal(fromChoices.alertRevision, null);
  assert.equal(fromChoices.actionable, true);
  assertCounts(fromChoices, { pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: NOW + 5000 });
  assert.equal(classify.classifyState(choicesOnly, undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(choicesOnly, undefined, NOW + 5000), 'running', 'legacy card expiry still releases waiting');

  const unread = legacyAnswer({ answerId: 'qa-1', updatedAt: NOW - 5 });
  const alreadyRead = legacyAnswer({ answerId: 'qa-2', read: true, readAt: NOW - 2, updatedAt: NOW - 2 });
  const answersOnly = withMeta(running, { [QA_ANSWERS_KEY]: legacyAnswersDoc([unread, alreadyRead]) });
  const fromAnswers = readWorkbenchReview(answersOnly, NOW);
  assert.equal(fromAnswers.source, 'legacy');
  assert.equal(fromAnswers.alertRevision, null);
  assert.equal(fromAnswers.actionable, true);
  assertCounts(fromAnswers, { pendingCount: 0, unreadCount: 1, actionableCount: 1, earliestExpiresAt: null });
  assert.equal(classify.classifyState(answersOnly, undefined, NOW), 'waiting', 'legacy unread R122 answers elevate as pure blue');
  assert.equal(classify.classifyState(answersOnly, undefined, NOW + 10_000_000), 'waiting', 'legacy unread has no expiry');

  const both = withMeta(running, { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: legacyAnswersDoc([unread, alreadyRead]) });
  const combined = readWorkbenchReview(both, NOW);
  assert.equal(combined.source, 'legacy');
  assert.equal(combined.actionable, true);
  assertCounts(combined, { pendingCount: 1, unreadCount: 1, actionableCount: 2, earliestExpiresAt: NOW + 5000 });

  const allRead = withMeta(running, { [QA_ANSWERS_KEY]: legacyAnswersDoc([alreadyRead]) });
  assert.equal(readWorkbenchReview(allRead, NOW).actionable, false);
  assert.equal(classify.classifyState(allRead, undefined, NOW), 'running');
  // Legacy documents do not mint an alert generation; only the old state-transition alert applies.
  assert.equal(readWorkbenchReview(choicesOnly, NOW).alertRevision, null);
});

test('R146 review: legacy R122 qa-answers fallback strictly validates the whole v1 document and ownership', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const readAnswers = (doc) => {
    const agent = withMeta(running, { [QA_ANSWERS_KEY]: doc });
    const review = readWorkbenchReview(agent, NOW);
    assert.equal(classify.classifyState(agent, undefined, NOW), review.actionable ? 'waiting' : 'running');
    return review;
  };

  const valid = readAnswers(legacyAnswersDoc());
  assert.equal(valid.source, 'legacy');
  assertCounts(valid, { pendingCount: 0, unreadCount: 1, actionableCount: 1, earliestExpiresAt: null });

  const bad = [];
  const mutate = (label, fn) => {
    const doc = legacyAnswersDoc([legacyAnswer({ answerId: 'qa-1' }), legacyAnswer({ answerId: 'qa-2', updatedAt: NOW - 600 })]);
    fn(doc);
    bad.push([label, doc]);
  };
  mutate('not an object', (d) => { d.extra = true; });
  mutate('version 2', (d) => { d.version = 2; });
  mutate('version string', (d) => { d.version = '1'; });
  mutate('missing version', (d) => { delete d.version; });
  mutate('foreign owner', (d) => { d.agentId = 'other'; });
  mutate('owner slash', (d) => { d.agentId = 'bad/id'; });
  mutate('owner blank', (d) => { d.agentId = ' main'; });
  mutate('owner empty', (d) => { d.agentId = ''; });
  mutate('owner 257 chars', (d) => { d.agentId = 'a'.repeat(257); });
  mutate('seq negative', (d) => { d.seq = -1; });
  mutate('seq fractional', (d) => { d.seq = 1.5; });
  mutate('seq NaN', (d) => { d.seq = Number.NaN; });
  mutate('seq unsafe', (d) => { d.seq = Number.MAX_SAFE_INTEGER + 1; });
  mutate('seq string', (d) => { d.seq = '2'; });
  mutate('seq missing', (d) => { delete d.seq; });
  mutate('order not array', (d) => { d.order = { 0: 'qa-1' }; });
  mutate('order missing id', (d) => { d.order = ['qa-1']; });
  mutate('order nonexistent id', (d) => { d.order = ['qa-1', 'qa-2', 'qa-3']; });
  mutate('order duplicate', (d) => { d.order = ['qa-1', 'qa-2', 'qa-2']; });
  mutate('order invalid id', (d) => { d.order = ['qa-1', 'qa-02']; });
  mutate('items missing', (d) => { delete d.items; });
  mutate('items null', (d) => { d.items = null; });
  mutate('items array', (d) => { d.items = []; });
  mutate('item key mismatch', (d) => { d.items['qa-1'].answerId = 'qa-2'; });
  mutate('item key invalid', (d) => { d.items['constructor'] = { ...d.items['qa-1'], answerId: 'constructor' }; });
  mutate('item unknown key', (d) => { d.items['qa-1'].extra = true; });
  mutate('question blank', (d) => { d.items['qa-1'].question = '   '; });
  mutate('question 201 chars', (d) => { d.items['qa-1'].question = 'x'.repeat(201); });
  mutate('answer blank', (d) => { d.items['qa-1'].answer = ''; });
  mutate('answer 6001 chars', (d) => { d.items['qa-1'].answer = 'x'.repeat(6001); });
  mutate('summary 301 chars', (d) => { d.items['qa-1'].summary = 'x'.repeat(301); });
  mutate('summary null', (d) => { d.items['qa-1'].summary = null; });
  mutate('detail 4001 chars', (d) => { d.items['qa-1'].detail = 'x'.repeat(4001); });
  mutate('read nonboolean', (d) => { d.items['qa-1'].read = 'false'; });
  mutate('read false with readAt', (d) => { d.items['qa-1'].readAt = NOW; });
  mutate('read true with null readAt', (d) => { d.items['qa-1'].read = true; d.items['qa-1'].readAt = null; });
  mutate('readAt negative', (d) => { d.items['qa-1'].readAt = -1; });
  mutate('createdAt negative', (d) => { d.items['qa-1'].createdAt = -1; });
  mutate('createdAt fractional', (d) => { d.items['qa-1'].createdAt = 1.5; });
  mutate('createdAt NaN', (d) => { d.items['qa-1'].createdAt = Number.NaN; });
  mutate('createdAt unsafe', (d) => { d.items['qa-1'].createdAt = Number.MAX_SAFE_INTEGER + 1; });
  mutate('updatedAt negative', (d) => { d.items['qa-1'].updatedAt = -1; });
  mutate('updatedAt missing', (d) => { delete d.items['qa-1'].updatedAt; });
  for (const [label, doc] of bad) {
    const review = readAnswers(doc);
    assertInvalid(review, `legacy qa-answers ${label}`);
  }

  // Hostile legacy docs never escape as exceptions.
  const throwing = legacyAnswersDoc();
  Object.defineProperty(throwing.items['qa-1'], 'answer', { get() { throw new Error('boom'); } });
  assertInvalid(readAnswers(throwing), 'legacy throwing getter');
  const cyclic = legacyAnswersDoc();
  cyclic.items['qa-1'].self = cyclic;
  assertInvalid(readAnswers(cyclic), 'legacy cyclic');

  // The two legacy keys are independent: one corrupt legacy key never suppresses a valid other one.
  const badAnswersGoodChoices = withMeta(running, { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: bad[0][1] });
  assertCounts(readWorkbenchReview(badAnswersGoodChoices, NOW), { pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: NOW + 5000 });
  const badChoicesGoodAnswers = withMeta(running, { [CHOICES_KEY]: { version: 1, agentId: 'other', cards: {} }, [QA_ANSWERS_KEY]: legacyAnswersDoc() });
  assertCounts(readWorkbenchReview(badChoicesGoodAnswers, NOW), { pendingCount: 0, unreadCount: 1, actionableCount: 1, earliestExpiresAt: null });
});

test('R146 review: explicit null and malformed new key are authoritative invalid and never fall back to legacy', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const legacy = { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: legacyAnswersDoc() };
  const valid = makeQaDoc({ alertRevision: 4, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });
  assert.equal(readWorkbenchReview(withMeta(running, { ...legacy, [QA_KEY]: valid }), NOW).actionable, true, 'control: valid new doc is actionable');

  const badValues = [null, undefined, 'doc', 42, true, [], [valid], {}, { version: 1 }, () => {}];
  for (const value of badValues) {
    const agent = withMeta(running, { ...legacy, [QA_KEY]: value });
    const review = readWorkbenchReview(agent, NOW);
    assertInvalid(review, `new key ${String(value)}`);
    assert.equal(review.source, 'invalid');
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', 'legacy orange is never consulted while the new key is present');
  }

  const cases = [];
  const add = (label, fn) => {
    const doc = clone(valid);
    fn(doc);
    cases.push([label, doc]);
  };
  add('missing version', (d) => { delete d.version; });
  add('version 2', (d) => { d.version = 2; });
  add('version string', (d) => { d.version = '1'; });
  add('version null', (d) => { d.version = null; });
  add('missing agentId', (d) => { delete d.agentId; });
  add('foreign agentId', (d) => { d.agentId = 'other-main'; });
  add('agentId empty', (d) => { d.agentId = ''; });
  add('agentId whitespace edge', (d) => { d.agentId = ' main'; });
  add('agentId path separator', (d) => { d.agentId = 'main/sub'; });
  add('agentId 257 chars', (d) => { d.agentId = 'a'.repeat(257); });
  add('agentId non-string', (d) => { d.agentId = 7; });
  add('missing revision', (d) => { delete d.revision; });
  add('revision negative', (d) => { d.revision = -1; });
  add('revision fractional', (d) => { d.revision = 1.5; });
  add('revision NaN', (d) => { d.revision = Number.NaN; });
  add('revision unsafe', (d) => { d.revision = Number.MAX_SAFE_INTEGER + 1; });
  add('revision string', (d) => { d.revision = '7'; });
  add('missing nextSeq', (d) => { delete d.nextSeq; });
  add('nextSeq negative', (d) => { d.nextSeq = -1; });
  add('nextSeq fractional', (d) => { d.nextSeq = 1.5; });
  add('nextSeq too large', (d) => { d.nextSeq = 1_000_000_000; });
  add('nextSeq unsafe', (d) => { d.nextSeq = Number.MAX_SAFE_INTEGER + 1; });
  add('nextSeq string', (d) => { d.nextSeq = '1'; });
  add('missing archivedAt', (d) => { delete d.archivedAt; });
  add('archivedAt undefined', (d) => { d.archivedAt = undefined; });
  add('archivedAt negative', (d) => { d.archivedAt = -1; });
  add('archivedAt fractional', (d) => { d.archivedAt = 1.5; });
  add('archivedAt NaN', (d) => { d.archivedAt = Number.NaN; });
  add('archivedAt unsafe', (d) => { d.archivedAt = Number.MAX_SAFE_INTEGER + 1; });
  add('archivedAt string', (d) => { d.archivedAt = String(NOW); });
  add('missing updatedAt', (d) => { delete d.updatedAt; });
  add('updatedAt negative', (d) => { d.updatedAt = -1; });
  add('updatedAt fractional', (d) => { d.updatedAt = NOW + 0.5; });
  add('updatedAt NaN', (d) => { d.updatedAt = Number.NaN; });
  add('updatedAt Infinity', (d) => { d.updatedAt = Number.POSITIVE_INFINITY; });
  add('updatedAt unsafe', (d) => { d.updatedAt = Number.MAX_SAFE_INTEGER + 1; });
  add('updatedAt string', (d) => { d.updatedAt = String(NOW); });
  add('missing review', (d) => { delete d.review; });
  add('review null', (d) => { d.review = null; });
  add('review array', (d) => { d.review = []; });
  add('review unknown key', (d) => { d.review.extra = 1; });
  add('missing alertRevision', (d) => { delete d.review.alertRevision; });
  add('alertRevision negative', (d) => { d.review.alertRevision = -1; });
  add('alertRevision fractional', (d) => { d.review.alertRevision = 2.5; });
  add('alertRevision NaN', (d) => { d.review.alertRevision = Number.NaN; });
  add('alertRevision Infinity', (d) => { d.review.alertRevision = Number.POSITIVE_INFINITY; });
  add('alertRevision unsafe', (d) => { d.review.alertRevision = Number.MAX_SAFE_INTEGER + 1; });
  add('alertRevision string', (d) => { d.review.alertRevision = '4'; });
  add('alertRevision null', (d) => { d.review.alertRevision = null; });
  for (const field of ['pendingCount', 'unreadCount', 'actionableCount']) {
    add(`missing ${field}`, (d) => { delete d.review[field]; });
    add(`${field} negative`, (d) => { d.review[field] = -1; });
    add(`${field} fractional`, (d) => { d.review[field] = 0.5; });
    add(`${field} NaN`, (d) => { d.review[field] = Number.NaN; });
    add(`${field} Infinity`, (d) => { d.review[field] = Number.POSITIVE_INFINITY; });
    add(`${field} unsafe`, (d) => { d.review[field] = Number.MAX_SAFE_INTEGER + 1; });
    add(`${field} string`, (d) => { d.review[field] = '1'; });
    add(`${field} null`, (d) => { d.review[field] = null; });
  }
  add('missing earliestExpiresAt', (d) => { delete d.review.earliestExpiresAt; });
  add('earliestExpiresAt negative', (d) => { d.review.earliestExpiresAt = -1; });
  add('earliestExpiresAt fractional', (d) => { d.review.earliestExpiresAt = NOW + 0.5; });
  add('earliestExpiresAt NaN', (d) => { d.review.earliestExpiresAt = Number.NaN; });
  add('earliestExpiresAt Infinity', (d) => { d.review.earliestExpiresAt = Number.POSITIVE_INFINITY; });
  add('earliestExpiresAt unsafe', (d) => { d.review.earliestExpiresAt = Number.MAX_SAFE_INTEGER + 1; });
  add('earliestExpiresAt string', (d) => { d.review.earliestExpiresAt = String(NOW); });
  add('missing items', (d) => { delete d.review.items; });
  add('items null', (d) => { d.review.items = null; });
  add('items object', (d) => { d.review.items = {}; });
  add('items string', (d) => { d.review.items = 'items'; });
  add('items 41 entries', (d) => {
    d.review.items = Array.from({ length: 41 }, (_, index) => ({ topicId: `qa-${index + 1}`, unreadAssistant: true, awaitingExpiresAt: null }));
  });
  add('items sparse hole', (d) => { d.review.items = new Array(1); });
  add('item null', (d) => { d.review.items[0] = null; });
  add('item string', (d) => { d.review.items[0] = 'item'; });
  add('item array', (d) => { d.review.items[0] = []; });
  add('item extra key', (d) => { d.review.items[0].extra = 1; });
  add('item missing topicId', (d) => { delete d.review.items[0].topicId; });
  add('item missing unreadAssistant', (d) => { delete d.review.items[0].unreadAssistant; });
  add('item missing awaitingExpiresAt', (d) => { delete d.review.items[0].awaitingExpiresAt; });
  for (const topicId of ['qa-0', 'qa-01', 'qa-', 'qa-a', 'Qa-1', 'qa-1234567890', 'qa-1x', '', 1, null]) {
    add(`item topicId ${String(topicId)}`, (d) => { d.review.items[0].topicId = topicId; });
  }
  add('duplicate topicId items', (d) => {
    d.review.items.push({ topicId: 'qa-1', unreadAssistant: false, awaitingExpiresAt: NOW + 7000 });
  });
  for (const value of ['true', 1, null, undefined, {}, []]) {
    add(`unreadAssistant ${String(value)}`, (d) => { d.review.items[0].unreadAssistant = value; });
  }
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1000', undefined, {}, []]) {
    add(`awaitingExpiresAt ${String(value)}`, (d) => { d.review.items[0].awaitingExpiresAt = value; });
  }
  add('item has neither status bit', (d) => { d.review.items[0].unreadAssistant = false; d.review.items[0].awaitingExpiresAt = null; });
  add('extra unknown top-level key', (d) => { d.extra = true; });
  add('extra undefined top-level key', (d) => { d.extra = undefined; });

  for (const [label, doc] of cases) {
    const agent = withMeta(running, { ...legacy, [QA_KEY]: doc });
    const review = readWorkbenchReview(agent, NOW);
    assertInvalid(review, `malformed new doc: ${label}`);
    assert.equal(review.source, 'invalid', `malformed new doc: ${label} source`);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', `malformed new doc: ${label} never falls back to legacy`);
  }

  // Own enumerable symbol keys and inherited unknown keys are not part of the strict contract.
  const symbolDoc = clone(valid);
  symbolDoc[Symbol('extra')] = true;
  assertInvalid(readWorkbenchReview(withMeta(running, { ...legacy, [QA_KEY]: symbolDoc }), NOW), 'own symbol key');
  const inheritedDoc = Object.assign(Object.create({ extra: true }), clone(valid));
  assertInvalid(readWorkbenchReview(withMeta(running, { ...legacy, [QA_KEY]: inheritedDoc }), NOW), 'inherited unknown key');
});

test('R146 review r4 R145 parity: archivedAt non-null is rejected fail-closed like projectQaReview', async () => {
  const { readWorkbenchReview } = await loadReview();
  const archived = makeQaDoc({ alertRevision: 12, updatedAt: NOW, archivedAt: NOW + 1, topics: [orangeTopic('qa-1', NOW + 5000), blueTopic('qa-2')] });
  const agent = withMeta(mainAgent({ status: 'running' }), {
    [QA_KEY]: archived,
    [CHOICES_KEY]: legacyChoicesDoc(),
    [QA_ANSWERS_KEY]: legacyAnswersDoc(),
  });
  const review = readWorkbenchReview(agent, NOW);
  assert.equal(review.source, 'invalid');
  assert.equal(review.archived, true);
  assert.equal(review.alertRevision, null);
  assert.equal(review.actionable, false);
  assertCounts(review, ZERO_COUNTS);
  assert.equal(classify.classifyState(agent, undefined, NOW), 'running');

  // Upper safe-integer and zero boundaries remain valid envelope numbers.
  const boundary = makeQaDoc({
    alertRevision: 0,
    revision: 0,
    nextSeq: 999_999_999,
    updatedAt: Number.MAX_SAFE_INTEGER - 1,
    topics: [orangeTopic('qa-999999999', Number.MAX_SAFE_INTEGER, { unreadAssistant: false })],
  });
  const boundaryReview = readWorkbenchReview(withQa(mainAgent({ status: 'idle' }), boundary), Number.MAX_SAFE_INTEGER - 1);
  assert.equal(boundaryReview.source, 'qa-v1');
  assert.equal(boundaryReview.alertRevision, 0);
  assert.equal(boundaryReview.actionable, true);
  assertCounts(boundaryReview, { pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: Number.MAX_SAFE_INTEGER });
  assertCounts(readWorkbenchReview(withQa(mainAgent({ status: 'idle' }), boundary), Number.MAX_SAFE_INTEGER), { pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null });
});

test('R146 review: new v1 topic schema is structurally validated (strict keys, bounds, identities and capacity)', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const base = () => makeQaDoc({
    alertRevision: 3,
    updatedAt: NOW,
    topics: [orangeTopic('qa-1', NOW + 5000, { unreadAssistant: true })],
  });
  const readDoc = (doc) => readWorkbenchReview(withQa(running, doc), NOW);
  assert.equal(readDoc(base()).actionable, true, 'control valid topic');

  const cases = [];
  const add = (label, fn) => {
    const doc = base();
    fn(doc);
    cases.push([label, doc]);
  };
  const replaceTopic = (doc, patch, topicOver = {}) => {
    const original = doc.topics['qa-1'];
    const next = { ...original, ...patch, ...topicOver };
    delete doc.topics['qa-1'];
    doc.topics[next.topicId] = next;
  };
  add('topics missing', (d) => { delete d.topics; });
  add('topics null', (d) => { d.topics = null; });
  add('topics array', (d) => { d.topics = []; });
  add('topics string', (d) => { d.topics = 'topics'; });
  add('topics invalid key', (d) => { d.topics['qa-0'] = { ...d.topics['qa-1'], topicId: 'qa-0', seq: 0 }; });
  add('topics prototype key', (d) => { d.topics['constructor'] = { ...d.topics['qa-1'], topicId: 'constructor' }; });
  add('topics key mismatch', (d) => { d.topics['qa-9'] = { ...d.topics['qa-1'] }; });
  add('topics symbol key', (d) => { d.topics[Symbol('topic')] = d.topics['qa-1']; });
  add('topic null value', (d) => { d.topics['qa-1'] = null; });
  add('topic extra key', (d) => { d.topics['qa-1'].extra = 1; });
  add('topic inherited unknown key', (d) => {
    const topic = Object.assign(Object.create({ extra: 1 }), d.topics['qa-1']);
    d.topics['qa-1'] = topic;
  });
  add('topicId missing', (d) => { delete d.topics['qa-1'].topicId; });
  add('topicId mismatch key', (d) => { d.topics['qa-1'].topicId = 'qa-2'; });
  add('topic seq mismatch suffix', (d) => { d.topics['qa-1'].seq = 2; });
  for (const seq of [0, -1, 1.5, '1', null, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    add(`topic seq ${String(seq)}`, (d) => { d.topics['qa-1'].seq = seq; });
  }
  for (const title of ['', '   ', ' leading', 'trailing ', 'two\nlines', 'bad\u0001control', 7, null]) {
    add(`topic title ${JSON.stringify(title)}`, (d) => { d.topics['qa-1'].title = title; });
  }
  const validTitle48 = '😀'.repeat(48);
  const okTitle = base();
  okTitle.topics['qa-1'].title = validTitle48;
  assert.equal(readDoc(okTitle).actionable, true, '48 code-point title is valid');
  const overTitle = base();
  overTitle.topics['qa-1'].title = `${validTitle48}x`;
  // R145 projectQaReview projects the validated review envelope without re-validating topics.title;
  // canonical `emoji-title-49-over-limit` therefore stays actionable (full schema rejects it).
  assert.equal(readDoc(overTitle).actionable, true, '49 code-point title is projected by R145 parity');
  for (const field of ['createdAt', 'updatedAt']) {
    for (const value of [-1, 1.5, '1', null, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      add(`topic ${field} ${String(value)}`, (d) => { d.topics['qa-1'][field] = value; });
    }
    add(`topic missing ${field}`, (d) => { delete d.topics['qa-1'][field]; });
  }
  for (const value of [-1, 1.5, '1', Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    add(`topic settledAt ${String(value)}`, (d) => { d.topics['qa-1'].settledAt = value; });
  }
  add('topic missing settledAt', (d) => { delete d.topics['qa-1'].settledAt; });
  for (const value of [0, -1, 1.5, '1', null, Number.NaN, 1_000_000_000, Number.MAX_SAFE_INTEGER + 1]) {
    add(`topic revision ${String(value)}`, (d) => { d.topics['qa-1'].revision = value; });
  }
  add('topic missing revision', (d) => { delete d.topics['qa-1'].revision; });
  for (const value of ['true', 1, null, {}, []]) {
    add(`topic unreadAssistant ${String(value)}`, (d) => { d.topics['qa-1'].unreadAssistant = value; });
  }
  add('topic missing unreadAssistant', (d) => { delete d.topics['qa-1'].unreadAssistant; });
  for (const value of ['x', [], true, {}, { cardIds: [], expiresAt: NOW + 5000 }, { cardIds: ['c-1'] }, { expiresAt: NOW + 5000 }]) {
    add(`topic awaiting ${JSON.stringify(value)}`, (d) => { d.topics['qa-1'].awaiting = value; });
  }
  add('topic awaiting unknown key', (d) => { d.topics['qa-1'].awaiting.extra = 1; });
  for (const cardIds of [[], ['c-0'], ['c-01'], ['c-1x'], ['c-1', 'c-1'], ['c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6', 'c-7', 'c-8', 'c-9'], [1]]) {
    add(`topic awaiting cardIds ${JSON.stringify(cardIds)}`, (d) => { d.topics['qa-1'].awaiting.cardIds = cardIds; });
  }
  for (const value of [-1, 1.5, '1', null, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    add(`topic awaiting expiresAt ${String(value)}`, (d) => { d.topics['qa-1'].awaiting.expiresAt = value; });
  }
  for (const value of [0, -1, 1.5, '1', null, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    add(`topic turnCount ${String(value)}`, (d) => { d.topics['qa-1'].turnCount = value; });
  }
  add('topic missing turnCount', (d) => { delete d.topics['qa-1'].turnCount; });
  for (const turnIds of ['turn-1', null, ['turn-1', 'turn-1'], Array.from({ length: 9 }, (_, i) => `turn-${i + 1}`), [''], ['   '], ['turn\n'], ['x'.repeat(129)], [7]]) {
    add(`topic turnIds ${JSON.stringify(turnIds)}`, (d) => { d.topics['qa-1'].turnIds = turnIds; });
  }
  add('topic missing turnIds', (d) => { delete d.topics['qa-1'].turnIds; });
  add('unread true requires lastAssistantTurnId', (d) => { d.topics['qa-1'].lastAssistantTurnId = null; });
  for (const value of ['', '   ', 'turn\n', 'x'.repeat(129), 7, undefined]) {
    add(`topic lastAssistantTurnId ${JSON.stringify(value)}`, (d) => { d.topics['qa-1'].lastAssistantTurnId = value; });
  }
  for (const cardBindings of ['bindings', null, [null], ['call'], [{}]]) {
    add(`topic cardBindings ${JSON.stringify(cardBindings)}`, (d) => { d.topics['qa-1'].cardBindings = cardBindings; });
  }
  const validBinding = { cardId: 'c-1', callId: 'call_1', turnId: 'turn-1', attachedAt: NOW };
  for (const [field, value] of [
    ['cardId', 'c-0'], ['cardId', ''], ['callId', ''], ['callId', 'bad\u0001call'], ['callId', 'x'.repeat(257)],
    ['turnId', ''], ['turnId', 'bad\n'], ['turnId', 'x'.repeat(129)], ['attachedAt', -1], ['attachedAt', 1.5],
    ['attachedAt', '1'], ['attachedAt', null], ['attachedAt', Number.NaN], ['attachedAt', Number.MAX_SAFE_INTEGER + 1],
  ]) {
    add(`binding ${field} ${String(value)}`, (d) => { d.topics['qa-1'].cardBindings = [{ ...validBinding, [field]: value }]; });
  }
  add('binding missing callId', (d) => { const b = { ...validBinding }; delete b.callId; d.topics['qa-1'].cardBindings = [b]; });
  add('binding unknown key', (d) => { d.topics['qa-1'].cardBindings = [{ ...validBinding, extra: 1 }]; });
  add('binding 65 entries', (d) => { d.topics['qa-1'].cardBindings = Array.from({ length: 65 }, () => ({ ...validBinding })); });
  for (const [label, doc] of cases) {
    const review = readDoc(doc);
    assertInvalid(review, `topic schema ${label}`);
    assert.equal(classify.classifyState(withQa(running, doc), undefined, NOW), 'running', `topic schema ${label} never elevates`);
  }

  // Accepted legal shapes (R145 r2 D9): 8 unique awaiting cards, 8 unique turns, 64 bindings, null lastAssistant when read.
  const rich = base();
  rich.topics['qa-1'].awaiting.cardIds = ['c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6', 'c-7', 'c-8'];
  rich.topics['qa-1'].turnIds = [...Array.from({ length: 7 }, (_, i) => `turn-${i + 1}`), ' turn with leading and trailing spaces '];
  rich.topics['qa-1'].lastAssistantTurnId = '  turn-8  ';
  rich.topics['qa-1'].cardBindings = Array.from({ length: 64 }, (_, i) => ({ ...validBinding, cardId: `c-${i + 1}`, callId: `call_${i}` }));
  assert.equal(readDoc(rich).actionable, true, 'leading/trailing ordinary spaces in turnId are legal per R145 qaTurnIdSchema');
  const readSettled = base();
  readSettled.topics['qa-1'].awaiting = null;
  readSettled.topics['qa-1'].settledAt = NOW - 1;
  readSettled.topics['qa-1'].unreadAssistant = false;
  readSettled.topics['qa-1'].lastAssistantTurnId = null;
  readSettled.topics['qa-1'].turnIds = [];
  readSettled.review = { alertRevision: 3, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] };
  const settledReview = readDoc(readSettled);
  assert.equal(settledReview.source, 'qa-v1');
  assert.equal(settledReview.actionable, false, 'null lastAssistantTurnId with settled read topic is a legal quiet shape');

  const manyActive = (count) => Array.from({ length: count }, (_, i) => blueTopic(`qa-${i + 1}`));
  const manySettled = (start, count) => Array.from({ length: count }, (_, i) => qaTopic({
    topicId: `qa-${start + i}`, unreadAssistant: false, awaiting: null, settledAt: NOW - 1,
  }));
  const thirtyActive = makeQaDoc({ topics: manyActive(30) });
  const accepted30 = readDoc(thirtyActive);
  assert.equal(accepted30.actionable, true);
  assert.equal(accepted30.unreadCount, 30);
  // R145 projectQaReview only validates envelope/review and projects topics-derived counts; the
  // canonical `too-many-active-topics` vector (31 active) is accepted even though full qaDocSchema rejects it.
  const accepted31 = readDoc(makeQaDoc({ topics: manyActive(31) }));
  assert.equal(accepted31.actionable, true);
  assert.equal(accepted31.unreadCount, 31);
  const fortyMixed = readDoc(makeQaDoc({ topics: [...manyActive(30), ...manySettled(31, 10)] }));
  assert.equal(fortyMixed.actionable, true);
  assert.equal(fortyMixed.unreadCount, 30);
  assert.equal(readDoc(makeQaDoc({ topics: manySettled(1, 10) })).actionable, false, '10 processed topics are legal');
  assertInvalid(readDoc(makeQaDoc({ topics: manySettled(1, 11) })), '11 settled topics exceed settled<=10');
  assertInvalid(readDoc(makeQaDoc({ topics: [...manyActive(29), ...manySettled(30, 11)] })), '29 active + 11 settled exceed both');
  assertInvalid(readDoc(makeQaDoc({ topics: [...manyActive(30), ...manySettled(31, 11)] })), '41 topics exceed max 40');
});

test('R146 review: Proxy, getter, revoked and cyclic metadata fail closed without throwing or legacy fallback', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const legacy = { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: legacyAnswersDoc() };
  const valid = makeQaDoc({ alertRevision: 6, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });

  // Hostile wrappers around an otherwise valid new doc: any Proxy at any validated layer is rejected.
  const proxies = [];
  proxies.push(['proxy doc', new Proxy(clone(valid), {})]);
  {
    const doc = clone(valid);
    doc.review = new Proxy(doc.review, {});
    proxies.push(['proxy review', doc]);
  }
  {
    const doc = clone(valid);
    doc.review.items = new Proxy(doc.review.items, {});
    proxies.push(['proxy items array', doc]);
  }
  {
    const doc = clone(valid);
    doc.review.items[0] = new Proxy(doc.review.items[0], {});
    proxies.push(['proxy item', doc]);
  }
  {
    const doc = clone(valid);
    doc.topics = new Proxy(doc.topics, {});
    proxies.push(['proxy topics record', doc]);
  }
  {
    const doc = clone(valid);
    doc.topics['qa-1'] = new Proxy(doc.topics['qa-1'], {});
    proxies.push(['proxy topic', doc]);
  }
  {
    const doc = clone(valid);
    doc.topics['qa-1'].awaiting = new Proxy(doc.topics['qa-1'].awaiting, {});
    proxies.push(['proxy awaiting', doc]);
  }
  {
    const doc = clone(valid);
    doc.topics['qa-1'].awaiting.cardIds = new Proxy(doc.topics['qa-1'].awaiting.cardIds, {});
    proxies.push(['proxy cardIds array', doc]);
  }
  {
    const revoked = Proxy.revocable(clone(valid), {});
    revoked.revoke();
    proxies.push(['revoked proxy doc', revoked.proxy]);
  }
  {
    const target = clone(valid);
    const stateful = new Proxy(target, { get(t, key) { return key === 'review' ? { ...t.review, actionableCount: 0 } : Reflect.get(t, key); } });
    proxies.push(['lying proxy doc', stateful]);
  }
  for (const [label, doc] of proxies) {
    const agent = withMeta(running, { ...legacy, [QA_KEY]: doc });
    let review;
    assert.doesNotThrow(() => { review = readWorkbenchReview(agent, NOW); }, `${label} must not throw`);
    assertInvalid(review, label);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', `${label} must not fall back to legacy`);
  }

  // Proxied metadata itself is never trusted, even when it carries only legacy keys.
  const proxiedMeta = new Proxy({ ...legacy }, {});
  const proxyAgent = { ...running, metadata: proxiedMeta };
  assertInvalid(readWorkbenchReview(proxyAgent, NOW), 'proxy metadata');
  const proxyAgentTarget = new Proxy(withQa(clone(running), valid), {});
  assertInvalid(readWorkbenchReview(proxyAgentTarget, NOW), 'proxy agent');

  // Accessors (benign or throwing) are not plain JSON data and reject the whole document.
  const getters = [];
  {
    const doc = clone(valid);
    const stored = doc.review;
    Object.defineProperty(doc, 'review', { enumerable: true, configurable: true, get() { return stored; } });
    getters.push(['benign review getter', doc]);
  }
  {
    const doc = clone(valid);
    Object.defineProperty(doc.review.items[0], 'awaitingExpiresAt', { enumerable: true, configurable: true, get() { return NOW + 5000; } });
    getters.push(['benign item getter', doc]);
  }
  {
    const doc = clone(valid);
    Object.defineProperty(doc.topics['qa-1'], 'title', { enumerable: true, configurable: true, get() { return 'Review topic'; } });
    getters.push(['benign topic getter', doc]);
  }
  {
    const doc = clone(valid);
    Object.defineProperty(doc, 'version', { enumerable: true, configurable: true, get() { throw new Error('boom'); } });
    getters.push(['throwing version getter', doc]);
  }
  for (const [label, doc] of getters) {
    const agent = withMeta(running, { ...legacy, [QA_KEY]: doc });
    let review;
    assert.doesNotThrow(() => { review = readWorkbenchReview(agent, NOW); }, `${label} must not throw`);
    assertInvalid(review, label);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', `${label} never falls back`);
  }
  const throwingMetadata = mainAgent({ status: 'running' });
  Object.defineProperty(throwingMetadata, 'metadata', { get() { throw new Error('metadata boom'); } });
  assert.doesNotThrow(() => readWorkbenchReview(throwingMetadata, NOW));
  assertInvalid(readWorkbenchReview(throwingMetadata, NOW), 'throwing metadata getter');

  // Cycles never recurse forever or throw.
  const cyclicItem = clone(valid);
  cyclicItem.review.items[0].self = cyclicItem.review.items[0];
  assertInvalid(readWorkbenchReview(withQa(running, cyclicItem), NOW), 'cyclic self-referencing item');
  const cyclicBinding = clone(valid);
  cyclicBinding.topics['qa-1'].cardBindings = [cyclicBinding.topics['qa-1']];
  assertInvalid(readWorkbenchReview(withQa(running, cyclicBinding), NOW), 'cyclic topic in cardBindings');
});

test('R146 review: only top-level main sessions participate; children, background, archived and closed never elevate', async () => {
  const { readWorkbenchReview } = await loadReview();
  const doc = makeQaDoc({ alertRevision: 8, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000), blueTopic('qa-2')] });
  const nonMain = [
    ['parentAgentId', mainAgent({ status: 'running', parentAgentId: 'parent' })],
    ['parent-agent-id label', mainAgent({ status: 'running', labels: { 'paseo.parent-agent-id': 'parent' } })],
    ['parent-server-id label', mainAgent({ status: 'running', labels: { 'paseo.parent-server-id': 'srv_remote' } })],
    ['background', mainAgent({ status: 'running', background: true })],
    ['archived agent', mainAgent({ status: 'running', archivedAt: '2026-12-26T00:00:00.000Z' })],
    ['closed agent', mainAgent({ status: 'closed' })],
  ];
  const ownedDoc = (agent) => ({ ...doc, agentId: agent.id });
  assert.equal(classify.classifyState(withQa(mainAgent({ status: 'running' }), doc), undefined, NOW), 'waiting', 'control main session');
  for (const [label, agent] of nonMain) {
    let review;
    assert.doesNotThrow(() => { review = readWorkbenchReview(withQa(agent, ownedDoc(agent)), NOW); }, label);
    assertInvalid(review, label);
    assert.notEqual(classify.classifyState(withQa(agent, ownedDoc(agent)), undefined, NOW), 'waiting', `${label} never elevates`);
  }
  assert.equal(classify.classifyState(withQa(mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }), doc), undefined, NOW), 'waiting');
  // A child never pulls its main parent into waiting through QA metadata.
  const parent = mainAgent({ status: 'running' });
  const childAgent = mainAgent({ id: 'child', status: 'running', parentAgentId: 'main' });
  const child = withQa(childAgent, ownedDoc(childAgent));
  assert.equal(classify.classifyState(parent, { hasActiveChild: true, hasWaitingChild: false }, NOW), 'running');
  assertInvalid(readWorkbenchReview(child, NOW), 'child');
});

test('R146 review r2 F1: plain-record guard never touches live constructor/isPrototypeOf and rejects forged custom prototypes', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const valid = () => makeQaDoc({ alertRevision: 4, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });

  // An own `constructor` getter on an otherwise valid plain doc must never be invoked by the guard.
  let ownGetterCalls = 0;
  const ownGetterDoc = clone(valid());
  Object.defineProperty(ownGetterDoc, 'constructor', {
    enumerable: true,
    configurable: true,
    get() { ownGetterCalls += 1; return Object; },
  });
  let review;
  assert.doesNotThrow(() => { review = readWorkbenchReview(withQa(running, ownGetterDoc), NOW); });
  assert.equal(ownGetterCalls, 0, 'isPlainRecord must never read a live .constructor property');
  assertInvalid(review, 'doc with own constructor getter');

  // A constructor getter on a custom prototype is likewise never touched, and the doc is rejected.
  let protoGetterCalls = 0;
  const protoWithGetter = {
    get constructor() { protoGetterCalls += 1; return Object; },
  };
  const protoGetterDoc = Object.assign(Object.create(protoWithGetter), clone(valid()));
  assert.doesNotThrow(() => { review = readWorkbenchReview(withQa(running, protoGetterDoc), NOW); });
  assert.equal(protoGetterCalls, 0, 'isPlainRecord must use Object.getPrototypeOf only, never invoke a prototype constructor getter');
  assertInvalid(review, 'doc with prototype constructor getter');

  // A forged custom prototype advertising Object as its non-enumerable constructor used to pass
  // the old .constructor + isPrototypeOf check. Proto must be exactly Object.prototype or null.
  const forgedProto = Object.defineProperty({}, 'constructor', { value: Object, enumerable: false, writable: true, configurable: true });
  const forgedDoc = Object.assign(Object.create(forgedProto), clone(valid()));
  const forgedAgent = withQa(running, forgedDoc);
  assertInvalid(readWorkbenchReview(forgedAgent, NOW), 'forged custom-prototype doc');
  assert.equal(classify.classifyState(forgedAgent, undefined, NOW), 'running', 'forged custom-prototype doc never elevates');

  // Null-prototype plain records remain legal at every level of the strict contract.
  const nullDoc = Object.assign(Object.create(null), clone(valid()));
  const nullReview = Object.assign(Object.create(null), clone(nullDoc.review));
  nullReview.items = [Object.assign(Object.create(null), clone(nullDoc.review.items[0]))];
  nullDoc.review = nullReview;
  const nullTopic = Object.assign(Object.create(null), clone(nullDoc.topics['qa-1']));
  nullDoc.topics = Object.assign(Object.create(null), { 'qa-1': nullTopic });
  const positive = readWorkbenchReview(withQa(running, nullDoc), NOW);
  assert.equal(positive.source, 'qa-v1');
  assert.equal(positive.actionable, true);
  assertCounts(positive, { pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: NOW + 5000 });
});

test('R146 review r2 F1: non-plain metadata fails closed without legacy fallback while null-prototype metadata stays supported', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const legacy = { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: legacyAnswersDoc() };

  // Custom prototype that forges a non-enumerable constructor === Object: the old guard would
  // accept it and the legacy keys would light waiting. Metadata itself must now be strict plain.
  const forgedProto = Object.defineProperty({}, 'constructor', { value: Object, enumerable: false, writable: true, configurable: true });
  const customMeta = Object.assign(Object.create(forgedProto), legacy);
  const customAgent = { ...running, metadata: customMeta };
  let review = readWorkbenchReview(customAgent, NOW);
  assertInvalid(review, 'custom-prototype metadata');
  assert.equal(review.source, 'invalid');
  assert.equal(classify.classifyState(customAgent, undefined, NOW), 'running', 'custom-prototype metadata never falls back to legacy orange/unread');

  class MetadataBag {
    constructor() { Object.assign(this, legacy); }
  }
  const classAgent = { ...running, metadata: new MetadataBag() };
  review = readWorkbenchReview(classAgent, NOW);
  assertInvalid(review, 'class-instance metadata');
  assert.equal(review.source, 'invalid');
  assert.equal(classify.classifyState(classAgent, undefined, NOW), 'running', 'class-instance metadata never falls back to legacy');

  // Date/Map/Set/RegExp and other exotic objects are not plain JSON metadata either.
  for (const exotic of [new Date(NOW), new Map(Object.entries(legacy)), new Set(), /r146/]) {
    const agent = { ...running, metadata: exotic };
    assertInvalid(readWorkbenchReview(agent, NOW), `exotic metadata ${exotic.constructor.name}`);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running');
  }

  // Positive: a null-prototype metadata bag with only legacy keys is still an ordinary JSON-like
  // record and keeps the absent-only legacy fallback working.
  const nullMeta = Object.assign(Object.create(null), legacy);
  const legacyReview = readWorkbenchReview({ ...running, metadata: nullMeta }, NOW);
  assert.equal(legacyReview.source, 'legacy');
  assert.equal(legacyReview.actionable, true);
  assertCounts(legacyReview, { pendingCount: 1, unreadCount: 1, actionableCount: 2, earliestExpiresAt: NOW + 5000 });
});

test('R146 review r2 F1: an inherited new QA key on the prototype chain is authoritative invalid and never falls back to legacy', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const valid = makeQaDoc({ alertRevision: 3, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });
  const legacy = { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: legacyAnswersDoc() };
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, QA_KEY);
  try {
    Object.defineProperty(Object.prototype, QA_KEY, { value: valid, writable: true, configurable: true, enumerable: false });
    const metadata = { ...legacy };
    assert.equal(Object.hasOwn(metadata, QA_KEY), false, 'fixture: the new key is inherited, not own');
    assert.equal(QA_KEY in metadata, true, 'fixture: the inherited key is visible to the in operator');
    const agent = { ...running, metadata };
    const review = readWorkbenchReview(agent, NOW);
    assertInvalid(review, 'inherited new QA key');
    assert.equal(review.source, 'invalid');
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', 'inherited new key blocks legacy fallback even when the inherited value is a valid doc');
  } finally {
    if (previous) Object.defineProperty(Object.prototype, QA_KEY, previous);
    else delete Object.prototype[QA_KEY];
  }
});

test('R146 review r2 F2: inherited enumerable unknown keys on review items arrays and topics records fail closed', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const valid = () => makeQaDoc({ alertRevision: 2, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });

  // Array whose own prototype chain contributes an enumerable non-index property. It is still a
  // dense ordinary (non-Proxy) array, so only a for...in inherited-key check can reject it.
  const arrayProto = Object.create(Array.prototype);
  Object.defineProperty(arrayProto, 'r146InheritedOnItems', { value: true, enumerable: true, writable: true, configurable: true });
  const pollutedItemsDoc = valid();
  const pollutedItems = Object.setPrototypeOf([...pollutedItemsDoc.review.items], arrayProto);
  assert.equal(Array.isArray(pollutedItems), true);
  pollutedItemsDoc.review.items = pollutedItems;
  const pollutedItemsAgent = withQa(running, pollutedItemsDoc);
  assertInvalid(readWorkbenchReview(pollutedItemsAgent, NOW), 'items array with inherited enumerable unknown key');
  assert.equal(classify.classifyState(pollutedItemsAgent, undefined, NOW), 'running', 'polluted items array never elevates');

  // Topics record inheriting an enumerable unknown key from its prototype chain (the prototype
  // also forges a non-enumerable constructor === Object so the old guard would accept it).
  const forgedProto = Object.defineProperty({}, 'constructor', { value: Object, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(forgedProto, 'r146InheritedOnTopics', { value: true, enumerable: true, writable: true, configurable: true });
  const pollutedTopicsDoc = valid();
  pollutedTopicsDoc.topics = Object.assign(Object.create(forgedProto), pollutedTopicsDoc.topics);
  const pollutedTopicsAgent = withQa(running, pollutedTopicsDoc);
  assertInvalid(readWorkbenchReview(pollutedTopicsAgent, NOW), 'topics record with inherited enumerable unknown key');
  assert.equal(classify.classifyState(pollutedTopicsAgent, undefined, NOW), 'running', 'polluted topics record never elevates');
});

test('R146 review r2 F2: inherited enumerable unknown keys on document, review, item, topic and legacy records/arrays are rejected', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const valid = () => makeQaDoc({ alertRevision: 2, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });
  const forgedProtoWith = (key) => {
    const proto = Object.defineProperty({}, 'constructor', { value: Object, enumerable: false, writable: true, configurable: true });
    Object.defineProperty(proto, key, { value: true, enumerable: true, writable: true, configurable: true });
    return proto;
  };
  const inheritedGuard = (label, buildDoc) => {
    const doc = valid();
    const result = buildDoc(doc);
    const agent = withQa(running, result ?? doc);
    assertInvalid(readWorkbenchReview(agent, NOW), label);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', `${label} never elevates`);
  };
  inheritedGuard('document top inherited enumerable unknown', (d) => Object.assign(Object.create(forgedProtoWith('r146InheritedTop')), d));
  inheritedGuard('review object inherited enumerable unknown', (d) => { d.review = Object.assign(Object.create(forgedProtoWith('r146InheritedReview')), d.review); });
  inheritedGuard('review item inherited enumerable unknown', (d) => {
    d.review.items[0] = Object.assign(Object.create(forgedProtoWith('r146InheritedItem')), d.review.items[0]);
  });
  inheritedGuard('topic object inherited enumerable unknown', (d) => {
    d.topics['qa-1'] = Object.assign(Object.create(forgedProtoWith('r146InheritedTopic')), d.topics['qa-1']);
  });
  inheritedGuard('awaiting object inherited enumerable unknown', (d) => {
    d.topics['qa-1'].awaiting = Object.assign(Object.create(forgedProtoWith('r146InheritedAwaiting')), d.topics['qa-1'].awaiting);
  });

  // Legacy R122 items record used to be scanned only via Reflect.ownKeys: an inherited enumerable
  // unknown key on its prototype chain must reject the whole legacy document.
  const legacy = legacyAnswersDoc();
  legacy.items = Object.assign(Object.create(forgedProtoWith('r146InheritedLegacyItems')), clone(legacy.items));
  const legacyAgent = withMeta(running, { [QA_ANSWERS_KEY]: legacy });
  assertInvalid(readWorkbenchReview(legacyAgent, NOW), 'legacy answers items inherited enumerable unknown');
  assert.equal(classify.classifyState(legacyAgent, undefined, NOW), 'running');

  // Legacy R122 order is an ordinary array checked by the same strict array reader: inherited
  // enumerable unknown properties on its prototype chain are rejected too.
  const legacyOrder = legacyAnswersDoc();
  const orderArray = Object.setPrototypeOf([...legacyOrder.order], (() => {
    const proto = Object.create(Array.prototype);
    Object.defineProperty(proto, 'r146InheritedLegacyOrder', { value: true, enumerable: true, writable: true, configurable: true });
    return proto;
  })());
  legacyOrder.order = orderArray;
  const legacyOrderAgent = withMeta(running, { [QA_ANSWERS_KEY]: legacyOrder });
  assertInvalid(readWorkbenchReview(legacyOrderAgent, NOW), 'legacy answers order array inherited enumerable unknown');
  assert.equal(classify.classifyState(legacyOrderAgent, undefined, NOW), 'running');
});

test('R146 review r3 R2-03: inherited enumerable Symbol keys on Object.prototype, Array.prototype and custom array prototypes are rejected', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const valid = () => makeQaDoc({ alertRevision: 2, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });

  // Enumerable Symbol on Object.prototype: invisible to for...in and not an own key of the doc,
  // yet inherited by the document, review, items, topics and every nested strict object.
  const objectSym = Symbol('r146ObjectProtoSymbol');
  let review;
  try {
    Object.defineProperty(Object.prototype, objectSym, { value: true, writable: true, configurable: true, enumerable: true });
    review = readWorkbenchReview(withQa(running, valid()), NOW);
  } finally {
    delete Object.prototype[objectSym];
  }
  assertInvalid(review, 'Object.prototype inherited enumerable Symbol');

  // Enumerable Symbol on Array.prototype: invisible to for...in, but inherited by review.items.
  const arraySym = Symbol('r146ArrayProtoSymbol');
  try {
    Object.defineProperty(Array.prototype, arraySym, { value: true, writable: true, configurable: true, enumerable: true });
    review = readWorkbenchReview(withQa(running, valid()), NOW);
  } finally {
    delete Array.prototype[arraySym];
  }
  assertInvalid(review, 'Array.prototype inherited enumerable Symbol');

  // Enumerable Symbol on a custom prototype in an ordinary array's prototype chain.
  const customSym = Symbol('r146CustomArrayProtoSymbol');
  const customProto = Object.create(Array.prototype);
  Object.defineProperty(customProto, customSym, { value: true, writable: true, configurable: true, enumerable: true });
  const customDoc = valid();
  customDoc.review.items = Object.setPrototypeOf([...customDoc.review.items], customProto);
  assertInvalid(readWorkbenchReview(withQa(running, customDoc), NOW), 'custom array prototype inherited enumerable Symbol');

  // Non-enumerable inherited Symbols remain ordinary built-in metadata (not enumerable pollution):
  // the same valid doc is accepted once the temporary pollution is removed.
  const positive = readWorkbenchReview(withQa(running, valid()), NOW);
  assert.equal(positive.source, 'qa-v1');
  assert.equal(positive.actionable, true);
});

test('R146 review r3 R2-03: own non-enumerable fields and hidden Symbol keys are rejected on strict objects, arrays and metadata', async () => {
  const { readWorkbenchReview } = await loadReview();
  const running = mainAgent({ status: 'running' });
  const valid = () => makeQaDoc({ alertRevision: 2, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });
  const hiddenSymbol = Symbol('r146HiddenOwnSymbol');

  // Own non-enumerable extra string on the document top level (already hidden from JSON/for...in).
  let doc = valid();
  Object.defineProperty(doc, 'hiddenTopField', { value: 1, enumerable: false, configurable: true });
  assertInvalid(readWorkbenchReview(withQa(running, doc), NOW), 'doc own non-enumerable extra field');

  // Known allowed field made non-enumerable: JSON-like data always carries enumerable own fields.
  doc = valid();
  Object.defineProperty(doc, 'version', { value: 1, enumerable: false, configurable: true, writable: true });
  assertInvalid(readWorkbenchReview(withQa(running, doc), NOW), 'doc own non-enumerable known field');

  // Own non-enumerable Symbol on strict object and on strict array.
  doc = valid();
  Object.defineProperty(doc, hiddenSymbol, { value: 1, enumerable: false, configurable: true });
  assertInvalid(readWorkbenchReview(withQa(running, doc), NOW), 'doc own hidden Symbol');

  doc = valid();
  Object.defineProperty(doc.review.items, 'hiddenArrayField', { value: 1, enumerable: false, configurable: true });
  assertInvalid(readWorkbenchReview(withQa(running, doc), NOW), 'items array own non-enumerable extra field');

  doc = valid();
  Object.defineProperty(doc.review.items, hiddenSymbol, { value: 1, enumerable: false, configurable: true });
  assertInvalid(readWorkbenchReview(withQa(running, doc), NOW), 'items array own hidden Symbol');

  // Own non-enumerable Symbol on topics record.
  doc = valid();
  Object.defineProperty(doc.topics, hiddenSymbol, { value: 1, enumerable: false, configurable: true });
  assertInvalid(readWorkbenchReview(withQa(running, doc), NOW), 'topics record own hidden Symbol');

  // Metadata is the strict entry object too: hidden non-enumerable strings/Symbols or a
  // non-enumerable new-QA key must fail closed as invalid, never elevate or fall back to legacy.
  let metadata = { [QA_KEY]: valid() };
  Object.defineProperty(metadata, 'hiddenMetadataField', { value: 1, enumerable: false, configurable: true });
  let agent = { ...running, metadata };
  let review = readWorkbenchReview(agent, NOW);
  assertInvalid(review, 'metadata own non-enumerable extra field');
  assert.equal(review.source, 'invalid');
  assert.equal(classify.classifyState(agent, undefined, NOW), 'running');

  metadata = { [QA_KEY]: valid() };
  Object.defineProperty(metadata, hiddenSymbol, { value: 1, enumerable: false, configurable: true });
  agent = { ...running, metadata };
  review = readWorkbenchReview(agent, NOW);
  assertInvalid(review, 'metadata own hidden Symbol');
  assert.equal(review.source, 'invalid');
  assert.equal(classify.classifyState(agent, undefined, NOW), 'running');

  metadata = {};
  Object.defineProperty(metadata, QA_KEY, { value: valid(), enumerable: false, configurable: true, writable: true });
  agent = { ...running, metadata };
  review = readWorkbenchReview(agent, NOW);
  assertInvalid(review, 'metadata own non-enumerable new QA key');
  assert.equal(review.source, 'invalid');
  assert.equal(classify.classifyState(agent, undefined, NOW), 'running');
});
