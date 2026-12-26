import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as pending from '../server/pending-choices.ts';
import * as classify from '../server/classify.ts';

/**
 * R143 r2 (242-IR-r143-rev): exact zod@4.6.7 parity for the four defects found on r1 d2c17096.
 *
 * D1  String min/max count Unicode code points (not UTF-16 units) across all 17 string fields.
 * D2  `cards` mirrors z.record(z.string(), storedChoiceCardSchema): only plain objects; enumerable
 *     symbol keys reject the whole record; own enumerable "__proto__" is skipped before its value
 *     is read/validated (never counted, never makes an otherwise valid document fail).
 * D3  Every strict object reads its declared fields first and then rejects any unknown own or
 *     inherited enumerable string key via for...in (including getter/Proxy-injected keys and
 *     Object.prototype pollution).
 * D4  Every array is snapshotted once (one length read, one read per index, frozen plain copy);
 *     validation consumes only that snapshot, closing stateful-Proxy length TOCTOU bypasses.
 *
 * Every counterexample is checked against a fresh document instance for the real
 * session-workbench v0.7.4 shared/choices.ts (which imports the real zod@4.6.7) because hostile
 * getters/proxies are stateful and cannot be reused across engines.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = 1_000_000;
const ZERO = { count: 0, earliestExpiresAt: null };
const EMOJI = "\u{1F600}";
const SW_ROOT = process.env.SESSION_WORKBENCH_ROOT
  ? resolve(process.env.SESSION_WORKBENCH_ROOT)
  : resolve(HERE, '../../session-workbench');
const SW_CHOICES_FILE = join(SW_ROOT, 'shared', 'choices.ts');
const SW_ZOD_PACKAGE = join(SW_ROOT, 'node_modules', 'zod', 'package.json');
const sw = existsSync(SW_CHOICES_FILE) ? await import(pathToFileURL(SW_CHOICES_FILE).href) : null;

function requireSw(t) {
  if (!sw) {
    t.skip(`session-workbench shared/choices.ts unavailable at ${SW_CHOICES_FILE}; set SESSION_WORKBENCH_ROOT to enable live zod@4.6.7 oracle`);
    return false;
  }
  return true;
}

function makeCard(over = {}) {
  return {
    cardId: 'c1',
    inputKey: 'k1',
    title: 'Confirm plan',
    mode: 'multi',
    allowNote: false,
    groups: [],
    items: [{ id: 'a', label: 'A' }],
    actions: [{ id: 'ok', label: 'OK', submitsSelections: true }],
    createdAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    submission: null,
    resolved: null,
    ...over,
  };
}

function makeDoc(cards = [makeCard()], over = {}) {
  const list = cards.map((card, index) => ({ ...card, cardId: card.cardId ?? `c${index + 1}` }));
  return {
    version: 1,
    agentId: 'main',
    nextSeq: list.length + 1,
    archivedAt: null,
    updatedAt: NOW,
    cards: Object.fromEntries(list.map((card) => [card.cardId, card])),
    ...over,
  };
}

/** Keep the raw card object (prototype/getter/Proxy traps intact) instead of cloning it. */
function makeDocRaw(cards, over = {}) {
  const entries = cards.map((card, index) => [card.cardId ?? `c${index + 1}`, card]);
  return {
    version: 1,
    agentId: 'main',
    nextSeq: entries.length + 1,
    archivedAt: null,
    updatedAt: NOW,
    cards: Object.fromEntries(entries),
    ...over,
  };
}

function makeAgent(id, docValue) {
  return { id, title: id || 'Agent', status: 'running', labels: {}, metadata: { 'session-workbench-choices': docValue } };
}

/** Real session-workbench schema + summarizePendingChoices on a fresh document instance. */
function swOracle(make) {
  let ok = false;
  let threw = null;
  try {
    ok = sw.choicesDocSchema.safeParse(make()).success;
  } catch (error) {
    threw = String(error?.message ?? error);
  }
  let summary = { count: -1, earliestExpiresAt: null };
  try {
    summary = sw.summarizePendingChoices(make(), NOW);
  } catch (error) {
    threw = threw ?? String(error?.message ?? error);
  }
  return { ok, count: summary.count, earliestExpiresAt: summary.earliestExpiresAt, threw };
}

