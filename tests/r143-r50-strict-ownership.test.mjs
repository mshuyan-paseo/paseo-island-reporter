import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as pending from '../server/pending-choices.ts';
import * as classify from '../server/classify.ts';
import * as reporterMod from '../server/reporter.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

/**
 * R143 (2026-12-26): strict R50 ownership + whole-document schema alignment with
 * session-workbench v0.7.4 shared/choices.ts.
 *
 * The pre-fix reporter scan was permissive: it projected any object that merely looked like a
 * choices document. These tests pin the authoritative contract: version/ownership/whole-doc and
 * nested card validation (fail-closed for the entire document when any card is malformed), the
 * narrow legacy compatibility surface (v0.4.1 card without `resolved`, old submission without
 * `delivery`, defaulted `mode`/`allowNote`), strict expiry boundaries, and hostile input defense.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CHOICES_KEY = 'session-workbench-choices';
const NOW = 1_000_000;
const ZERO = { count: 0, earliestExpiresAt: null };
const SW_ROOT = process.env.SESSION_WORKBENCH_ROOT
  ? resolve(process.env.SESSION_WORKBENCH_ROOT)
  : resolve(HERE, '../../session-workbench');
const SW_CHOICES_FILE = join(SW_ROOT, 'shared', 'choices.ts');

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

function makeAgent(id = 'main', docValue, over = {}) {
  const base = { id, title: id || 'Agent', status: 'running', labels: {}, ...over };
  if (docValue !== undefined) {
    base.metadata = { ...(over.metadata ?? {}), [CHOICES_KEY]: docValue };
  }
  return base;
}

function makeSubmission(over = {}) {
  return { action: 'ok', selectedIds: ['a'], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, ...over };
}

function makeResolved(reason = 'withdrawn', over = {}) {
  return { at: NOW - 1, reason, ...over };
}

/** Whole-document mutations that must invalidate the complete document. */
const DOC_MUTATIONS = [
  ['missing version', (doc) => { delete doc.version; }],
  ['version literal 2', (doc) => { doc.version = 2; }],
  ['version string "1"', (doc) => { doc.version = '1'; }],
  ['version null', (doc) => { doc.version = null; }],
  ['missing agentId', (doc) => { delete doc.agentId; }],
  ['agentId empty string', (doc) => { doc.agentId = ''; }],
  ['agentId 257 chars', (doc) => { doc.agentId = 'a'.repeat(257); }],
  ['agentId non-string', (doc) => { doc.agentId = 7; }],
  ['missing nextSeq', (doc) => { delete doc.nextSeq; }],
  ['nextSeq zero', (doc) => { doc.nextSeq = 0; }],
  ['nextSeq negative', (doc) => { doc.nextSeq = -1; }],
  ['nextSeq fractional', (doc) => { doc.nextSeq = 1.5; }],
  ['nextSeq above safe integer', (doc) => { doc.nextSeq = Number.MAX_SAFE_INTEGER + 1; }],
  ['nextSeq string', (doc) => { doc.nextSeq = '1'; }],
  ['missing archivedAt', (doc) => { delete doc.archivedAt; }],
  ['archivedAt undefined', (doc) => { doc.archivedAt = undefined; }],
  ['archivedAt negative', (doc) => { doc.archivedAt = -1; }],
  ['archivedAt fractional', (doc) => { doc.archivedAt = 1.5; }],
  ['missing updatedAt', (doc) => { delete doc.updatedAt; }],
  ['updatedAt undefined', (doc) => { doc.updatedAt = undefined; }],
  ['updatedAt negative', (doc) => { doc.updatedAt = -1; }],
  ['updatedAt fractional', (doc) => { doc.updatedAt = NOW + 0.5; }],
  ['updatedAt non-finite', (doc) => { doc.updatedAt = Number.NaN; }],
  ['updatedAt string', (doc) => { doc.updatedAt = String(NOW); }],
  ['updatedAt above safe integer', (doc) => { doc.updatedAt = Number.MAX_SAFE_INTEGER + 1; }],
  ['missing cards', (doc) => { delete doc.cards; }],
  ['cards null', (doc) => { doc.cards = null; }],
  ['cards array', (doc) => { doc.cards = []; }],
  ['cards string', (doc) => { doc.cards = 'cards'; }],
  ['extra unknown top-level key', (doc) => { doc.extra = true; }],
  ['extra undefined top-level key', (doc) => { doc.extra = undefined; }],
  ['minimal legacy doc without version/agentId/nextSeq/updatedAt', (doc) => {
    delete doc.version;
    delete doc.agentId;
    delete doc.nextSeq;
    delete doc.updatedAt;
  }],
];

