import assert from 'node:assert/strict';
import test from 'node:test';
import * as reviewMod from '../server/session-workbench-review.ts';
import { classifyState } from '../server/classify.ts';
import {
  NOW,
  mainAgent,
  makeQaDoc,
  orangeTopic,
  withQa,
} from './helpers/r146-qa-fixture.mjs';

/**
 * R146 r6 R5-01 — exact self-contained RFC 8259 UTF-8 measurement without native JSON.stringify.
 *
 * r5's materialize step returned plain objects/arrays, then native JSON.stringify(cleanDoc) read an
 * inherited `*.prototype.toJSON` accessor when polluted. r6 removes every native JSON.stringify
 * call from production and measures the sanitized pure value itself. These tests cover the exact
 * escaped/UTF-8 byte arithmetic and prove non-enumerable getter pollution on Object/Array/String/
 * Number/Boolean prototypes is never executed for normal or oversized documents.
 */
const { readWorkbenchReview } = reviewMod;
const measureExactJsonUtf8Bytes = reviewMod.measureExactJsonUtf8Bytes;
const LIMIT = 64 * 1024;
const fullAgent = (over = {}) => mainAgent({ id: 'main', status: 'running', ...over });

function assertInvalid(review, label) {
  assert.equal(review.source, 'invalid', `${label}: source must fail closed`);
  assert.equal(review.alertRevision, null, `${label}: no trusted generation`);
  assert.equal(review.actionable, false, `${label}: never actionable`);
  assert.equal(review.pendingCount, 0, `${label}: zero pending`);
  assert.equal(review.unreadCount, 0, `${label}: zero unread`);
  assert.equal(review.actionableCount, 0, `${label}: zero actionable`);
  assert.equal(review.earliestExpiresAt, null, `${label}: no expiry`);
}

/**
 * Builds a structurally valid orange document whose standard JSON UTF-8 size is exactly 100628 B.
 * The title is padded with backslashes: each raw byte serializes to two JSON bytes (`\\`), so the
 * raw string budget stays around 50 KB (r5 materialize accepts it) while the actual JSON is 100628 B.
 * All native size checks happen before any prototype pollution is installed.
 */
function oversized100628EscapeTitleDoc() {
  const doc = makeQaDoc({
    updatedAt: NOW,
    alertRevision: 7,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'x' })],
  });
  const baseBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  const delta = 100_628 - baseBytes;
  assert.ok(delta > 1000);
  const asciiPad = delta % 2;
  const backslashes = (delta - asciiPad) / 2;
  doc.topics['qa-1'].title = 'x' + 'a'.repeat(asciiPad) + '\\'.repeat(backslashes);
  assert.equal(Buffer.byteLength(JSON.stringify(doc), 'utf8'), 100_628, 'oversized repro has exact native UTF-8 JSON size 100628 B');
  assert.ok(Buffer.byteLength(doc.topics['qa-1'].title, 'utf8') < LIMIT, 'raw title bytes alone stay below 64 KiB; escaping doubles them');
  return doc;
}

test('R146 r6 R5-01: measureExactJsonUtf8Bytes matches native RFC 8259 UTF-8 byte lengths for escapes, Unicode and lone surrogates', () => {
  assert.equal(typeof measureExactJsonUtf8Bytes, 'function', 'production exports the pure exact measurer');
  const values = [
    null, true, false, 0, -0, 1, -1, 42, 999_999_999, Number.MAX_SAFE_INTEGER,
    '', 'ascii', '"', '\\', '\b\f\n\r\t', '\u0000', '\u0001', '\u001f',
    '/', '\u007f', '\u0085', 'é', '中文', '😀', '😀x', '\u2028\u2029',
    '\ud800', '\udfff', '\ud800x', 'x\ud800', '\ud83d\ude00', 'a\\"\n😀\ud800\u2028',
    [], [1, 'two', true, null, [], {}], ['"\\\b\f\n\r\t\u0000\u001f', '😀', '\ud83d\ude00', '\ud800', '\udfff', '\u2028'],
    { a: 1, b: 'x' },
    { 'quote"key\\': 'value"\n\\', '😀键': ['😀', '\ud800', '\u20280000', { nested: true }] },
    { toJSON: 'a plain data string is not callable and must remain an ordinary member' },
    JSON.parse('{"__proto__":"x","a":1}'),
  ];
  for (const value of values) {
    const expected = Buffer.byteLength(JSON.stringify(value), 'utf8');
    const label = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value).slice(0, 80);
    assert.equal(measureExactJsonUtf8Bytes(value, 1_000_000), expected, `exact bytes for ${label}`);
    assert.equal(measureExactJsonUtf8Bytes(value, expected), expected, `inclusive maxBytes for ${label}`);
    if (expected > 0) {
      assert.equal(measureExactJsonUtf8Bytes(value, expected - 1), null, `maxBytes-1 stops and returns null for ${label}`);
    }
  }

  // Whole-document-like nested values: ASCII, escapes, 4-byte emoji and lone surrogate in one.
  const combined = {
    version: 1,
    title: 'a\\"b\n\u0000\u001f é中文😀\ud800\udfff\u2028/',
    list: ['😀', '\\'.repeat(100), '"'.repeat(100), '\b\f\n\r\t', '\ud83d\ude00'],
    nested: { ok: true, none: null, big: Number.MAX_SAFE_INTEGER },
  };
  const exact = Buffer.byteLength(JSON.stringify(combined), 'utf8');
  assert.equal(measureExactJsonUtf8Bytes(combined, LIMIT), exact);
  assert.equal(measureExactJsonUtf8Bytes(combined, exact), exact);
  assert.equal(measureExactJsonUtf8Bytes(combined, exact - 1), null);

  // r5 oversized repro is exactly 100628 serialized UTF-8 bytes and rejected by the measurer.
  const oversized = oversized100628EscapeTitleDoc();
  assert.equal(measureExactJsonUtf8Bytes(oversized, 1_000_000), 100_628);
  assert.equal(measureExactJsonUtf8Bytes(oversized, LIMIT), null);

  // Exact 64 KiB boundary over a real plain document (ASCII title tuning).
  const boundaryDoc = (target) => {
    const doc = makeQaDoc({ updatedAt: NOW, alertRevision: 1, topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'x' })] });
    const base = measureExactJsonUtf8Bytes(doc, 1_000_000);
    doc.topics['qa-1'].title = 'x'.repeat(1 + target - base);
    return doc;
  };
  const atLimit = boundaryDoc(LIMIT);
  assert.equal(measureExactJsonUtf8Bytes(atLimit, LIMIT), LIMIT);
  assert.equal(measureExactJsonUtf8Bytes(boundaryDoc(LIMIT + 1), LIMIT), null);
});