/** Assert the reporter's pure helper agrees with the live authoritative oracle. */
function assertIrMatchesSw(label, make) {
  const expected = swOracle(make);
  assert.equal(expected.threw, null, `${label}: live oracle must not throw (${expected.threw})`);
  const actual = pending.summarizePendingChoices(make(), NOW);
  assert.equal(actual.count, expected.count, `${label}: count drift vs live zod@4.6.7 oracle`);
  assert.equal(actual.earliestExpiresAt, expected.earliestExpiresAt, `${label}: earliestExpiresAt drift vs live oracle`);
  return expected;
}

/** Every reporter entry point must fail closed to zero / non-waiting for the same fresh input. */
function assertIrFailClosedEverywhere(label, make, ownerId = 'main') {
  assert.deepEqual(pending.summarizePendingChoices(make(), NOW), ZERO, `${label}: pure summarize must fail closed`);
  assert.deepEqual(pending.summarizePendingChoices(make(), NOW, ownerId), ZERO, `${label}: owned summarize must fail closed`);
  assert.deepEqual(pending.pendingChoicesSummary(makeAgent(ownerId, make()), NOW), ZERO, `${label}: pendingChoicesSummary must fail closed`);
  assert.equal(pending.hasPendingUserChoices(makeAgent(ownerId, make()), NOW), false, `${label}: hasPendingUserChoices must be false`);
  assert.equal(classify.classifyState(makeAgent(ownerId, make()), undefined, NOW), 'running', `${label}: classifyState must not enter waiting`);
}

// ---------------------------------------------------------------------------------------------
// D1. Unicode code point length across all 17 bounded string fields
// ---------------------------------------------------------------------------------------------

function docWithSubmitted(submissionOver) {
  return makeDoc([
    makeCard({
      cardId: 'target-submitted',
      submission: { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, ...submissionOver },
    }),
    makeCard({ cardId: 'active-sibling', expiresAt: NOW + 7000 }),
  ]);
}

function docWithResolved(resolvedOver) {
  return makeDoc([
    makeCard({ cardId: 'target-resolved', resolved: { at: NOW - 1, reason: 'withdrawn', ...resolvedOver } }),
    makeCard({ cardId: 'active-sibling', expiresAt: NOW + 7000 }),
  ]);
}

const D1_FIELDS = [
  { name: 'doc.agentId max 256', max: 256, make: (n) => makeDoc([makeCard()], { agentId: EMOJI.repeat(n) }) },
  { name: 'group.label trimmed max 80', max: 80, make: (n) => makeDoc([makeCard({ groups: [{ id: 'g1', label: ` ${EMOJI.repeat(n)} ` }] })]) },
  { name: 'item.label trimmed max 160', max: 160, make: (n) => makeDoc([makeCard({ items: [{ id: 'a', label: ` ${EMOJI.repeat(n)} ` }] })]) },
  { name: 'item.description max 300', max: 300, make: (n) => makeDoc([makeCard({ items: [{ id: 'a', label: 'A', description: EMOJI.repeat(n) }] })]) },
  { name: 'item.detail max 600', max: 600, make: (n) => makeDoc([makeCard({ items: [{ id: 'a', label: 'A', detail: EMOJI.repeat(n) }] })]) },
  { name: 'action.label trimmed max 40', max: 40, make: (n) => makeDoc([makeCard({ actions: [{ id: 'ok', label: ` ${EMOJI.repeat(n)} ` }] })]) },
  { name: 'card.cardId max 64', max: 64, make: (n) => makeDoc([makeCard({ cardId: EMOJI.repeat(n) })]) },
  { name: 'card.inputKey max 8000', max: 8000, make: (n) => makeDoc([makeCard({ inputKey: EMOJI.repeat(n) })]) },
  { name: 'card.title max 120', max: 120, make: (n) => makeDoc([makeCard({ title: EMOJI.repeat(n) })]) },
  { name: 'card.hint max 300', max: 300, make: (n) => makeDoc([makeCard({ hint: EMOJI.repeat(n) })]) },
  { name: 'card.detail max 2000', max: 2000, make: (n) => makeDoc([makeCard({ detail: EMOJI.repeat(n) })]) },
  { name: 'card.notePlaceholder max 200', max: 200, make: (n) => makeDoc([makeCard({ notePlaceholder: EMOJI.repeat(n) })]) },
  { name: 'submission.action max 32', max: 32, make: (n) => docWithSubmitted({ action: EMOJI.repeat(n) }) },
  { name: 'submission.selectedIds[] max 32', max: 32, make: (n) => docWithSubmitted({ selectedIds: [EMOJI.repeat(n)] }) },
  { name: 'submission.note max 4000', max: 4000, make: (n) => docWithSubmitted({ note: EMOJI.repeat(n) }) },
  { name: 'submission.messageId max 256', max: 256, make: (n) => docWithSubmitted({ messageId: EMOJI.repeat(n) }) },
  { name: 'resolved.note max 300', max: 300, make: (n) => docWithResolved({ note: EMOJI.repeat(n) }) },
];