/** Nested/card mutations: a single bad card invalidates the whole document, including valid siblings. */
const CARD_MUTATIONS = [
  ['cardId missing', (c) => { delete c.cardId; }],
  ['cardId empty', (c) => { c.cardId = ''; }],
  ['cardId 65 chars', (c) => { c.cardId = 'x'.repeat(65); }],
  ['inputKey missing', (c) => { delete c.inputKey; }],
  ['inputKey empty', (c) => { c.inputKey = ''; }],
  ['inputKey 8001 chars', (c) => { c.inputKey = 'x'.repeat(8001); }],
  ['title missing', (c) => { delete c.title; }],
  ['title empty', (c) => { c.title = ''; }],
  ['title 121 chars', (c) => { c.title = 'x'.repeat(121); }],
  ['mode unknown', (c) => { c.mode = 'checkbox'; }],
  ['mode null', (c) => { c.mode = null; }],
  ['allowNote null', (c) => { c.allowNote = null; }],
  ['allowNote non-boolean', (c) => { c.allowNote = 'false'; }],
  ['noteRequired null', (c) => { c.noteRequired = null; }],
  ['hint null', (c) => { c.hint = null; }],
  ['hint 301 chars', (c) => { c.hint = 'x'.repeat(301); }],
  ['detail null', (c) => { c.detail = null; }],
  ['detail 2001 chars', (c) => { c.detail = 'x'.repeat(2001); }],
  ['notePlaceholder null', (c) => { c.notePlaceholder = null; }],
  ['notePlaceholder 201 chars', (c) => { c.notePlaceholder = 'x'.repeat(201); }],
  ['groups missing', (c) => { delete c.groups; }],
  ['groups null', (c) => { c.groups = null; }],
  ['groups non-array', (c) => { c.groups = {}; }],
  ['groups 9 entries', (c) => { c.groups = Array.from({ length: 9 }, (_, i) => ({ id: `g${i}`, label: 'G' })); }],
  ['group id invalid uppercase', (c) => { c.groups = [{ id: 'G1', label: 'G' }]; }],
  ['group label blank', (c) => { c.groups = [{ id: 'g1', label: '   ' }]; }],
  ['group label 81 chars', (c) => { c.groups = [{ id: 'g1', label: 'x'.repeat(81) }]; }],
  ['group unknown key', (c) => { c.groups = [{ id: 'g1', label: 'G', extra: 1 }]; }],
  ['items missing', (c) => { delete c.items; }],
  ['items null', (c) => { c.items = null; }],
  ['items non-array', (c) => { c.items = {}; }],
  ['items 51 entries', (c) => { c.items = Array.from({ length: 51 }, (_, i) => ({ id: `i${i}`, label: 'I' })); }],
  ['items sparse hole', (c) => { c.items = new Array(1); }],
  ['item id uppercase', (c) => { c.items = [{ id: 'A', label: 'A' }]; }],
  ['item id 33 chars', (c) => { c.items = [{ id: 'a'.repeat(33), label: 'A' }]; }],
  ['item label blank', (c) => { c.items = [{ id: 'a', label: '   ' }]; }],
  ['item label trimmed 161 chars', (c) => { c.items = [{ id: 'a', label: 'x'.repeat(161) }]; }],
  ['item description null', (c) => { c.items = [{ id: 'a', label: 'A', description: null }]; }],
  ['item description 301 chars', (c) => { c.items = [{ id: 'a', label: 'A', description: 'x'.repeat(301) }]; }],
  ['item recommended non-boolean', (c) => { c.items = [{ id: 'a', label: 'A', recommended: 'yes' }]; }],
  ['item detail null', (c) => { c.items = [{ id: 'a', label: 'A', detail: null }]; }],
  ['item detail 601 chars', (c) => { c.items = [{ id: 'a', label: 'A', detail: 'x'.repeat(601) }]; }],
  ['item groupId invalid', (c) => { c.items = [{ id: 'a', label: 'A', groupId: 'Bad' }]; }],
  ['item defaultChecked null', (c) => { c.items = [{ id: 'a', label: 'A', defaultChecked: null }]; }],
  ['item unknown key', (c) => { c.items = [{ id: 'a', label: 'A', extra: 1 }]; }],
  ['actions missing', (c) => { delete c.actions; }],
  ['actions null', (c) => { c.actions = null; }],
  ['actions non-array', (c) => { c.actions = {}; }],
  ['actions empty', (c) => { c.actions = []; }],
  ['actions 5 entries', (c) => { c.actions = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: 'A' })); }],
  ['actions sparse hole', (c) => { c.actions = new Array(1); }],
  ['action id starts with digit', (c) => { c.actions = [{ id: '1ok', label: 'OK' }]; }],
  ['action id contains hyphen', (c) => { c.actions = [{ id: 'o-k', label: 'OK' }]; }],
  ['action id 33 chars', (c) => { c.actions = [{ id: 'a'.repeat(33), label: 'OK' }]; }],
  ['action label blank', (c) => { c.actions = [{ id: 'ok', label: '   ' }]; }],
  ['action label 41 chars', (c) => { c.actions = [{ id: 'ok', label: 'x'.repeat(41) }]; }],
  ['action kind unknown', (c) => { c.actions = [{ id: 'ok', label: 'OK', kind: 'urgent' }]; }],
  ['action kind null', (c) => { c.actions = [{ id: 'ok', label: 'OK', kind: null }]; }],
  ['action submitsSelections null', (c) => { c.actions = [{ id: 'ok', label: 'OK', submitsSelections: null }]; }],
  ['action unknown key', (c) => { c.actions = [{ id: 'ok', label: 'OK', extra: 1 }]; }],
  ['createdAt missing', (c) => { delete c.createdAt; }],
  ['createdAt negative', (c) => { c.createdAt = -1; }],
  ['createdAt fractional', (c) => { c.createdAt = NOW - 0.5; }],
  ['createdAt non-finite', (c) => { c.createdAt = Number.POSITIVE_INFINITY; }],
  ['createdAt string', (c) => { c.createdAt = String(NOW - 1000); }],
  ['createdAt above safe integer', (c) => { c.createdAt = Number.MAX_SAFE_INTEGER + 1; }],
  ['expiresAt missing', (c) => { delete c.expiresAt; }],
  ['expiresAt negative', (c) => { c.expiresAt = -1; }],
  ['expiresAt fractional', (c) => { c.expiresAt = NOW + 5000.5; }],
  ['expiresAt NaN', (c) => { c.expiresAt = Number.NaN; }],
  ['expiresAt Infinity', (c) => { c.expiresAt = Number.POSITIVE_INFINITY; }],
  ['expiresAt string', (c) => { c.expiresAt = String(NOW + 5000); }],
  ['expiresAt above safe integer', (c) => { c.expiresAt = Number.MAX_SAFE_INTEGER + 1; }],
  ['submission missing', (c) => { delete c.submission; }],
  ['submission undefined', (c) => { c.submission = undefined; }],
  ['submission false', (c) => { c.submission = false; }],
  ['submission missing action', (c) => { c.submission = { selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission action empty', (c) => { c.submission = { action: '', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission action 33 chars', (c) => { c.submission = { action: 'x'.repeat(33), selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission selectedIds missing', (c) => { c.submission = { action: 'ok', messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission selectedIds non-array', (c) => { c.submission = { action: 'ok', selectedIds: 'a', messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission selectedIds 51 entries', (c) => { c.submission = { action: 'ok', selectedIds: Array.from({ length: 51 }, () => 'a'), messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission selectedIds sparse hole', (c) => { c.submission = { action: 'ok', selectedIds: new Array(1), messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission selectedIds empty string entry', (c) => { c.submission = { action: 'ok', selectedIds: [''], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission selectedIds 33 chars entry', (c) => { c.submission = { action: 'ok', selectedIds: ['a'.repeat(33)], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission note empty', (c) => { c.submission = { action: 'ok', selectedIds: [], note: '', messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission note 4001 chars', (c) => { c.submission = { action: 'ok', selectedIds: [], note: 'x'.repeat(4001), messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission note null', (c) => { c.submission = { action: 'ok', selectedIds: [], note: null, messageId: 'm1', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission messageId missing', (c) => { c.submission = { action: 'ok', selectedIds: [], submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission messageId empty', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: '', submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission messageId 257 chars', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'x'.repeat(257), submittedAt: NOW - 1, sendFailed: false }; }],
  ['submission submittedAt negative', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: -1, sendFailed: false }; }],
  ['submission submittedAt fractional', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1.5, sendFailed: false }; }],
  ['submission sendFailed missing', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1 }; }],
  ['submission sendFailed non-boolean', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: 0 }; }],
  ['submission delivery unknown', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, delivery: 'bogus' }; }],
  ['submission delivery pending with sendFailed true', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: true, delivery: 'pending' }; }],
  ['submission delivery sent with sendFailed true', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: true, delivery: 'sent' }; }],
  ['submission delivery failed with sendFailed false', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, delivery: 'failed' }; }],
  ['submission delivery null', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, delivery: null }; }],
  ['submission unknown key', (c) => { c.submission = { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, extra: 1 }; }],
  ['resolved number zero', (c) => { c.resolved = 0; }],
  ['resolved missing at', (c) => { c.resolved = { reason: 'withdrawn' }; }],
  ['resolved negative at', (c) => { c.resolved = { at: -1, reason: 'withdrawn' }; }],
  ['resolved fractional at', (c) => { c.resolved = { at: NOW - 1.5, reason: 'withdrawn' }; }],
  ['resolved unknown reason', (c) => { c.resolved = { at: NOW - 1, reason: 'other' }; }],
  ['resolved reason null', (c) => { c.resolved = { at: NOW - 1, reason: null }; }],
  ['resolved note empty', (c) => { c.resolved = { at: NOW - 1, reason: 'withdrawn', note: '' }; }],
  ['resolved note 301 chars', (c) => { c.resolved = { at: NOW - 1, reason: 'withdrawn', note: 'x'.repeat(301) }; }],
  ['resolved unknown key', (c) => { c.resolved = { at: NOW - 1, reason: 'withdrawn', extra: 1 }; }],
  ['unknown card key', (c) => { c.extra = true; }],
];

