import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readWorkbenchReview } from '../server/session-workbench-review.ts';
import { classifyState } from '../server/classify.ts';
import {
  CHOICES_KEY,
  QA_ANSWERS_KEY,
  QA_KEY,
  blueTopic,
  mainAgent,
  makeQaDoc,
  orangeTopic,
  qaTopic,
  withQa,
} from './helpers/r146-qa-fixture.mjs';

/**
 * R146 r4 R3-02/R3-03 — real R145 cross-repository oracle.
 *
 * The read-only session-workbench checkout is supplied ONLY through the optional external
 * SESSION_WORKBENCH_ROOT env var (never hard-coded or committed). When it points at the real
 * R145 `feat/r145-qa-v3-panel` source, the latest r2 canonical fixture (25 vectors / 42 cases +
 * 4 legacy samples) and the live `projectQaReview` / summarize helpers are exercised directly.
 * Without it these oracle tests skip honestly; all producer-side R146 tests remain independent.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const SW_ROOT = process.env.SESSION_WORKBENCH_ROOT
  ? resolve(process.env.SESSION_WORKBENCH_ROOT)
  : resolve(HERE, '../../session-workbench');
const SW_QA_CONTRACT = join(SW_ROOT, 'shared', 'qa-contract.ts');
const SW_CANONICAL_FIXTURE = join(SW_ROOT, 'tests', 'fixtures', 'qa-canonical-vectors.json');
const SW_CHOICES = join(SW_ROOT, 'shared', 'choices.ts');
const SW_QA_ANSWERS = join(SW_ROOT, 'shared', 'qa-answers.ts');
const sw = existsSync(SW_QA_CONTRACT) && existsSync(SW_CANONICAL_FIXTURE)
  ? {
    ...(await import(pathToFileURL(SW_QA_CONTRACT).href)),
    fixture: JSON.parse(readFileSync(SW_CANONICAL_FIXTURE, 'utf8')),
    choices: existsSync(SW_CHOICES) ? await import(pathToFileURL(SW_CHOICES).href) : null,
    qaAnswers: existsSync(SW_QA_ANSWERS) ? await import(pathToFileURL(SW_QA_ANSWERS).href) : null,
  }
  : null;

function requireSw(t) {
  if (!sw) {
    t.skip(`real R145 qa-contract.ts / qa-canonical-vectors.json unavailable under ${SW_ROOT}; set SESSION_WORKBENCH_ROOT to enable the live oracle`);
    return false;
  }
  return true;
}

const EXPECTED_AGENT = 'agent-canonical';

function effectiveOf(review) {
  if (review.source !== 'qa-v1' || review.alertRevision === null) return null;
  return {
    actionable: review.actionable,
    pendingCount: review.pendingCount,
    unreadCount: review.unreadCount,
    actionableCount: review.actionableCount,
    earliestExpiresAt: review.earliestExpiresAt,
    alertRevision: review.alertRevision,
  };
}

function readRaw(raw, now, { missing = false, agentId = EXPECTED_AGENT } = {}) {
  const metadata = missing ? {} : { [QA_KEY]: raw };
  return readWorkbenchReview(mainAgent({ id: agentId, status: 'idle', metadata }), now);
}

function assertInvalid(review, label) {
  assert.equal(review.source, 'invalid', `${label}: source must fail closed`);
  assert.equal(review.alertRevision, null, `${label}: no trusted generation`);
  assert.equal(review.actionable, false, `${label}: never actionable`);
  assert.equal(review.pendingCount, 0, `${label}: zero pending`);
  assert.equal(review.unreadCount, 0, `${label}: zero unread`);
  assert.equal(review.actionableCount, 0, `${label}: zero actionable`);
  assert.equal(review.earliestExpiresAt, null, `${label}: no expiry`);
}

test('R146 review r145-r2 oracle: real R145 canonical digest and all 25 vectors (42 cases) match projectQaReview exactly', async (t) => {
  if (!requireSw(t)) return;
  const fixture = sw.fixture;
  const { digest, ...payload } = fixture;
  const recomputed = 'sha256:' + createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  assert.equal(recomputed, digest, 'canonical fixture digest verified before using it as oracle');
  assert.equal(digest, 'sha256:f0a507ff2e7f5dd1b3aa9ae8e81ab271a5c92da2e696a0abc4f3d03922161228', 'locked to real R145 feat/r145-qa-v3-panel r2 ffd733b3 canonical digest');
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.qaMetadataKey, QA_KEY);
  assert.equal(fixture.vectors.length, 25);
  assert.equal(fixture.limits.maxAwaitingCardsPerTopic, 8, 'real R145 r2 D9 increased per-topic awaiting cards to 8');
  assert.equal(fixture.vectors.reduce((sum, vector) => sum + vector.cases.length, 0), 42);

  let compared = 0;
  for (const vector of fixture.vectors) {
    assert.ok(vector.cases.length >= 1, `${vector.id}: has cases`);
    for (const item of vector.cases) {
      let raw = vector.raw;
      let getterHits = 0;
      if (vector.proxy) {
        const target = vector.raw;
        raw = new Proxy(target, {
          get() { throw new Error('proxy get trap'); },
          ownKeys() { throw new Error('proxy ownKeys trap'); },
        });
      }
      if (vector.getter) {
        const target = vector.raw;
        raw = { ...target, get review() { getterHits += 1; return target.review; } };
      }
      if (vector.customPrototype) {
        raw = Object.assign(Object.create({ inherited: true }), vector.raw);
      }
      if (vector.symbolKey) {
        const withSymbol = { ...vector.raw };
        withSymbol[Symbol('hidden')] = 1;
        raw = withSymbol;
      }
      // First prove the real SW oracle itself produces the fixture's expected result.
      let oracle;
      assert.doesNotThrow(() => { oracle = sw.projectQaReview(raw, EXPECTED_AGENT, item.now); }, `${vector.id}@${item.now}: real projectQaReview must not throw`);
      assert.deepEqual(oracle, item.expected, `${vector.id}@${item.now}: real R145 oracle equals fixture expected`);
      if (vector.getter) assert.equal(getterHits, 0, `${vector.id}@${item.now}: real oracle never invokes accessor getter`);

      // Then our production reader, through the exact public readWorkbenchReview path, must match
      // field-for-field. Missing key maps to legacy (no QA projection => null); archived, wrong
      // owner, malformed envelope/review/topics, accessor/custom prototype/Symbol, Proxy/throw and
      // oversized documents all fail closed to null as well.
      const actual = effectiveOf(readRaw(raw, item.now, { missing: vector.id === 'missing-key' }));
      assert.deepEqual(actual, oracle, `${vector.id}@${item.now}: R146 reader must match live projectQaReview exactly`);
      if (vector.getter) assert.equal(getterHits, 0, `${vector.id}@${item.now}: R146 descriptor-only reader never invokes accessor getter`);
      compared += 1;
    }
  }
  assert.equal(compared, 42, 'all 42 cases across 25 vectors exercised');
});

test('R146 review r145-r2 legacy oracle: all 4 canonical legacy samples match live helpers and absent-key fallback', async (t) => {
  if (!requireSw(t)) return;
  const samples = sw.fixture.legacySamples;
  assert.equal(samples.length, 4);
  assert.ok(sw.choices && typeof sw.choices.summarizePendingChoices === 'function', 'real R145 choices helper loaded');
  assert.ok(sw.qaAnswers && typeof sw.qaAnswers.summarizeQaAnswers === 'function', 'real R145 qa-answers helper loaded');
  for (const sample of samples) {
    // Real old helpers are the oracle for these frozen legacy samples.
    const choicesWaiting = sample.choicesDoc
      ? sw.choices.summarizePendingChoices(sample.choicesDoc, sample.now, EXPECTED_AGENT).count > 0
      : false;
    const qaAnswersUnread = sample.qaAnswersDoc
      ? sw.qaAnswers.summarizeQaAnswers(sample.qaAnswersDoc, EXPECTED_AGENT).unreadCount > 0
      : false;
    assert.deepEqual({ choicesWaiting, qaAnswersUnread }, sample.expected, `${sample.id}: real legacy helpers equal fixture expected`);

    // New QA key completely absent: R146 reads only these frozen legacy documents.
    const metadata = {};
    if (sample.choicesDoc) metadata[CHOICES_KEY] = sample.choicesDoc;
    if (sample.qaAnswersDoc) metadata[QA_ANSWERS_KEY] = sample.qaAnswersDoc;
    const review = readWorkbenchReview(mainAgent({ id: EXPECTED_AGENT, status: 'idle', metadata }), sample.now);
    assert.equal(review.source, 'legacy', `${sample.id}: absent new key follows legacy path`);
    assert.equal(review.alertRevision, null, `${sample.id}: legacy has no alertRevision`);
    assert.deepEqual({
      choicesWaiting: review.pendingCount > 0,
      qaAnswersUnread: review.unreadCount > 0,
    }, sample.expected, `${sample.id}: R146 legacy projection matches real fixture sample`);
    assert.equal(review.actionable, sample.expected.choicesWaiting || sample.expected.qaAnswersUnread, `${sample.id}: actionable iff either legacy source awaits`);
  }
});

test('R146 review r4 R3-02: review arithmetic, review/topics consistency and forged items fail closed', async () => {
  const validOrange = () => makeQaDoc({ updatedAt: 1_000_000, alertRevision: 3, topics: [orangeTopic('qa-1', 1_006_000, { updatedAt: 1_000_000 })] });
  const validBlue = () => makeQaDoc({ updatedAt: 1_000_000, alertRevision: 4, topics: [blueTopic('qa-1', { updatedAt: 1_000_000 })] });
  const cases = [];
  const add = (label, build) => cases.push([label, build()]);

  add('review actionableCount !== pendingCount + unreadCount', () => {
    const doc = validOrange();
    doc.review.actionableCount = 2;
    return doc;
  });
  add('review actionableCount 999 over maxReviewItems', () => {
    const doc = validOrange();
    doc.review.pendingCount = 999;
    doc.review.unreadCount = 0;
    doc.review.actionableCount = 999;
    return doc;
  });
  add('review pendingCount 999 over maxReviewItems', () => {
    const doc = validOrange();
    doc.review.pendingCount = 999;
    doc.review.actionableCount = 999;
    return doc;
  });
  add('review actionableCount !== items.length', () => {
    const doc = validOrange();
    doc.review.actionableCount = 0;
    doc.review.pendingCount = 0;
    doc.review.earliestExpiresAt = null;
    return doc;
  });
  add('review items forged topicId', () => {
    const doc = validOrange();
    doc.review.items[0].topicId = 'qa-2';
    return doc;
  });
  add('review pendingCount 0 with non-null earliestExpiresAt', () => {
    // Blue doc has pendingCount=0/unreadCount=1/actionableCount=1; earliest must stay null.
    const doc = validBlue();
    doc.review.earliestExpiresAt = 1_006_000;
    return doc;
  });
  add('review earliestExpiresAt forged later than real minimum', () => {
    const doc = makeQaDoc({
      updatedAt: 1_000_000,
      topics: [
        orangeTopic('qa-1', 1_006_000, { updatedAt: 1_000_000 }),
        orangeTopic('qa-2', 1_009_000, { updatedAt: 1_000_000 }),
      ],
    });
    doc.review.earliestExpiresAt = 1_009_000;
    return doc;
  });
  add('topics={} with forged review.items/counters claiming one pending', () => {
    const doc = validOrange();
    doc.topics = {};
    return doc;
  });
  add('real blue unread topic but review claims orange pending', () => {
    const doc = validOrange();
    doc.topics['qa-1'].awaiting = null;
    doc.topics['qa-1'].unreadAssistant = true;
    return doc;
  });
  add('real orange pending topic but review claims blue unread', () => {
    const doc = validBlue();
    doc.topics['qa-1'].awaiting = { cardIds: ['c-1'], expiresAt: 1_006_000 };
    doc.topics['qa-1'].unreadAssistant = true;
    return doc;
  });
  add('review omits a real actionable blue topic', () => {
    const doc = validOrange();
    doc.topics['qa-2'] = blueTopic('qa-2', { updatedAt: 1_000_000 });
    doc.nextSeq = 2;
    return doc;
  });
  add('review includes already-read/settled ghost item', () => {
    const doc = validBlue();
    doc.topics['qa-1'] = qaTopic({ topicId: 'qa-1', updatedAt: 1_000_000, settledAt: 1_000_000, unreadAssistant: false, awaiting: null });
    return doc;
  });

  for (const [label, doc] of cases) {
    const review = readRaw(doc, 1_000_000, { agentId: 'main' });
    assertInvalid(review, label);
    assert.equal(classifyState(withQa(mainAgent({ id: 'main' }), doc), undefined, 1_000_000), 'running', `${label}: invalid doc never elevates`);
  }
});

test('R146 review r4 R3-02/R3-03: R145 schema boundaries — legal leading-space turnIds, revision/turnCount cap and duplicate bindings', async (t) => {
  const validBearing = (over = {}) => {
    const topic = blueTopic('qa-1', {
      updatedAt: 1_000_000,
      revision: 999_999_999,
      turnCount: 999_999_999,
      turnIds: [' turn-1', 'turn-2 '],
      lastAssistantTurnId: '  turn-2  ',
      cardBindings: [
        { cardId: 'c-1', callId: ' call_1 ', turnId: ' turn-1 ', attachedAt: 1_000_000 },
        { cardId: 'c-2', callId: 'call_2', turnId: 'turn-2 ', attachedAt: 1_000_000 },
      ],
      ...over,
    });
    return makeQaDoc({ agentId: EXPECTED_AGENT, updatedAt: 1_000_000, alertRevision: 8, topics: [topic] });
  };

  // Positive: max safePosInt (999_999_999) is inclusive; leading/trailing ordinary spaces in
  // turnId/callId are legal per real qaTurnIdSchema/qaCallIdSchema. Compare with live projectQaReview.
  const positive = validBearing();
  const positiveReview = readRaw(positive, 1_000_000);
  assert.equal(positiveReview.source, 'qa-v1');
  assert.deepEqual(effectiveOf(positiveReview), {
    actionable: true, pendingCount: 0, unreadCount: 1, actionableCount: 1, earliestExpiresAt: null, alertRevision: 8,
  });
  if (requireSw(t)) {
    assert.deepEqual(effectiveOf(positiveReview), sw.projectQaReview(positive, EXPECTED_AGENT, 1_000_000));
    // Extended differential time probes: still blue, then expiry boundaries on an orange twin.
    for (const now of [999_999, 1_000_000, 1_099_999_999]) {
      assert.deepEqual(effectiveOf(readRaw(positive, now)), sw.projectQaReview(positive, EXPECTED_AGENT, now), `positive differential @${now}`);
    }
    const orange = makeQaDoc({
      agentId: EXPECTED_AGENT,
      updatedAt: 1_000_000,
      alertRevision: 9,
      topics: [orangeTopic('qa-1', 1_060_000, { updatedAt: 1_000_000, unreadAssistant: true, lastAssistantTurnId: ' turn-1 ' })],
    });
    for (const now of [1_000_000, 1_059_999, 1_060_000, 1_060_001]) {
      assert.deepEqual(effectiveOf(readRaw(orange, now)), sw.projectQaReview(orange, EXPECTED_AGENT, now), `orange expiry differential @${now}`);
    }
  }

  // Negative boundaries explicitly required to reject.
  const badRevision = validBearing();
  badRevision.topics['qa-1'].revision = 1_000_000_000;
  assertInvalid(readRaw(badRevision, 1_000_000), 'topic.revision 1_000_000_000 over maxTopicSeq');

  const badTurnCount = validBearing();
  badTurnCount.topics['qa-1'].turnCount = 1_000_000_000;
  assertInvalid(readRaw(badTurnCount, 1_000_000), 'topic.turnCount 1_000_000_000 over maxTopicSeq');

  const duplicateCard = validBearing();
  duplicateCard.topics['qa-1'].cardBindings = [
    { cardId: 'c-1', callId: 'call_1', turnId: 'turn-1', attachedAt: 1_000_000 },
    { cardId: 'c-1', callId: 'call_2', turnId: 'turn-2', attachedAt: 1_000_000 },
  ];
  assertInvalid(readRaw(duplicateCard, 1_000_000), 'duplicate cardBinding.cardId');

  const duplicateCall = validBearing();
  duplicateCall.topics['qa-1'].cardBindings = [
    { cardId: 'c-1', callId: 'call_1', turnId: 'turn-1', attachedAt: 1_000_000 },
    { cardId: 'c-2', callId: 'call_1', turnId: 'turn-2', attachedAt: 1_000_000 },
  ];
  assertInvalid(readRaw(duplicateCall, 1_000_000), 'duplicate cardBinding.callId');

  const whitespaceOnlyTurn = validBearing();
  whitespaceOnlyTurn.topics['qa-1'].turnIds = ['   '];
  assertInvalid(readRaw(whitespaceOnlyTurn, 1_000_000), 'whitespace-only turnId still illegal');

  const controlTurn = validBearing();
  controlTurn.topics['qa-1'].turnIds = ['\tlead-space-tab'];
  assertInvalid(readRaw(controlTurn, 1_000_000), 'tab/control in turnId remains illegal');

  // Stale awaiting already expired at updatedAt is inconsistent schema state.
  const expiredAwaiting = makeQaDoc({ updatedAt: 1_000_000, topics: [orangeTopic('qa-1', 1_000_000, { updatedAt: 1_000_000 })] });
  expiredAwaiting.review = { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] };
  assertInvalid(readRaw(expiredAwaiting, 1_000_000), 'awaiting.expiresAt <= document.updatedAt');
});
