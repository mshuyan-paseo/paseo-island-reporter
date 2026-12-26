import assert from 'node:assert/strict';
import test from 'node:test';
import { readWorkbenchReview } from '../server/session-workbench-review.ts';
import { classifyState } from '../server/classify.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';
import {
  CHOICES_KEY,
  NOW,
  QA_ANSWERS_KEY,
  QA_KEY,
  blueTopic,
  clone,
  legacyAnswersDoc,
  legacyChoicesDoc,
  mainAgent,
  makeQaDoc,
  orangeTopic,
  withMeta,
  withQa,
} from './helpers/r146-qa-fixture.mjs';

/**
 * R146 r5 R4-01 — 64 KiB UTF-8 document byte budget.
 *
 * Real R145 `assertQaDocSize` rejects a written document whose JSON UTF-8 byte length exceeds
 * QA_LIMITS.maxMetadataBytes (64 * 1024 = 65536). The read-only consumer must fail closed on such
 * documents too: never elevate, never fall back to legacy, and pending QA alerts must revoke.
 * The size is measured only over a descriptor-read, accessor/Proxy-free detached copy; raw docs
 * are never passed to JSON.stringify (so malicious getters/toJSON execute zero times).
 */
const LIMIT = 64 * 1024;

const fullAgent = (over = {}) => withFullSnapshot(mainAgent({ id: 'main', status: 'running', ...over }));
const utf8Bytes = (plainJsonValue) => Buffer.byteLength(JSON.stringify(plainJsonValue), 'utf8');

function assertSizeInvalid(review, label) {
  assert.equal(review.source, 'invalid', `${label}: oversized/invalid document fails closed`);
  assert.equal(review.alertRevision, null, `${label}: no trusted generation`);
  assert.equal(review.actionable, false, `${label}: never actionable`);
  assert.equal(review.pendingCount, 0, `${label}: zero pending`);
  assert.equal(review.unreadCount, 0, `${label}: zero unread`);
  assert.equal(review.actionableCount, 0, `${label}: zero actionable`);
  assert.equal(review.earliestExpiresAt, null, `${label}: no expiry`);
}

test('R146 review r5 R4-01: 64 legal unique cardBindings with 254-code-point callIds exceed 64 KiB UTF-8 and are rejected', async () => {
  const callIdFor = (index) => '😀'.repeat(253) + String.fromCodePoint(0x1f601 + index);
  const cardBindings = Array.from({ length: 64 }, (_, index) => ({
    cardId: `c-${index + 1}`,
    callId: callIdFor(index),
    turnId: `turn-${index + 1}`,
    attachedAt: NOW,
  }));
  assert.equal([...cardBindings[0].callId].length, 254, 'callId is legal at 254 <= 256 code points');
  assert.equal(new Set(cardBindings.map((binding) => binding.cardId)).size, 64);
  assert.equal(new Set(cardBindings.map((binding) => binding.callId)).size, 64);
  const doc = makeQaDoc({
    updatedAt: NOW,
    alertRevision: 5,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'Large', cardBindings })],
  });
  const bytes = utf8Bytes(doc);
  assert.equal(bytes, 70058, '64 bindings × 254 four-byte code points produces the 70058-byte oversized repro');
  assert.ok(bytes > LIMIT);
  const agent = withQa(fullAgent(), doc);
  const review = readWorkbenchReview(agent, NOW);
  assertSizeInvalid(review, '64 huge callId bindings');
  assert.equal(classifyState(agent, undefined, NOW), 'running', 'oversized pending document never elevates waiting');
});

test('R146 review r5 R4-01: a 70k title document exceeds 64 KiB, fails closed and never falls back to legacy', async () => {
  const oversized = makeQaDoc({
    updatedAt: NOW,
    alertRevision: 7,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'T'.repeat(70_000) })],
  });
  assert.ok(utf8Bytes(oversized) > 70_000);
  assert.ok(utf8Bytes(oversized) > LIMIT);
  // Both legacy documents are actionable/waiting on their own: an absent key would use them.
  const agent = withMeta(fullAgent(), {
    [QA_KEY]: oversized,
    [CHOICES_KEY]: legacyChoicesDoc(),
    [QA_ANSWERS_KEY]: legacyAnswersDoc(),
  });
  assert.equal(classifyState(fullAgent({ metadata: { [CHOICES_KEY]: legacyChoicesDoc(), [QA_ANSWERS_KEY]: legacyAnswersDoc() } }), undefined, NOW), 'waiting', 'legacy control would elevate if consulted');
  const review = readWorkbenchReview(agent, NOW);
  assertSizeInvalid(review, '70k title with actionable legacy residue');
  assert.equal(review.archived, false);
  assert.equal(classifyState(agent, undefined, NOW), 'running', 'oversized authoritative QA key suppresses legacy fallback and never waits');
});