/** Valid documents exercising every legacy compatibility and inclusive boundary. */
function validBoundaryDocs() {
  const legacyCard = makeCard({ cardId: 'legacy-active' });
  delete legacyCard.resolved;
  delete legacyCard.mode;
  delete legacyCard.allowNote;
  const legacySubmitted = makeCard({
    cardId: 'legacy-submitted',
    submission: { action: 'ok', selectedIds: [], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false },
  });
  delete legacySubmitted.resolved;
  const legacyFailed = makeCard({
    cardId: 'legacy-failed',
    submission: { action: 'ok', selectedIds: [], messageId: 'm2', submittedAt: NOW - 1, sendFailed: true },
  });
  const legacyResolved = makeCard({ cardId: 'legacy-resolved', resolved: { at: NOW - 1, reason: 'answered_in_chat' } });
  const capped = makeCard({
    cardId: 'x'.repeat(64),
    inputKey: 'k'.repeat(8000),
    title: 'T'.repeat(120),
    hint: 'h'.repeat(300),
    detail: '   ',
    mode: 'single',
    allowNote: true,
    notePlaceholder: 'p'.repeat(200),
    noteRequired: false,
    groups: Array.from({ length: 8 }, (_, i) => ({ id: `g${i}`, label: ` ${'G'.repeat(80)} ` })),
    items: Array.from({ length: 50 }, (_, i) => ({
      id: i === 0 ? 'a'.repeat(32) : `i${i}`,
      label: ` ${'I'.repeat(160)} `,
      description: 'd'.repeat(300),
      recommended: true,
      detail: '  ',
      ...(i === 0 ? { groupId: 'g0' } : {}),
      defaultChecked: i === 0,
    })),
    actions: [
      { id: 'a'.repeat(32), label: ` ${'A'.repeat(40)} `, kind: 'danger', submitsSelections: false },
      { id: 'secondary', label: 'Secondary', kind: 'secondary' },
      { id: 'tertiary', label: 'Tertiary' },
      { id: 'quaternary', label: 'Quaternary', submitsSelections: true },
    ],
    createdAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
    submission: null,
    resolved: null,
  });
  const expired = makeCard({ cardId: 'expired', expiresAt: 0 });
  const negativeZero = makeCard({ cardId: 'neg-zero', expiresAt: -0 });
  return [
    ['valid base active card', makeDoc([makeCard()])],
    ['valid two active cards earliest min', makeDoc([
      makeCard({ cardId: 'c1', expiresAt: NOW + 5000 }),
      makeCard({ cardId: 'c2', expiresAt: NOW + 3000 }),
    ])],
    ['valid legacy active/submitted/failed/resolved cards', makeDoc([legacyCard, legacySubmitted, legacyFailed, legacyResolved])],
    ['valid inclusive boundary card and document maxima', makeDoc([capped], { agentId: 'a'.repeat(256), nextSeq: Number.MAX_SAFE_INTEGER, updatedAt: Number.MAX_SAFE_INTEGER })],
    ['valid expired cards only', makeDoc([expired, negativeZero])],
    ['valid empty cards record', makeDoc([], { cards: {} })],
    ['valid archived doc with future card', makeDoc([makeCard()], { archivedAt: 0 })],
    ['valid submission with delivery pending', makeDoc([makeCard({ submission: makeSubmission({ delivery: 'pending' }) })])],
    ['valid submission with delivery sent', makeDoc([makeCard({ submission: makeSubmission({ delivery: 'sent' }) })])],
    ['valid submission with delivery failed and sendFailed true', makeDoc([makeCard({ submission: makeSubmission({ sendFailed: true, delivery: 'failed' }) })])],
    ['valid resolved note max', makeDoc([makeCard({ resolved: makeResolved('superseded', { note: 'n'.repeat(300) }) })])],
  ];
}