test('R143 r2 D1: all 17 bounded string fields accept emoji at the Unicode code point max and reject max+1', (t) => {
  if (!requireSw(t)) return;
  assert.equal(JSON.parse(readFileSync(SW_ZOD_PACKAGE, 'utf8')).version, '4.6.7', 'live oracle must use zod@4.6.7');
  assert.equal(D1_FIELDS.length, 17, 'must cover every z.string().max() field in shared/choices.ts');
  for (const field of D1_FIELDS) {
    const { name, max, make } = field;
    // At the code point max the authoritative schema accepts and the active card is still counted.
    const atMax = assertIrMatchesSw(`${name} at max`, () => make(max));
    assert.equal(atMax.ok, true, `${name}: zod must accept exactly ${max} emoji code points`);
    assert.equal(atMax.count, 1, `${name}: active card at max must be counted`);
    const docAtMax = make(max);
    assert.deepEqual(
      pending.pendingChoicesSummary(makeAgent(docAtMax.agentId, docAtMax), NOW),
      { count: 1, earliestExpiresAt: atMax.earliestExpiresAt },
      `${name}: agent-scoped summary must accept code point max`,
    );
    assert.equal(pending.hasPendingUserChoices(makeAgent(docAtMax.agentId, make(max)), NOW), true, `${name}: hasPendingUserChoices at max`);
    // One code point over the max rejects the whole document.
    const overMax = assertIrMatchesSw(`${name} at max+1`, () => make(max + 1));
    assert.equal(overMax.ok, false, `${name}: zod must reject ${max + 1} emoji code points`);
    assert.equal(overMax.count, 0, `${name}: max+1 yields zero`);
    assert.deepEqual(pending.summarizePendingChoices(make(max + 1), NOW), ZERO, `${name}: reporter must reject max+1`);
  }
});