test('R146 review r5 R4-01: exact 65536-byte UTF-8 document is accepted while 65537 bytes is rejected', async () => {
  const sizedDoc = (targetBytes) => {
    const doc = makeQaDoc({
      updatedAt: NOW,
      alertRevision: 11,
      topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'x' })],
    });
    const base = utf8Bytes(doc);
    const extra = targetBytes - base;
    assert.ok(extra > 1, 'base document smaller than target boundary');
    doc.topics['qa-1'].title = 'x'.repeat(1 + extra);
    assert.equal(utf8Bytes(doc), targetBytes, 'ASCII title padding tunes the exact UTF-8 byte length');
    return doc;
  };

  const exact = sizedDoc(LIMIT);
  const exactAgent = withQa(fullAgent(), exact);
  const accepted = readWorkbenchReview(exactAgent, NOW);
  assert.equal(accepted.source, 'qa-v1', '=== 65536 bytes is within the inclusive R145 limit');
  assert.equal(accepted.alertRevision, 11);
  assert.equal(accepted.actionable, true);
  assert.equal(accepted.pendingCount, 1);
  assert.equal(accepted.unreadCount, 0);
  assert.equal(accepted.earliestExpiresAt, NOW + 5000);
  assert.equal(classifyState(exactAgent, undefined, NOW), 'waiting');

  const over = sizedDoc(LIMIT + 1);
  const overAgent = withQa(fullAgent(), over);
  const rejected = readWorkbenchReview(overAgent, NOW);
  assertSizeInvalid(rejected, '65537 bytes');
  assert.equal(classifyState(overAgent, undefined, NOW), 'running', 'one byte over limit never elevates');
});

test('R146 review r5 R4-01: malicious oversized getters/toJSON are never executed and fail closed', async () => {
  // Accessor on a validated topic field returning an oversized payload.
  let titleGetterCalls = 0;
  const accessorDoc = makeQaDoc({
    updatedAt: NOW,
    alertRevision: 4,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'original' })],
  });
  Object.defineProperty(accessorDoc.topics['qa-1'], 'title', {
    enumerable: true,
    configurable: true,
    get() {
      titleGetterCalls += 1;
      return 'G'.repeat(70_000);
    },
  });
  const accessorAgent = withQa(fullAgent(), accessorDoc);
  assertSizeInvalid(readWorkbenchReview(accessorAgent, NOW), 'title getter');
  assert.equal(titleGetterCalls, 0, 'descriptor-only validation never invokes the title getter');
  assert.equal(classifyState(accessorAgent, undefined, NOW), 'running');

  // JSON.stringify(raw) would invoke an own toJSON getter even when non-enumerable; our guard
  // must reject the hidden own key via Reflect.ownKeys and never execute it.
  let toJSONGetterCalls = 0;
  const toJSONDoc = clone(makeQaDoc({
    updatedAt: NOW,
    alertRevision: 4,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'T'.repeat(70_000) })],
  }));
  Object.defineProperty(toJSONDoc, 'toJSON', {
    enumerable: false,
    configurable: true,
    get() {
      toJSONGetterCalls += 1;
      return () => 'x'.repeat(70_000);
    },
  });
  const toJSONAgent = withQa(fullAgent(), toJSONDoc);
  assertSizeInvalid(readWorkbenchReview(toJSONAgent, NOW), 'toJSON getter on oversized doc');
  assert.equal(toJSONGetterCalls, 0, 'raw document is never passed to JSON.stringify');
  assert.equal(classifyState(toJSONAgent, undefined, NOW), 'running');

  // Getter on an array element (a binding callId) must likewise never execute.
  let bindingGetterCalls = 0;
  const bindingDoc = makeQaDoc({
    updatedAt: NOW,
    alertRevision: 4,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'normal' })],
  });
  bindingDoc.topics['qa-1'].cardBindings = [{ cardId: 'c-1', callId: 'call_1', turnId: 'turn-1', attachedAt: NOW }];
  Object.defineProperty(bindingDoc.topics['qa-1'].cardBindings[0], 'callId', {
    enumerable: true,
    configurable: true,
    get() {
      bindingGetterCalls += 1;
      return '😀'.repeat(254);
    },
  });
  assertSizeInvalid(readWorkbenchReview(withQa(fullAgent(), bindingDoc), NOW), 'binding getter');
  assert.equal(bindingGetterCalls, 0, 'descriptor-only array/object reads never invoke binding getter');

  // Sanity: ordinary blue unread review without oversized fields still elevates normally.
  const normal = makeQaDoc({ updatedAt: NOW, alertRevision: 4, topics: [blueTopic('qa-1', { updatedAt: NOW })] });
  assert.equal(readWorkbenchReview(withQa(fullAgent(), normal), NOW).actionable, true);
});