function corpusCases() {
  const cases = validBoundaryDocs();
  for (const [name, mutate] of DOC_MUTATIONS) {
    const doc = makeDoc([makeCard()]);
    mutate(doc);
    cases.push([`doc mutation: ${name}`, doc]);
  }
  for (const [name, mutate] of CARD_MUTATIONS) {
    const doc = makeDoc([makeCard()]);
    const bad = makeCard({ cardId: 'bad', expiresAt: NOW + 9000 });
    mutate(bad);
    doc.cards.bad = bad;
    cases.push([`card mutation with valid sibling: ${name}`, doc]);
  }
  return cases;
}

// --- Positive anchors: valid documents still light the island --------------------------------

test('R143 positive: valid strict v1 active cards still count, report earliest expiry and light waiting', () => {
  const doc = makeDoc([
    makeCard({ cardId: 'c1', expiresAt: NOW + 5000 }),
    makeCard({ cardId: 'c2', expiresAt: NOW + 8000 }),
    makeCard({ cardId: 'c3', expiresAt: NOW + 9000, submission: makeSubmission() }),
    makeCard({ cardId: 'c4', expiresAt: NOW + 9000, resolved: makeResolved('withdrawn') }),
    makeCard({ cardId: 'c5', expiresAt: NOW }),
  ]);
  assert.deepEqual(pending.summarizePendingChoices(doc, NOW), { count: 2, earliestExpiresAt: NOW + 5000 });
  assert.deepEqual(pending.summarizePendingChoices(doc, NOW, 'main'), { count: 2, earliestExpiresAt: NOW + 5000 });
  assert.deepEqual(pending.pendingChoicesSummary(makeAgent('main', doc), NOW), { count: 2, earliestExpiresAt: NOW + 5000 });
  assert.equal(pending.hasPendingUserChoices(makeAgent('main', doc), NOW), true);
  assert.equal(classify.classifyState(makeAgent('main', doc), undefined, NOW), 'waiting');
  // The same helpers remain re-exported through classify.
  assert.equal(typeof classify.pendingChoicesSummary, 'function');
  assert.deepEqual(classify.summarizePendingChoices(doc, NOW, 'main'), { count: 2, earliestExpiresAt: NOW + 5000 });
});

test('R143 positive: null-prototype records accepted by the authoritative zod object schemas remain valid', () => {
  const cards = Object.create(null);
  const card = makeCard();
  cards.c1 = card;
  const doc = Object.assign(Object.create(null), {
    version: 1,
    agentId: 'main',
    nextSeq: 2,
    archivedAt: null,
    updatedAt: NOW,
    cards,
  });
  assert.deepEqual(pending.summarizePendingChoices(doc, NOW, 'main'), { count: 1, earliestExpiresAt: NOW + 60_000 });
  assert.deepEqual(pending.pendingChoicesSummary(makeAgent('main', doc), NOW), { count: 1, earliestExpiresAt: NOW + 60_000 });
});

// --- Ownership ---------------------------------------------------------------------------------

test('R143 ownership: a valid document copied from another session is ignored for the current agent', () => {
  const foreign = makeDoc([makeCard()], { agentId: 'other-session' });
  const current = makeAgent('main', foreign);
  // Pure helper stays owner-agnostic without the optional third argument, and validates when given one.
  assert.deepEqual(pending.summarizePendingChoices(foreign, NOW), { count: 1, earliestExpiresAt: NOW + 60_000 });
  assert.deepEqual(pending.summarizePendingChoices(foreign, NOW, 'other-session'), { count: 1, earliestExpiresAt: NOW + 60_000 });
  assert.deepEqual(pending.summarizePendingChoices(foreign, NOW, 'main'), ZERO);
  // Agent-scoped helpers always bind to the current agent.id.
  assert.deepEqual(pending.pendingChoicesSummary(current, NOW), ZERO);
  assert.equal(pending.hasPendingUserChoices(current, NOW), false);
  assert.equal(classify.classifyState(current, undefined, NOW), 'running');
  assert.equal(classify.classifyState(makeAgent('main', foreign, { status: 'idle', requiresAttention: true, attentionReason: 'finished' }), undefined, NOW), 'completed');
  // The actual owner still sees its own card.
  assert.deepEqual(pending.pendingChoicesSummary(makeAgent('other-session', foreign), NOW), { count: 1, earliestExpiresAt: NOW + 60_000 });
  assert.equal(classify.classifyState(makeAgent('other-session', foreign), undefined, NOW), 'waiting');
});