test('R143 r2 D1: code point counting treats surrogate pairs as one, lone surrogates as one and combining/ZWJ sequences by code point', (t) => {
  if (!requireSw(t)) return;
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; // 5 Unicode code points, 8 UTF-16 units
  const cases = [
    { label: '120 lone high surrogates = 120 code points', title: '\uD800'.repeat(120), ok: true },
    { label: '121 lone high surrogates = 121 code points', title: '\uD800'.repeat(121), ok: false },
    { label: '60 astral emoji pairs + 60 lone high surrogates = 120 code points (180 units)', title: `${EMOJI.repeat(60)}${'\uD800'.repeat(60)}`, ok: true },
    { label: '61 astral emoji = 61 code points (122 UTF-16 units)', title: EMOJI.repeat(61), ok: true },
    { label: '121 astral emoji = 121 code points (242 UTF-16 units)', title: EMOJI.repeat(121), ok: false },
    { label: '60 e+combining sequences = 120 code points', title: 'e\u0301'.repeat(60), ok: true },
    { label: '61 e+combining sequences = 122 code points', title: 'e\u0301'.repeat(61), ok: false },
    { label: '24 ZWJ families = 120 code points (192 units)', title: family.repeat(24), ok: true },
    { label: '24 ZWJ families + a = 121 code points', title: `${family.repeat(24)}a`, ok: false },
    { label: 'ZWJ family repeated 17 + a = 86 code points (137 units)', title: `${family.repeat(17)}a`, ok: true },
  ];
  for (const entry of cases) {
    const expected = assertIrMatchesSw(entry.label, () => makeDoc([makeCard({ title: entry.title })]));
    assert.equal(expected.ok, entry.ok, `${entry.label}: zod acceptance`);
    assert.equal(expected.count, entry.ok ? 1 : 0, `${entry.label}: zod count`);
    if (!entry.ok) assert.deepEqual(pending.summarizePendingChoices(makeDoc([makeCard({ title: entry.title })]), NOW), ZERO, entry.label);
  }
});

// ---------------------------------------------------------------------------------------------
// D2. cards record mirrors z.record(z.string(), storedChoiceCardSchema)
// ---------------------------------------------------------------------------------------------

test('R143 r2 D2: cards record rejects Date/Map/Set/RegExp/class/array/TypedArray non-plain objects and accepts plain records', (t) => {
  if (!requireSw(t)) return;
  const nonPlainFactories = [
    ['Date instance', () => Object.assign(new Date(0), { c1: makeCard() })],
    ['Map instance', () => Object.assign(new Map(), { c1: makeCard() })],
    ['Set instance', () => Object.assign(new Set(), { c1: makeCard() })],
    ['RegExp instance', () => Object.assign(/x/, { c1: makeCard() })],
    ['class instance', () => new (class CardsRecord { constructor() { this.c1 = makeCard(); } })()],
    ['Array', () => Object.assign([], { c1: makeCard() })],
    ['Uint8Array', () => Object.defineProperty(new Uint8Array(2), 'c1', { value: makeCard(), enumerable: true, configurable: true, writable: true })],
    ['Int32Array', () => Object.defineProperty(new Int32Array(2), 'c1', { value: makeCard(), enumerable: true, configurable: true, writable: true })],
    ['Node Buffer', () => Object.defineProperty(Buffer.from([1, 2]), 'c1', { value: makeCard(), enumerable: true, configurable: true, writable: true })],
    ['function object', () => Object.assign(function cardsRecord() {}, { c1: makeCard() })],
  ];
  for (const [name, makeCards] of nonPlainFactories) {
    const make = () => makeDoc([], { cards: makeCards() });
    const oracle = swOracle(make);
    assert.equal(oracle.ok, false, `${name}: z.record must reject non-plain cards`);
    assert.equal(oracle.count, 0, `${name}: authority returns zero`);
    assertIrFailClosedEverywhere(`D2 non-plain cards ${name}`, make);
  }
  // Plain records: null prototype and ordinary plain objects remain valid.
  const nullProto = () => {
    const cards = Object.create(null);
    cards.c1 = makeCard();
    return makeDoc([], { cards });
  };
  const nullProtoOracle = assertIrMatchesSw('null-prototype cards', nullProto);
  assert.equal(nullProtoOracle.ok, true);
  assert.equal(nullProtoOracle.count, 1);
  const inheritedIgnored = () => {
    const cards = Object.create({ inheritedCard: makeCard({ cardId: 'inherited' }) });
    cards.c1 = makeCard();
    return makeDoc([], { cards });
  };
  const inheritedOracle = assertIrMatchesSw('plain cards with inherited property ignored', inheritedIgnored);
  assert.equal(inheritedOracle.ok, true);
  assert.equal(inheritedOracle.count, 1, 'record iteration is own-key only; inherited card is not counted');
  // Plain object with own "constructor" holding a valid card is still a plain record per zod util.isPlainObject.
  const ownConstructorCard = () => makeDoc([], { cards: { constructor: makeCard({ cardId: 'constructor' }), c1: makeCard() } });
  const constructorOracle = assertIrMatchesSw('own constructor valid card + c1', ownConstructorCard);
  assert.equal(constructorOracle.ok, true);
  assert.equal(constructorOracle.count, 2, 'own enumerable constructor key is a normal record key when its value is a valid card');
});