function assertPrototypeToJSONGetterIsNeverRead(protoName, proto) {
  const normal = makeQaDoc({
    updatedAt: NOW,
    alertRevision: 3,
    topics: [orangeTopic('qa-1', NOW + 5000, { updatedAt: NOW, title: 'normal small document' })],
  });
  const oversized = oversized100628EscapeTitleDoc();
  const normalAgent = withQa(fullAgent(), normal);
  const oversizedAgent = withQa(fullAgent(), oversized);
  assert.equal(readWorkbenchReview(normalAgent, NOW).actionable, true, 'unpolluted normal control is actionable');
  assertInvalid(readWorkbenchReview(oversizedAgent, NOW), 'unpolluted oversized control');

  let getterCalls = 0;
  const previous = Object.getOwnPropertyDescriptor(proto, 'toJSON');
  Object.defineProperty(proto, 'toJSON', {
    configurable: true,
    enumerable: false,
    get() {
      getterCalls += 1;
      return () => 'ok';
    },
  });
  try {
    // Oversized first: Object.prototype pollution used to fold the whole cleanDoc to "ok" (4 B).
    const overReview = readWorkbenchReview(oversizedAgent, NOW);
    assertInvalid(overReview, `${protoName} pollution oversized 100628B`);
    assert.equal(getterCalls, 0, `${protoName}: oversized read must not touch inherited toJSON getter`);
    assert.equal(classifyState(oversizedAgent, undefined, NOW), 'running', `${protoName}: oversized never elevates`);
    assert.equal(getterCalls, 0, `${protoName}: classifyState also stays getter-free`);

    // Normal document still projects correctly with zero prototype getter side effects.
    const normalReview = readWorkbenchReview(normalAgent, NOW);
    assert.equal(getterCalls, 0, `${protoName}: normal read must not touch inherited toJSON getter`);
    assert.equal(normalReview.source, 'qa-v1');
    assert.equal(normalReview.alertRevision, 3);
    assert.equal(normalReview.actionable, true);
    assert.equal(normalReview.pendingCount, 1);
    assert.equal(normalReview.earliestExpiresAt, NOW + 5000);
    assert.equal(classifyState(normalAgent, undefined, NOW), 'waiting');
    assert.equal(getterCalls, 0, `${protoName}: normal classifyState also stays getter-free`);
  } finally {
    if (previous) Object.defineProperty(proto, 'toJSON', previous);
    else delete proto.toJSON;
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(proto, 'toJSON'), previous, `${protoName}: prototype restored`);
}

test('R146 review r6 R5-01: Object.prototype.toJSON non-enumerable getter is never invoked; normal doc projects and 100628B oversized doc stays invalid', () => {
  assertPrototypeToJSONGetterIsNeverRead('Object', Object.prototype);
});

test('R146 review r6 R5-01: Array.prototype.toJSON non-enumerable getter is never invoked; normal doc projects and 100628B oversized doc stays invalid', () => {
  assertPrototypeToJSONGetterIsNeverRead('Array', Array.prototype);
});

test('R146 review r6 R5-01: String.prototype.toJSON non-enumerable getter is never invoked; normal doc projects and 100628B oversized doc stays invalid', () => {
  assertPrototypeToJSONGetterIsNeverRead('String', String.prototype);
});

test('R146 review r6 R5-01: Number.prototype.toJSON non-enumerable getter is never invoked; normal doc projects and 100628B oversized doc stays invalid', () => {
  assertPrototypeToJSONGetterIsNeverRead('Number', Number.prototype);
});

test('R146 review r6 R5-01: Boolean.prototype.toJSON non-enumerable getter is never invoked; normal doc projects and 100628B oversized doc stays invalid', () => {
  assertPrototypeToJSONGetterIsNeverRead('Boolean', Boolean.prototype);
});