test('R143 ownership: missing, empty or non-string owners fail closed while omitted third argument stays backward compatible', () => {
  const doc = makeDoc([makeCard()], { agentId: 'main' });
  assert.deepEqual(pending.summarizePendingChoices(doc, NOW), { count: 1, earliestExpiresAt: NOW + 60_000 });
  assert.deepEqual(pending.summarizePendingChoices(doc, NOW, undefined), { count: 1, earliestExpiresAt: NOW + 60_000 });
  for (const expected of ['', null, 0, false, {}, [], 'other']) {
    assert.deepEqual(pending.summarizePendingChoices(doc, NOW, expected), ZERO, `expectedAgentId=${String(expected)} must not match`);
  }
  for (const id of [undefined, null, '', 42, {}, []]) {
    const agent = { title: 'Missing owner', status: 'running', labels: {}, metadata: { [CHOICES_KEY]: doc } };
    if (id !== undefined) agent.id = id;
    assert.deepEqual(pending.pendingChoicesSummary(agent, NOW), ZERO, `agent.id=${String(id)} must fail closed`);
    assert.equal(pending.hasPendingUserChoices(agent, NOW), false);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running');
  }
});

// --- Whole-document strict schema ---------------------------------------------------------------

test('R143 strict doc: malformed or legacy-incomplete whole documents fail closed even with an active-looking card', () => {
  for (const [name, mutate] of DOC_MUTATIONS) {
    const doc = makeDoc([makeCard()]);
    mutate(doc);
    assert.deepEqual(pending.summarizePendingChoices(doc, NOW), ZERO, `summarize must reject doc mutation: ${name}`);
    assert.deepEqual(pending.summarizePendingChoices(doc, NOW, 'main'), ZERO, `owned summarize must reject doc mutation: ${name}`);
    const agent = makeAgent('main', doc);
    assert.deepEqual(pending.pendingChoicesSummary(agent, NOW), ZERO, `pendingChoicesSummary must reject doc mutation: ${name}`);
    assert.equal(pending.hasPendingUserChoices(agent, NOW), false, `hasPendingUserChoices must reject doc mutation: ${name}`);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', `classifyState must not glow for doc mutation: ${name}`);
  }
});

test('R143 strict cards: one malformed card anywhere fails the whole document closed, including valid active siblings', () => {
  for (const [name, mutate] of CARD_MUTATIONS) {
    const doc = makeDoc([makeCard({ cardId: 'valid-sibling', expiresAt: NOW + 4000 })]);
    const bad = makeCard({ cardId: 'bad', expiresAt: NOW + 9000 });
    mutate(bad);
    doc.cards.bad = bad;
    assert.equal(doc.cards['valid-sibling'].expiresAt, NOW + 4000);
    assert.deepEqual(pending.summarizePendingChoices(doc, NOW), ZERO, `summarize must reject whole doc: ${name}`);
    assert.deepEqual(pending.summarizePendingChoices(doc, NOW, 'main'), ZERO, `owned summarize must reject whole doc: ${name}`);
    const agent = makeAgent('main', doc);
    assert.deepEqual(pending.pendingChoicesSummary(agent, NOW), ZERO, `pendingChoicesSummary must reject whole doc: ${name}`);
    assert.equal(pending.hasPendingUserChoices(agent, NOW), false, `hasPendingUserChoices must reject whole doc: ${name}`);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running', `classifyState must not glow for invalid card: ${name}`);
  }
});

test('R143 legacy boundary: complete v1 docs with v0.4.1 cards and old submissions remain accepted with strict defaults', () => {
  const legacyActive = makeCard({ cardId: 'legacy', expiresAt: NOW + 7000 });
  delete legacyActive.resolved; // v0.4.1 cards carried no `resolved`
  delete legacyActive.mode; // defaulted to "multi"
  delete legacyActive.allowNote; // defaulted to false
  const legacySubmitted = makeCard({
    cardId: 'legacy-submitted',
    submission: { action: 'ok', selectedIds: [], messageId: 'legacy-m', submittedAt: 0, sendFailed: true },
  });
  delete legacySubmitted.resolved; // old submission lacks `delivery`
  delete legacySubmitted.mode;
  delete legacySubmitted.allowNote;
  const doc = makeDoc([legacyActive, legacySubmitted]);
  assert.deepEqual(pending.summarizePendingChoices(doc, NOW, 'main'), { count: 1, earliestExpiresAt: NOW + 7000 });
  assert.equal(classify.classifyState(makeAgent('main', doc), undefined, NOW), 'waiting');
  // Legacy compatibility does not relax the document envelope: the old minimal doc is rejected.
  const minimalLegacyDoc = { archivedAt: null, cards: { c1: makeCard() } };
  assert.deepEqual(pending.summarizePendingChoices(minimalLegacyDoc, NOW), ZERO);
  assert.deepEqual(pending.pendingChoicesSummary(makeAgent('main', minimalLegacyDoc), NOW), ZERO);
  assert.equal(pending.hasPendingUserChoices(makeAgent('main', minimalLegacyDoc), NOW), false);
});