test('R143 r2 D2: cards record rejects enumerable symbol keys and mirrors zod __proto__ skip semantics exactly', (t) => {
  if (!requireSw(t)) return;
  const symbolPositive = [];
  const symbolExplodes = Symbol('must-not-read');
  symbolPositive.push(['enumerable symbol key with valid card rejects whole record', () => {
    const cards = { c1: makeCard() };
    cards[Symbol('extra')] = makeCard({ cardId: 'symbol-card' });
    return makeDoc([], { cards });
  }, false, 0]);
  symbolPositive.push(['enumerable symbol accessor is rejected before its getter is invoked', () => {
    const cards = { c1: makeCard() };
    Object.defineProperty(cards, symbolExplodes, { enumerable: true, configurable: true, get() { throw new Error('symbol value must not be read'); } });
    return makeDoc([], { cards });
  }, false, 0]);
  symbolPositive.push(['non-enumerable symbol key is ignored like zod', () => {
    const cards = { c1: makeCard() };
    Object.defineProperty(cards, Symbol('hidden'), { value: makeCard({ cardId: 'hidden-symbol-card' }), enumerable: false });
    return makeDoc([], { cards });
  }, true, 1]);
  symbolPositive.push(['JSON.parse own enumerable __proto__ valid card only is skipped and not counted', () =>
    makeDoc([], { cards: JSON.parse(`{"__proto__":${JSON.stringify(makeCard({ cardId: 'proto-card' }))}}`) }), true, 0]);
  symbolPositive.push(['own enumerable __proto__ invalid card only is skipped without validation error', () =>
    makeDoc([], { cards: JSON.parse('{"__proto__":{"title":""}}') }), true, 0]);
  symbolPositive.push(['own enumerable __proto__ valid card is not counted beside a valid real card', () =>
    makeDoc([], { cards: JSON.parse(`{"__proto__":${JSON.stringify(makeCard({ cardId: 'proto-card' }))},"c1":${JSON.stringify(makeCard())}}`) }), true, 1]);
  symbolPositive.push(['own enumerable __proto__ invalid card is skipped beside a valid real card', () =>
    makeDoc([], { cards: JSON.parse(`{"__proto__":{"title":""},"c1":${JSON.stringify(makeCard())}}`) }), true, 1]);
  symbolPositive.push(['own enumerable __proto__ accessor is skipped before read beside a valid real card', () => {
    const cards = { c1: makeCard() };
    Object.defineProperty(cards, '__proto__', { enumerable: true, configurable: true, get() { throw new Error('__proto__ value must not be read'); } });
    return makeDoc([], { cards });
  }, true, 1]);
  symbolPositive.push(['own non-enumerable hidden string key is not validated or counted', () => {
    const cards = { c1: makeCard() };
    Object.defineProperty(cards, 'hidden', { value: makeCard({ cardId: 'hidden-string-card' }), enumerable: false });
    return makeDoc([], { cards });
  }, true, 1]);

  for (const [label, make, expectedOk, expectedCount] of symbolPositive) {
    const oracle = swOracle(make);
    assert.equal(oracle.ok, expectedOk, `${label}: zod safeParse success`);
    assert.equal(oracle.count, expectedCount, `${label}: zod summarize count`);
    const actual = pending.summarizePendingChoices(make(), NOW);
    assert.equal(actual.count, oracle.count, `${label}: reporter count parity`);
    if (expectedOk && expectedCount > 0) {
      assert.equal(actual.earliestExpiresAt, oracle.earliestExpiresAt, `${label}: earliest parity`);
      const doc = make();
      assert.equal(pending.pendingChoicesSummary(makeAgent('main', doc), NOW).count, expectedCount, `${label}: agent-scoped parity`);
    } else if (!expectedOk) {
      assertIrFailClosedEverywhere(label, make);
    } else {
      assert.deepEqual(actual, ZERO, `${label}: zero count and null earliest`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// D3. Strict object unknown-key check via for...in after reading known fields
// ---------------------------------------------------------------------------------------------

test('R143 r2 D3: inherited unknown enumerable keys on every strict object and Object.prototype pollution fail closed', (t) => {
  if (!requireSw(t)) return;
  const withInherited = (base, extra) => Object.assign(Object.create({ [extra]: 1 }), base);
  const factories = [
    ['doc inherited unknown', () => withInherited(makeDoc([makeCard()]), 'docInheritedExtra')],
    ['card inherited unknown', () => makeDocRaw([withInherited(makeCard(), 'cardInheritedExtra')])],
    ['group inherited unknown', () => makeDoc([makeCard({ groups: [withInherited({ id: 'g1', label: 'G' }, 'groupInheritedExtra')] })])],
    ['item inherited unknown', () => makeDoc([makeCard({ items: [withInherited({ id: 'a', label: 'A' }, 'itemInheritedExtra')] })])],
    ['action inherited unknown', () => makeDoc([makeCard({ actions: [withInherited({ id: 'ok', label: 'OK' }, 'actionInheritedExtra')] })])],
    ['submission inherited unknown', () => makeDoc([
      makeCard({ cardId: 'submitted', submission: withInherited({ action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }, 'submissionInheritedExtra') }),
      makeCard({ cardId: 'active-sibling', expiresAt: NOW + 7000 }),
    ])],
    ['resolved inherited unknown', () => makeDoc([
      makeCard({ cardId: 'resolved', resolved: withInherited({ at: NOW - 1, reason: 'withdrawn' }, 'resolvedInheritedExtra') }),
      makeCard({ cardId: 'active-sibling', expiresAt: NOW + 7000 }),
    ])],
    ['doc inherited enumerable __proto__ key', () => {
      const proto = {};
      Object.defineProperty(proto, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
      return Object.assign(Object.create(proto), makeDoc([makeCard()]));
    }],
    ['item inherited enumerable __proto__ key', () => {
      const proto = {};
      Object.defineProperty(proto, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
      const item = Object.assign(Object.create(proto), { id: 'a', label: 'A' });
      return makeDoc([makeCard({ items: [item] })]);
    }],
  ];
  for (const [label, make] of factories) {
    const oracle = swOracle(make);
    assert.equal(oracle.ok, false, `${label}: zod strict object must reject inherited unknown key`);
    assert.equal(oracle.count, 0, `${label}: authority returns zero`);
    assertIrFailClosedEverywhere(`D3 ${label}`, make);
  }
  // Enumerable Object.prototype pollution is seen by for...in on every strict object.
  Object.defineProperty(Object.prototype, 'r143R2PollutedEnumerable', { value: 1, enumerable: true, configurable: true, writable: true });
  try {
    const make = () => makeDoc([makeCard()]);
    const oracle = swOracle(make);
    assert.equal(oracle.ok, false, 'Object.prototype pollution: zod strict object must reject');
    assert.equal(oracle.count, 0, 'Object.prototype pollution: authority returns zero');
    assertIrFailClosedEverywhere('D3 Object.prototype enumerable pollution', make);
  } finally {
    delete Object.prototype.r143R2PollutedEnumerable;
  }
  // Cleanup restores normal behavior for both engines.
  const clean = assertIrMatchesSw('after Object.prototype cleanup', () => makeDoc([makeCard()]));
  assert.equal(clean.ok, true);
  assert.equal(clean.count, 1);
});

test('R143 r2 D3: unknown keys injected by getters or Proxy traps while known fields are read fail closed', (t) => {
  if (!requireSw(t)) return;
  const injectOwn = (target, key) => {
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      Object.defineProperty(target, key, { value: 1, enumerable: true, configurable: true, writable: true });
    }
  };
  const factories = [
    ['doc.version getter injects unknown key', () => {
      const doc = makeDoc([makeCard()]);
      Object.defineProperty(doc, 'version', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByDocGetter'); return 1; } });
      return doc;
    }],
    ['doc.cards getter injects unknown key', () => {
      const doc = makeDoc([makeCard()]);
      const cards = doc.cards;
      Object.defineProperty(doc, 'cards', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByCardsGetter'); return cards; } });
      return doc;
    }],
    ['card.title getter injects unknown key on card', () => {
      const card = makeCard();
      Object.defineProperty(card, 'title', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByCardGetter'); return 'Confirm plan'; } });
      return makeDocRaw([card]);
    }],
    ['group.label getter injects unknown key', () => {
      const group = { id: 'g1', label: 'G' };
      Object.defineProperty(group, 'label', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByGroupGetter'); return 'G'; } });
      return makeDoc([makeCard({ groups: [group] })]);
    }],
    ['item.label getter injects unknown key', () => {
      const item = { id: 'a', label: 'A' };
      Object.defineProperty(item, 'label', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByItemGetter'); return 'A'; } });
      return makeDoc([makeCard({ items: [item] })]);
    }],
    ['action.label getter injects unknown key', () => {
      const action = { id: 'ok', label: 'OK' };
      Object.defineProperty(action, 'label', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByActionGetter'); return 'OK'; } });
      return makeDoc([makeCard({ actions: [action] })]);
    }],
    ['submission.action getter injects unknown key', () => {
      const submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false };
      Object.defineProperty(submission, 'action', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedBySubmissionGetter'); return 'ok'; } });
      return makeDoc([
        makeCard({ cardId: 'submitted', submission }),
        makeCard({ cardId: 'active-sibling', expiresAt: NOW + 7000 }),
      ]);
    }],
    ['resolved.reason getter injects unknown key', () => {
      const resolved = { at: NOW - 1, reason: 'withdrawn' };
      Object.defineProperty(resolved, 'reason', { enumerable: true, configurable: true, get() { injectOwn(this, 'injectedByResolvedGetter'); return 'withdrawn'; } });
      return makeDoc([
        makeCard({ cardId: 'resolved', resolved }),
        makeCard({ cardId: 'active-sibling', expiresAt: NOW + 7000 }),
      ]);
    }],
    ['nested item.label getter injects unknown key on the parent card', () => {
      const card = makeCard();
      const item = { id: 'a', label: 'A' };
      Object.defineProperty(item, 'label', { enumerable: true, configurable: true, get() { injectOwn(card, 'injectedByNestedItemGetter'); return 'A'; } });
      card.items = [item];
      return makeDocRaw([card]);
    }],
    ['doc Proxy get trap on version injects unknown key', () => {
      const target = makeDoc([makeCard()]);
      return new Proxy(target, { get(t, prop, receiver) { if (prop === 'version') injectOwn(t, 'injectedByDocProxy'); return Reflect.get(t, prop, receiver); } });
    }],
    ['card Proxy get trap on title injects unknown key', () => {
      const target = makeCard();
      const proxy = new Proxy(target, { get(t, prop, receiver) { if (prop === 'title') injectOwn(t, 'injectedByCardProxy'); return Reflect.get(t, prop, receiver); } });
      return makeDocRaw([proxy]);
    }],
    ['item Proxy get trap on label injects unknown key', () => {
      const target = { id: 'a', label: 'A' };
      const proxy = new Proxy(target, { get(t, prop, receiver) { if (prop === 'label') injectOwn(t, 'injectedByItemProxy'); return Reflect.get(t, prop, receiver); } });
      return makeDoc([makeCard({ items: [proxy] })]);
    }],
  ];
  for (const [label, make] of factories) {
    const oracle = swOracle(make);
    assert.equal(oracle.ok, false, `${label}: zod strict for...in must see the injected unknown key`);
    assert.equal(oracle.count, 0, `${label}: authority returns zero`);
    assertIrFailClosedEverywhere(`D3 ${label}`, make);
  }
});

// ---------------------------------------------------------------------------------------------
// D4. Single safe snapshot for every array (length read once, indices copied once)
// ---------------------------------------------------------------------------------------------

function statefulProxyArray(target, sequence) {
  const state = { lengthReads: 0, indexReads: 0 };
  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === 'length') {
        const value = typeof sequence === 'function' ? sequence(state.lengthReads) : sequence[Math.min(state.lengthReads, sequence.length - 1)];
        state.lengthReads += 1;
        return value;
      }
      if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) state.indexReads += 1;
      return Reflect.get(t, prop, receiver);
    },
  });
  return { proxy, state };
}

test('R143 r2 D4: stateful Proxy arrays for items/groups/actions/selectedIds cannot hide invalid elements and fail closed', (t) => {
  if (!requireSw(t)) return;
  const cases = [
    ['items', (proxy) => makeDoc([makeCard({ items: proxy })]), [null], [1, 0, 1]],
    ['groups', (proxy) => makeDoc([makeCard({ groups: proxy })]), [null], [1, 0, 1]],
    ['actions', (proxy) => makeDoc([makeCard({ actions: proxy })]), [null], [1, 0]],
    ['selectedIds', (proxy) => makeDoc([
      makeCard({ cardId: 'valid-sibling', expiresAt: NOW + 7000 }),
      makeCard({ cardId: 'submitted', submission: { action: 'ok', selectedIds: proxy, messageId: 'm1', submittedAt: NOW - 1, sendFailed: false } }),
    ]), [123], [1, 0, 1]],
  ];
  for (const [name, build, target, sequence] of cases) {
    const make = () => build(statefulProxyArray(target, sequence).proxy);
    const oracle = swOracle(make);
    assert.equal(oracle.ok, false, `${name}: zod rejects the stateful proxy fixture`);
    assert.equal(oracle.count, 0, `${name}: authority returns zero`);
    assertIrFailClosedEverywhere(`D4 stateful ${name}`, make);
  }
  // Stable valid proxies still work, and the reporter reads each array length exactly once.
  const stableCases = [
    ['items', (proxy) => makeDoc([makeCard({ items: proxy })]), [{ id: 'a', label: 'A' }]],
    ['groups', (proxy) => makeDoc([makeCard({ groups: proxy })]), [{ id: 'g1', label: 'G' }]],
    ['actions', (proxy) => makeDoc([makeCard({ actions: proxy })]), [{ id: 'ok', label: 'OK' }]],
    ['selectedIds', (proxy) => makeDoc([
      makeCard({ cardId: 'valid-sibling', expiresAt: NOW + 7000 }),
      makeCard({ cardId: 'submitted', submission: { action: 'ok', selectedIds: proxy, messageId: 'm1', submittedAt: NOW - 1, sendFailed: false } }),
    ]), ['a']],
  ];
  for (const [name, build, target] of stableCases) {
    const oracle = swOracle(() => build(statefulProxyArray(target, () => target.length).proxy));
    assert.equal(oracle.ok, true, `${name}: zod accepts stable proxy array`);
    assert.equal(oracle.count, 1, `${name}: stable proxy yields one active card`);
    const { proxy, state } = statefulProxyArray(target, () => target.length);
    const doc = build(proxy);
    const actual = pending.summarizePendingChoices(doc, NOW);
    assert.deepEqual(actual, { count: 1, earliestExpiresAt: oracle.earliestExpiresAt }, `${name}: stable proxy snapshot remains valid`);
    assert.equal(state.lengthReads, 1, `${name}: array length must be read exactly once into the immutable snapshot`);
    assert.equal(state.indexReads, target.length, `${name}: each array index must be copied exactly once`);
  }
  // Invalid/lying length values fail closed without attempting unbounded copies.
  for (const badLength of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    const make = () => {
      const { proxy } = statefulProxyArray([null], () => badLength);
      return makeDoc([makeCard({ items: proxy })]);
    };
    assertIrFailClosedEverywhere(`D4 items invalid length ${String(badLength)}`, make);
  }
});