// --- Expiry and numeric boundaries -------------------------------------------------------------

test('R143 expiry: strict expiresAt > now boundary, archived docs and safe-integer/fractional timestamps', () => {
  // expiresAt === now is expired; now + 1 is still awaiting.
  const edge = makeDoc([
    makeCard({ cardId: 'c1', expiresAt: NOW + 1 }),
    makeCard({ cardId: 'c2', expiresAt: NOW }),
    makeCard({ cardId: 'c3', expiresAt: NOW - 1 }),
  ]);
  assert.deepEqual(pending.summarizePendingChoices(edge, NOW), { count: 1, earliestExpiresAt: NOW + 1 });
  assert.deepEqual(pending.summarizePendingChoices(edge, NOW + 1), ZERO);
  assert.equal(classify.classifyState(makeAgent('main', edge), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(makeAgent('main', edge), undefined, NOW + 1), 'running');
  // Archived document never counts, even when all cards are valid and unexpired.
  assert.deepEqual(pending.summarizePendingChoices(makeDoc([makeCard()], { archivedAt: NOW }), NOW), ZERO);
  // Valid maximum safe integer is awaiting and is returned verbatim as the earliest expiry.
  const maxDoc = makeDoc([makeCard({ expiresAt: Number.MAX_SAFE_INTEGER })]);
  assert.deepEqual(pending.summarizePendingChoices(maxDoc, NOW, 'main'), { count: 1, earliestExpiresAt: Number.MAX_SAFE_INTEGER });
  // Fractional/unsafe timestamps are outside z.number().int() and invalidate the whole document.
  for (const badTimestamp of [
    { expiresAt: NOW + 5000.5 },
    { expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { expiresAt: -1 },
    { expiresAt: Number.NaN },
    { expiresAt: Number.POSITIVE_INFINITY },
    { createdAt: NOW - 0.5 },
    { createdAt: Number.MAX_SAFE_INTEGER + 1 },
    { createdAt: -1 },
  ]) {
    const badCard = makeCard({ cardId: 'bad-timestamp', ...badTimestamp });
    const docWithBad = makeDoc([makeCard({ cardId: 'valid-active', expiresAt: NOW + 9000 })]);
    docWithBad.cards['bad-timestamp'] = badCard;
    assert.deepEqual(pending.summarizePendingChoices(docWithBad, NOW), ZERO, `invalid timestamp must fail whole document: ${JSON.stringify(badTimestamp)}`);
    assert.deepEqual(pending.pendingChoicesSummary(makeAgent('main', docWithBad), NOW), ZERO);
    assert.equal(pending.hasPendingUserChoices(makeAgent('main', docWithBad), NOW), false);
    assert.equal(classify.classifyState(makeAgent('main', docWithBad), undefined, NOW), 'running');
  }
  // A non-finite clock can never satisfy expiresAt > now.
  assert.deepEqual(pending.summarizePendingChoices(makeDoc(), Number.NaN), ZERO);
  assert.deepEqual(pending.summarizePendingChoices(makeDoc(), Number.POSITIVE_INFINITY), ZERO);
});

// --- Hostile input defense ---------------------------------------------------------------------

function assertHostileFailsClosed(label, rawDoc, agent = makeAgent('main', rawDoc)) {
  for (const [name, fn] of [
    ['summarize', () => pending.summarizePendingChoices(rawDoc, NOW)],
    ['summarize owned', () => pending.summarizePendingChoices(rawDoc, NOW, 'main')],
    ['pendingChoicesSummary', () => pending.pendingChoicesSummary(agent, NOW)],
    ['hasPendingUserChoices', () => pending.hasPendingUserChoices(agent, NOW)],
    ['classifyState', () => classify.classifyState(agent, undefined, NOW)],
  ]) {
    let result;
    assert.doesNotThrow(() => { result = fn(); }, `${label}: ${name} must not throw`);
    if (name === 'hasPendingUserChoices') assert.equal(result, false, `${label}: ${name}`);
    else if (name === 'classifyState') assert.equal(result, 'running', `${label}: ${name}`);
    else assert.deepEqual(result, ZERO, `${label}: ${name}`);
  }
}

test('R143 hostile: throwing getters and proxies fail closed to zero without escaping', () => {
  // Attach the hostile card after building the envelope so fixture construction itself never
  // enumerates/spreads the trapped object.
  const docWithCard = (card) => {
    const doc = makeDoc([makeCard()]);
    doc.cards.c1 = card;
    return doc;
  };
  // Getters on fields the old permissive scan never read: strict validation must read them safely.
  for (const key of ['version', 'nextSeq', 'updatedAt']) {
    const doc = makeDoc([makeCard()]);
    Object.defineProperty(doc, key, { enumerable: true, configurable: true, get() { throw new Error(`boom:${key}`); } });
    assertHostileFailsClosed(`doc getter ${key}`, doc);
  }
  // Getters on fields the strict card schema reads but the old scan skipped.
  for (const key of ['inputKey', 'title', 'mode', 'allowNote', 'groups', 'items', 'actions', 'createdAt']) {
    const card = makeCard();
    Object.defineProperty(card, key, { enumerable: true, configurable: true, get() { throw new Error(`boom:${key}`); } });
    assertHostileFailsClosed(`card getter ${key}`, docWithCard(card));
  }
  // Deep nested getters are touched by whole-document validation.
  {
    const card = makeCard();
    Object.defineProperty(card.items[0], 'label', { enumerable: true, configurable: true, get() { throw new Error('boom:item.label'); } });
    assertHostileFailsClosed('item label getter', docWithCard(card));
  }
  {
    const card = makeCard({ groups: [{ id: 'g1', label: 'G' }] });
    Object.defineProperty(card.groups[0], 'label', { enumerable: true, configurable: true, get() { throw new Error('boom:group.label'); } });
    assertHostileFailsClosed('group label getter', docWithCard(card));
  }
  {
    const card = makeCard();
    Object.defineProperty(card.actions[0], 'kind', { enumerable: true, configurable: true, get() { throw new Error('boom:action.kind'); } });
    assertHostileFailsClosed('action kind getter', docWithCard(card));
  }
  // Getters on fields the old scan did read also stay fail-closed.
  for (const key of ['archivedAt', 'cards']) {
    const doc = makeDoc([makeCard()]);
    Object.defineProperty(doc, key, { enumerable: true, configurable: true, get() { throw new Error(`boom:${key}`); } });
    assertHostileFailsClosed(`doc read getter ${key}`, doc);
  }
  for (const key of ['submission', 'resolved', 'expiresAt']) {
    const card = makeCard();
    Object.defineProperty(card, key, { enumerable: true, configurable: true, get() { throw new Error(`boom:${key}`); } });
    assertHostileFailsClosed(`card read getter ${key}`, docWithCard(card));
  }
  // Proxies: get trap that only throws for strict-only keys, ownKeys/getOwnPropertyDescriptor traps,
  // and revoked proxies must all degrade to zero.
  {
    const doc = new Proxy(makeDoc([makeCard()]), { get(target, prop, receiver) { if (prop === 'version') throw new Error('proxy:version'); return Reflect.get(target, prop, receiver); } });
    assertHostileFailsClosed('doc proxy get version', doc);
  }
  {
    const card = new Proxy(makeCard(), { get(target, prop, receiver) { if (prop === 'title') throw new Error('proxy:title'); return Reflect.get(target, prop, receiver); } });
    assertHostileFailsClosed('card proxy get title', docWithCard(card));
  }
  {
    const doc = makeDoc([makeCard()]);
    const proxy = new Proxy(doc, { getOwnPropertyDescriptor(target, prop) { throw new Error('trap:gopd'); } });
    assertHostileFailsClosed('doc proxy getOwnPropertyDescriptor trap', proxy);
  }
  {
    const doc = makeDoc([makeCard()]);
    const badCard = new Proxy(doc.cards.c1, { getOwnPropertyDescriptor(target, prop) { throw new Error('trap:card.gopd'); } });
    doc.cards.c1 = badCard;
    assertHostileFailsClosed('card proxy getOwnPropertyDescriptor trap', doc);
  }
  {
    const cards = new Proxy(makeDoc().cards, { ownKeys() { throw new Error('trap:ownKeys'); } });
    const doc = makeDoc([makeCard()], { cards });
    assertHostileFailsClosed('cards proxy ownKeys trap', doc);
  }
  {
    const revocableDoc = Proxy.revocable(makeDoc([makeCard()]), {});
    revocableDoc.revoke();
    assertHostileFailsClosed('revoked doc proxy', revocableDoc.proxy);
    const revocableCard = Proxy.revocable(makeCard(), {});
    revocableCard.revoke();
    assertHostileFailsClosed('revoked card proxy', docWithCard(revocableCard.proxy));
  }
  // Hostile agent metadata / id getters.
  {
    const base = makeDoc([makeCard()]);
    const agent = makeAgent('main', base);
    Object.defineProperty(agent, 'id', { enumerable: true, configurable: true, get() { throw new Error('boom:agent.id'); } });
    assert.deepEqual(pending.pendingChoicesSummary(agent, NOW), ZERO);
    assert.equal(pending.hasPendingUserChoices(agent, NOW), false);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running');
  }
  {
    const agent = { id: 'main', title: 'A', status: 'running', labels: {} };
    Object.defineProperty(agent, 'metadata', { enumerable: true, configurable: true, get() { throw new Error('boom:agent.metadata'); } });
    assert.deepEqual(pending.pendingChoicesSummary(agent, NOW), ZERO);
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running');
  }
});

// --- Reporter integration: no phantom orange and no phantom expiry timer ------------------------

const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));
const settle = async (rounds = 10) => { for (let i = 0; i < rounds; i += 1) await tick(); };

function fakeTimers() {
  const timeouts = new Map();
  const intervals = new Map();
  let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    fireTimeout(ms) {
      const fns = [];
      for (const [h, timer] of [...timeouts.entries()]) {
        if (timer.ms === ms) { timeouts.delete(h); fns.push(timer.fn); }
      }
      for (const fn of fns) fn();
    },
    pendingDelays: () => [...timeouts.values()].map((timer) => timer.ms),
    pendingTimeouts: () => timeouts.size,
  };
}

test('R143 reporter: foreign-owner or malformed choices never raise waiting or arm the expiry timer, while an owned valid doc still does', async () => {
  const { createReporter, DEBOUNCE_MS } = reporterMod;
  const timers = fakeTimers();
  let fixedNow = NOW;
  const calls = [];
  const settingsValues = {
    enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'company-pc', relayHosts: '',
  };
  let currentSettings = { status: 'ready', revision: 'r1', values: settingsValues };
  const listeners = new Set();
  const settings = {
    read: async () => currentSettings,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const running = withFullSnapshot({ id: 'r143-main', title: 'r143-main', status: 'running', labels: {}, pendingPermissions: [] });
  let agents = [running];
  let observer = null;
  const fullEntries = () => agents.map((agent) => ({ agent: withFullSnapshot(agent), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            const entries = fullEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_r143',
              subscription: {
                subscriptionId: 'sub_r143',
                subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId: 'sub_r143' }); return () => {}; },
                release: async () => {},
              },
            };
          }
          return { entries: fullEntries(), pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    },
    close: async () => {},
  };
  const reporter = createReporter({
    settings,
    log: () => {},
    connect: async () => daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers,
    now: () => fixedNow,
    readServerId: async () => 'srv_R143',
  });
  const attach = (agent, docValue) => ({ ...agent, metadata: { ...(agent.metadata ?? {}), [CHOICES_KEY]: docValue } });
  const upsert = (agent) => observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } });
  try {
    await reporter.start();
    timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.attributes.sessions[0].state, 'running');

    // A valid document copied from another session is metadata residue: no orange, no expiry timer.
    fixedNow = NOW + 1000;
    upsert(attach(running, makeDoc([makeCard({ expiresAt: NOW + 61_000 })], { agentId: 'some-other-session' })));
    await settle();
    assert.equal(calls.length, 1, 'foreign-owner doc must not emit a waiting alert snapshot');
    assert.deepEqual(timers.pendingDelays(), [], 'foreign-owner doc must not arm the expiry timer');

    // One malformed sibling card invalidates the whole owned document: no orange, no expiry timer.
    fixedNow = NOW + 2000;
    const mixed = makeDoc([makeCard({ cardId: 'ok-looking', expiresAt: NOW + 62_000 })], { agentId: 'r143-main' });
    mixed.cards.bad = { ...makeCard({ cardId: 'bad', expiresAt: NOW + 63_000 }), title: '' };
    upsert(attach(running, mixed));
    await settle();
    assert.equal(calls.length, 1, 'mixed invalid-card doc must not emit a waiting alert snapshot');
    assert.deepEqual(timers.pendingDelays(), [], 'mixed invalid-card doc must not arm the expiry timer');

    // The real owned valid document still wins: immediate waiting alert and one expiry timer.
    fixedNow = NOW + 3000;
    const owned = makeDoc([makeCard({ expiresAt: NOW + 70_000 })], { agentId: 'r143-main' });
    upsert(attach(running, owned));
    await settle();
    assert.equal(calls.length, 2, 'owned valid doc emits immediate waiting snapshot');
    assert.equal(calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(timers.pendingDelays(), [67_000], 'owned valid doc arms expiry for the remaining lifetime');

    // Corrupting that same owned document clears orange/timer and returns to the original running state.
    fixedNow = NOW + 4000;
    const corrupted = structuredClone(owned);
    corrupted.cards.c1.title = '';
    upsert(attach(running, corrupted));
    await settle();
    assert.deepEqual(timers.pendingDelays(), [DEBOUNCE_MS], 'corrupted doc clears the expiry timer');
    timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(calls.at(-1).body.attributes.sessions[0].state, 'running');
  } finally {
    reporter.stop();
  }
  assert.equal(timers.pendingTimeouts(), 0);
});

// --- Live cross-repo oracle (session-workbench v0.7.4) ----------------------------------------

test('R143 cross-repo live oracle: summarizePendingChoices and pendingChoicesSummary match real session-workbench v0.7.4 on the whole corpus', async (t) => {
  if (!existsSync(SW_CHOICES_FILE)) {
    t.skip(`session-workbench shared/choices.ts unavailable at ${SW_CHOICES_FILE}; set SESSION_WORKBENCH_ROOT to enable live cross-repo oracle`);
    return;
  }
  const sw = await import(pathToFileURL(SW_CHOICES_FILE).href);
  const cases = corpusCases();
  let oracleChecks = 0;
  for (const [name, doc] of cases) {
    for (const now of [NOW, NOW + 5000, Number.NaN]) {
      for (const owner of [undefined, 'main', 'other-session', '', 'a'.repeat(256)]) {
        const expected = owner === undefined
          ? sw.summarizePendingChoices(doc, now)
          : sw.summarizePendingChoices(doc, now, owner);
        const actual = owner === undefined
          ? pending.summarizePendingChoices(doc, now)
          : pending.summarizePendingChoices(doc, now, owner);
        assert.equal(actual.count, expected.count, `${name} now=${String(now)} owner=${JSON.stringify(owner)} count drift`);
        assert.equal(actual.earliestExpiresAt, expected.earliestExpiresAt, `${name} now=${String(now)} owner=${JSON.stringify(owner)} earliestExpiresAt drift`);
        oracleChecks += 1;
      }
    }
    for (const agentId of ['main', 'other-session', 'a'.repeat(256), '']) {
      // listActiveChoiceCardIds is the authoritative requireOwner path used by the workbench capsule.
      const expectedIds = sw.listActiveChoiceCardIds({ [CHOICES_KEY]: doc }, NOW, agentId);
      const expectedSummary = sw.summarizePendingChoices(doc, NOW, agentId);
      const agent = makeAgent(agentId, doc);
      const actual = pending.pendingChoicesSummary(agent, NOW);
      assert.equal(actual.count, expectedIds.length, `${name} agentId=${JSON.stringify(agentId)} count drift vs listActiveChoiceCardIds`);
      assert.equal(actual.count, expectedSummary.count, `${name} agentId=${JSON.stringify(agentId)} count drift vs summarizePendingChoices`);
      assert.equal(actual.earliestExpiresAt, expectedSummary.earliestExpiresAt, `${name} agentId=${JSON.stringify(agentId)} earliestExpiresAt drift`);
      oracleChecks += 1;
    }
  }
  assert.equal(cases.length, validBoundaryDocs().length + DOC_MUTATIONS.length + CARD_MUTATIONS.length, 'corpus must cover every valid boundary, doc mutation and card mutation');
  assert.ok(oracleChecks >= 600, `expected a broad live oracle sweep, got ${oracleChecks} checks`);
});
