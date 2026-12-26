import assert from 'node:assert/strict';
import test from 'node:test';
import * as classify from '../server/classify.ts';
import * as transitions from '../server/transitions.ts';

/**
 * R50 (dispatch 187): highest-priority pending user choices on the island.
 * Namespace imports keep this file loadable on the v0.1.20 red baseline (the new pure helpers
 * are simply absent there), so every scenario reports its own red failure instead of one
 * module-link error hiding the rest.
 */
const CHOICES_KEY = 'session-workbench-choices';
const NOW = 1_000_000;

function card(over = {}) {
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

function doc(cards, over = {}) {
  const list = cards.map((c, i) => (c.cardId ? c : { ...c, cardId: `c${i + 1}` }));
  return {
    version: 1,
    agentId: 'main',
    nextSeq: list.length + 1,
    archivedAt: null,
    updatedAt: NOW,
    cards: Object.fromEntries(list.map((c) => [c.cardId, c])),
    ...over,
  };
}

function submission(over = {}) {
  return { action: 'ok', selectedIds: ['a'], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, ...over };
}

function resolved(reason, over = {}) {
  return { at: NOW - 1, reason, ...over };
}

function mainAgent(over = {}, choicesDoc) {
  const base = { id: 'main', title: 'Main', status: 'idle', labels: {}, ...over };
  if (choicesDoc !== undefined) {
    base.metadata = { ...(over.metadata ?? {}), [CHOICES_KEY]: choicesDoc };
  }
  return base;
}

// --- 1. Authoritative metadata key + defensive pure summary ---------------------------------

test('R50 contract: metadata key constant and pure helpers are exported', () => {
  assert.equal(classify.SESSION_WORKBENCH_CHOICES_METADATA_KEY, CHOICES_KEY);
  assert.equal(typeof classify.summarizePendingChoices, 'function');
  assert.equal(typeof classify.hasPendingUserChoices, 'function');
});

test('R50 summarizePendingChoices counts only unanswered unexpired cards and reports earliest expiry', () => {
  const summarize = classify.summarizePendingChoices;
  assert.equal(typeof summarize, 'function', 'summarizePendingChoices must be exported');
  const legacyPending = card({ cardId: 'c1', expiresAt: NOW + 5000 });
  delete legacyPending.resolved; // v0.4.1 legacy card carried no `resolved` field
  const d = doc([
    legacyPending,
    card({ cardId: 'c2', expiresAt: NOW + 8000, submission: submission() }),
    card({ cardId: 'c3', expiresAt: NOW + 8000, submission: submission({ sendFailed: true }) }),
    card({ cardId: 'c4', expiresAt: NOW + 7000, resolved: resolved('withdrawn') }),
    card({ cardId: 'c5', expiresAt: NOW + 3000 }),
    card({ cardId: 'c6', expiresAt: NOW }),
    card({ cardId: 'c7', expiresAt: NOW - 1 }),
  ]);
  assert.deepEqual(summarize(d, NOW), { count: 2, earliestExpiresAt: NOW + 3000 });
  // expiresAt > now is the single boundary: equal to now is already expired.
  assert.deepEqual(summarize(d, NOW + 3000), { count: 1, earliestExpiresAt: NOW + 5000 });
  assert.deepEqual(summarize(d, NOW + 5000), { count: 0, earliestExpiresAt: null });
  // An archived document never counts, even when every card is otherwise pending.
  assert.deepEqual(summarize({ ...d, archivedAt: NOW - 5 }, NOW), { count: 0, earliestExpiresAt: null });
  // Valid document with no cards.
  assert.deepEqual(summarize(doc([]), NOW), { count: 0, earliestExpiresAt: null });
});

test('R50 summarizePendingChoices defensive: malformed, missing and hostile shapes degrade to zero without throwing', () => {
  const summarize = classify.summarizePendingChoices;
  assert.equal(typeof summarize, 'function', 'summarizePendingChoices must be exported');
  const zero = { count: 0, earliestExpiresAt: null };
  const badDocs = [
    undefined, null, 'broken', 42, true, [], [card()], () => {}, Symbol('x'), 10n,
    {}, { archivedAt: null }, { archivedAt: undefined, cards: undefined },
    { archivedAt: null, cards: null }, { archivedAt: null, cards: [] }, { archivedAt: null, cards: 'x' },
    { archivedAt: null, cards: 42 }, { archivedAt: 0, cards: { c1: card() } },
    { archivedAt: 'later', cards: { c1: card() } }, { archivedAt: false, cards: { c1: card() } },
  ];
  for (const value of badDocs) {
    assert.deepEqual(summarize(value, NOW), zero, `malformed metadata value must fail closed: ${String(value?.cards ?? value)}`);
  }
  // R143 strict envelope: the old minimal doc without version/agentId/nextSeq/updatedAt fails closed.
  assert.deepEqual(summarize({ archivedAt: null, cards: { c1: card() } }, NOW), zero);
  // A v0.4.1 card without `resolved` is still valid inside a complete v1 document.
  const legacyCard = card({ cardId: 'legacy' });
  delete legacyCard.resolved;
  assert.deepEqual(summarize(doc([legacyCard]), NOW), { count: 1, earliestExpiresAt: NOW + 60_000 });

  const badCards = {
    a: null,
    b: 'card',
    c: 42,
    d: [],
    e: {},
    f: { submission: null, resolved: null, expiresAt: '9999999' },
    g: { submission: null, resolved: null, expiresAt: Number.NaN },
    h: { submission: null, resolved: null, expiresAt: Number.POSITIVE_INFINITY },
    i: { submission: null, resolved: null, expiresAt: Number.NEGATIVE_INFINITY },
    j: { submission: null, resolved: null, expiresAt: null },
    k: { submission: null, resolved: null, expiresAt: undefined },
    l: { submission: false, resolved: null, expiresAt: NOW + 5000 },
    m: { submission: null, resolved: 0, expiresAt: NOW + 5000 },
  };
  assert.deepEqual(summarize({ archivedAt: null, cards: badCards }, NOW), zero);
  assert.equal(summarize({ archivedAt: null, cards: { nan: { submission: null, resolved: null, expiresAt: Number.NaN } } }, NOW).count, 0);
  assert.equal(summarize({ archivedAt: null, cards: { inf: { submission: null, resolved: null, expiresAt: Number.POSITIVE_INFINITY } } }, NOW).count, 0);
  assert.equal(summarize({ archivedAt: null, cards: { str: { submission: null, resolved: null, expiresAt: String(NOW + 5000) } } }, NOW).count, 0);
  // R143 strict integer contract: fractional expiresAt is rejected by storedChoiceCardSchema and
  // invalidates the whole document (fail-closed zero).
  assert.deepEqual(summarize(doc([card({ expiresAt: NOW + 5000.5 })]), NOW), zero);
  // Cyclic objects never recurse.
  const cyclic = { archivedAt: null, cards: {} };
  cyclic.cards.self = cyclic;
  assert.deepEqual(summarize(cyclic, NOW), zero);
  // Getters that throw must not escape as an exception.
  const throwing = { archivedAt: null };
  Object.defineProperty(throwing, 'cards', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => summarize(throwing, NOW));
  assert.deepEqual(summarize(throwing, NOW), zero);
});

test('R50 hasPendingUserChoices is true only for top-level main sessions with active cards', () => {
  const has = classify.hasPendingUserChoices;
  assert.equal(typeof has, 'function', 'hasPendingUserChoices must be exported');
  const pendingDoc = doc([card()]);
  assert.equal(has(mainAgent({}, pendingDoc), NOW), true);
  // Not main: background, archived, closed, or any child signal (even labels with empty values).
  assert.equal(has(mainAgent({ background: true }, pendingDoc), NOW), false);
  assert.equal(has(mainAgent({ archivedAt: '2026-12-24T00:00:00.000Z' }, pendingDoc), NOW), false);
  assert.equal(has(mainAgent({ status: 'closed' }, pendingDoc), NOW), false);
  assert.equal(has(mainAgent({ parentAgentId: 'parent' }, pendingDoc), NOW), false);
  assert.equal(has(mainAgent({ labels: { 'paseo.parent-agent-id': 'parent' } }, pendingDoc), NOW), false);
  assert.equal(has(mainAgent({ labels: { 'paseo.parent-agent-id': '' } }, pendingDoc), NOW), false);
  assert.equal(has(mainAgent({ labels: { 'paseo.parent-server-id': 'srv_remote' } }, pendingDoc), NOW), false);
  // Defensive metadata shapes.
  for (const metadata of [undefined, null, [], 'bad', 42, {}, { 'session-workbench-choices': null }, { 'session-workbench-choices': { archivedAt: 1, cards: { c: card() } } }, { other: pendingDoc }]) {
    assert.equal(has({ id: 'm', title: 'M', status: 'idle', labels: {}, metadata }, NOW), false);
  }
  assert.equal(has(null, NOW), false);
  assert.equal(has(undefined, NOW), false);
});

// --- 2. Highest-priority classification overlays ---------------------------------------------

test('R50 classify: pending choices turns idle/done main session into waiting', () => {
  const done = mainAgent({ status: 'idle', requiresAttention: false, attentionReason: null });
  assert.equal(classify.classifyState(done, undefined, NOW), null, 'baseline idle/done is not on the island');
  assert.equal(classify.classifyState(mainAgent({ status: 'idle', requiresAttention: false }, doc([card()])), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(mainAgent({ status: 'initializing' }, doc([card()])), undefined, NOW), 'waiting');
});

test('R50 classify: pending choices outranks running', () => {
  const running = mainAgent({ status: 'running' });
  assert.equal(classify.classifyState(running, undefined, NOW), 'running');
  assert.equal(classify.classifyState(mainAgent({ status: 'running' }, doc([card()])), undefined, NOW), 'waiting');
});

test('R50 classify: pending choices outranks waitingOn > 0', () => {
  const waitingOnChildren = mainAgent({ status: 'idle', waitingOn: 3, backgroundWork: { count: 3, runningCount: 2 } });
  assert.equal(classify.classifyState(waitingOnChildren, undefined, NOW), 'running');
  assert.equal(classify.classifyState(mainAgent({ status: 'idle', waitingOn: 3, backgroundWork: { count: 3, runningCount: 2 } }, doc([card()])), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(mainAgent({ status: 'idle', waitingOn: 1 }, doc([card()])), undefined, NOW), 'waiting');
});

test('R50 classify: pending choices outranks unread error', () => {
  const errored = mainAgent({ status: 'error', requiresAttention: true, attentionReason: 'error' });
  assert.equal(classify.classifyState(errored, undefined, NOW), 'error');
  assert.equal(classify.classifyState(mainAgent({ status: 'error', requiresAttention: true, attentionReason: 'error' }, doc([card()])), undefined, NOW), 'waiting');
  // Same top priority as official needs_input; a real permission prompt still maps to waiting.
  assert.equal(classify.classifyState(mainAgent({ status: 'running', pendingPermissions: [{ id: 'p' }] }, doc([card()])), undefined, NOW), 'waiting');
});

test('R50 classify: pending choices outranks completed attention', () => {
  const completed = mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished' });
  assert.equal(classify.classifyState(completed, undefined, NOW), 'completed');
  assert.equal(classify.classifyState(mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }, doc([card()])), undefined, NOW), 'waiting');
});

test('R50 classify: pending choices outranks active goal mode green light', () => {
  const legacyGoal = { active: true, archivedAt: null, loop: { state: 'running' } };
  const newGoal = { active: true, archivedAt: null, lastTurn: { outcome: 'completed' } };
  const goalFinished = mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { 'session-workbench-goal': legacyGoal } });
  assert.equal(classify.classifyState(goalFinished, undefined, NOW), 'running', 'active goal intercepts finished as green running');
  assert.equal(classify.classifyState(mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { 'session-workbench-goal': legacyGoal } }, doc([card()])), undefined, NOW), 'waiting');
  const goalRunning = mainAgent({ status: 'idle', metadata: { 'session-workbench-goal': newGoal } });
  assert.equal(classify.classifyState(goalRunning, undefined, NOW), 'running');
  assert.equal(classify.classifyState(mainAgent({ status: 'idle', metadata: { 'session-workbench-goal': newGoal } }, doc([card()])), undefined, NOW), 'waiting');
});

// --- 3. Submission / resolution / expiry / archive transitions --------------------------------

test('R50 classify: submitting one of two cards keeps waiting; submitting all (including sendFailed) restores original state immediately', () => {
  const running = { status: 'running' };
  const both = doc([card({ cardId: 'c1', expiresAt: NOW + 5000 }), card({ cardId: 'c2', expiresAt: NOW + 9000 })]);
  assert.equal(classify.classifyState(mainAgent(running, both), undefined, NOW), 'waiting');
  const oneSubmitted = doc([
    card({ cardId: 'c1', expiresAt: NOW + 5000, submission: submission() }),
    card({ cardId: 'c2', expiresAt: NOW + 9000 }),
  ]);
  assert.equal(classify.classifyState(mainAgent(running, oneSubmitted), undefined, NOW), 'waiting', 'one card still unanswered keeps orange');
  // sendFailed:true still carries a submission object: the user has answered, so it is no longer pending.
  const allSubmitted = doc([
    card({ cardId: 'c1', expiresAt: NOW + 5000, submission: submission() }),
    card({ cardId: 'c2', expiresAt: NOW + 9000, submission: submission({ sendFailed: true }) }),
  ]);
  assert.equal(classify.classifyState(mainAgent(running, allSubmitted), undefined, NOW), 'running', 'all submitted restores original running');
  const completed = { status: 'idle', requiresAttention: true, attentionReason: 'finished' };
  assert.equal(classify.classifyState(mainAgent(completed, allSubmitted), undefined, NOW), 'completed', 'restores original completed too');
  // A single sendFailed card alone is already answered.
  const failedOnly = doc([card({ cardId: 'c1', submission: submission({ sendFailed: true }) })]);
  assert.equal(classify.classifyState(mainAgent(running, failedOnly), undefined, NOW), 'running');
});

test('R50 classify: agent resolved withdrawn/answered_in_chat/superseded restores original state immediately', () => {
  assert.equal(classify.classifyState(mainAgent({ status: 'running' }, doc([card({ resolved: null })])), undefined, NOW), 'waiting', 'control: unresolved card holds waiting');
  for (const reason of ['withdrawn', 'answered_in_chat', 'superseded']) {
    const d = doc([card({ cardId: `c-${reason}`, resolved: resolved(reason) })]);
    assert.equal(classify.classifyState(mainAgent({ status: 'running' }, d), undefined, NOW), 'running', `resolved ${reason} releases waiting`);
    assert.equal(classify.classifyState(mainAgent({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }, d), undefined, NOW), 'completed', `resolved ${reason} restores completed`);
  }
  // Resolved wins even when submission is still null and expiry is in the future. Under R143 the
  // malformed resolved shapes below invalidate the whole document, which also releases waiting.
  for (const res of [resolved('withdrawn'), resolved('answered_in_chat'), resolved('superseded'), { at: NOW, reason: 'withdrawn' }, { reason: 'other' }, {}]) {
    assert.equal(classify.classifyState(mainAgent({ status: 'running' }, doc([card({ resolved: res })])), undefined, NOW), 'running');
  }
});

test('R50 classify: expired cards (expiresAt <= now or non-finite/non-numeric) never hold waiting', () => {
  const running = { status: 'running' };
  for (const expiresAt of [NOW, NOW - 1, NOW - 10_000, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '99999999', null, undefined, {}, []]) {
    const d = doc([card({ expiresAt })]);
    assert.equal(classify.classifyState(mainAgent(running, d), undefined, NOW), 'running', `expiresAt=${String(expiresAt)} must not hold waiting`);
  }
  // The strict boundary: 1ms before expiry still waiting.
  assert.equal(classify.classifyState(mainAgent(running, doc([card({ expiresAt: NOW + 1 })])), undefined, NOW), 'waiting');
  assert.equal(classify.classifyState(mainAgent(running, doc([card({ expiresAt: NOW + 1 })])), undefined, NOW + 1), 'running');
  // Non-finite now cannot satisfy expiresAt > now.
  assert.equal(classify.classifyState(mainAgent(running, doc([card({ expiresAt: NOW + 5000 })])), undefined, Number.NaN), 'running');
});

test('R50 classify: archived doc or closed/archived session with pending cards never reports waiting and degrades safely', () => {
  const running = { status: 'running' };
  assert.equal(classify.classifyState(mainAgent(running, doc([card()])), undefined, NOW), 'waiting', 'control: unarchived pending card holds waiting');
  for (const archivedAt of [0, 1, NOW, NOW + 1000, '2026-12-24T00:00:00.000Z', false]) {
    const d = doc([card()], { archivedAt });
    assert.equal(classify.classifyState(mainAgent(running, d), undefined, NOW), 'running', `archivedAt=${String(archivedAt)} releases waiting`);
    assert.equal(classify.hasPendingUserChoices(mainAgent(running, d), NOW), false);
  }
  assert.equal(classify.classifyState(mainAgent({ status: 'closed' }, doc([card()])), undefined, NOW), null, 'closed is not main -> never waiting');
  assert.equal(classify.classifyState(mainAgent({ status: 'closed', waitingOn: 1 }, doc([card()])), undefined, NOW), 'running', 'closed keeps old official mapping, not waiting');
  assert.equal(classify.classifyState(mainAgent({ status: 'running', archivedAt: '2026-12-24T00:00:00.000Z' }, doc([card()])), undefined, NOW), 'running', 'archived agent never waiting');
});

test('R50 classify: malformed or missing choices metadata restores original classification without throwing', () => {
  const base = { id: 'main', title: 'Main', status: 'running', labels: {} };
  assert.equal(classify.classifyState(mainAgent({ status: 'running' }, doc([card()])), undefined, NOW), 'waiting', 'control: valid pending card holds waiting');
  const variants = [
    { ...base, metadata: null },
    { ...base, metadata: undefined },
    { ...base, metadata: [] },
    { ...base, metadata: 'broken' },
    { ...base, metadata: { [CHOICES_KEY]: null } },
    { ...base, metadata: { [CHOICES_KEY]: 'broken' } },
    { ...base, metadata: { [CHOICES_KEY]: [] } },
    { ...base, metadata: { [CHOICES_KEY]: {} } },
    { ...base, metadata: { [CHOICES_KEY]: { archivedAt: null, cards: null } } },
    { ...base, metadata: { [CHOICES_KEY]: { archivedAt: null, cards: { c1: null, c2: { expiresAt: 'soon' } } } } },
  ];
  for (const agent of variants) {
    assert.doesNotThrow(() => classify.classifyState(agent, undefined, NOW));
    assert.equal(classify.classifyState(agent, undefined, NOW), 'running');
    assert.equal(classify.hasPendingUserChoices(agent, NOW), false);
  }
  const completed = { ...base, status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { [CHOICES_KEY]: { archivedAt: null, cards: { c1: {} } } } };
  assert.equal(classify.classifyState(completed, undefined, NOW), 'completed');
});

// --- 4. Child sessions never enter the island or escalate a parent ---------------------------

const childWithChoices = (over = {}) => mainAgent({ id: 'child', title: 'Child', status: 'running', ...over }, doc([card({ cardId: 'child-card' })]));

test('R50 children: child with choices metadata never enters island under parentAgentId, parent-agent-id or parent-server-id labels', () => {
  const variants = [
    childWithChoices({ id: 'child-parent-field', parentAgentId: 'parent' }),
    childWithChoices({ id: 'child-parent-label', labels: { 'paseo.parent-agent-id': 'parent' } }),
    childWithChoices({ id: 'child-server-label', labels: { 'paseo.parent-server-id': 'srv_remote' } }),
    childWithChoices({ id: 'child-empty-label', labels: { 'paseo.parent-agent-id': '' } }),
  ];
  for (const child of variants) {
    const withoutMetadata = { ...child };
    delete withoutMetadata.metadata;
    assert.equal(classify.hasPendingUserChoices(child, NOW), false, `${child.id} is never a main-session pending choice`);
    assert.equal(classify.classifyState(child, undefined, NOW), classify.classifyState(withoutMetadata, undefined, NOW), `${child.id} keeps its own baseline classification, never waiting`);
    assert.notEqual(classify.classifyState(child, undefined, NOW), 'waiting', `${child.id} never reports waiting on its own`);
  }

  // Tracker: children are excluded from sessions and never turn the parent waiting.
  const parentRunning = { id: 'parent', title: 'Parent', status: 'running', labels: {} };
  const tracker = new transitions.SessionTracker();
  tracker.reconcile([parentRunning], NOW, 'srv_local');
  const result = tracker.reconcile([parentRunning, ...variants], NOW + 1000, 'srv_local');
  assert.deepEqual(result.sessions.map((s) => s.id), ['parent']);
  assert.equal(result.sessions[0].state, 'running');
  assert.deepEqual(result.transitions, []);

  // Even an idle/completed parent is not polluted by a child's choices metadata.
  const parentCompleted = { id: 'parent', title: 'Parent', status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {} };
  const idleTracker = new transitions.SessionTracker();
  idleTracker.reconcile([parentCompleted], NOW, 'srv_local');
  const completedResult = idleTracker.reconcile([parentCompleted, ...variants.map((c) => ({ ...c, status: 'idle' }))], NOW + 1000, 'srv_local');
  assert.deepEqual(completedResult.sessions.map((s) => s.id), ['parent']);
  assert.equal(completedResult.sessions[0].state, 'completed');
  assert.deepEqual(completedResult.transitions, []);
});

test('R50 children: child choices metadata does not escalate the parent to a waiting alert while real pendingPermissions rollup still works', () => {
  const parent = { id: 'parent', title: 'Parent', status: 'running', labels: {} };
  const childChoicesOnly = mainAgent({ id: 'child-choices', title: 'Child', status: 'running', labels: { 'paseo.parent-agent-id': 'parent' } }, doc([card()]));
  const tracker = new transitions.SessionTracker();
  tracker.reconcile([parent], NOW, 'srv_local');
  const onlyChoices = tracker.reconcile([parent, childChoicesOnly], NOW + 1000, 'srv_local');
  assert.equal(onlyChoices.sessions.length, 1);
  assert.equal(onlyChoices.sessions[0].state, 'running');
  assert.deepEqual(onlyChoices.transitions, [], 'no waiting alert from a child choices document');

  const childPermission = { id: 'child-perm', title: 'Child perm', status: 'running', labels: { 'paseo.parent-agent-id': 'parent' }, pendingPermissions: [{ id: 'perm-1' }] };
  const withPermission = tracker.reconcile([parent, childChoicesOnly, childPermission], NOW + 2000, 'srv_local');
  assert.equal(withPermission.sessions.length, 1);
  assert.equal(withPermission.sessions[0].state, 'waiting', 'existing same-host pendingPermissions rollup is preserved');
  assert.equal(withPermission.transitions.length, 1);
  assert.equal(withPermission.transitions[0].agent_id, 'parent');
  assert.equal(withPermission.transitions[0].to, 'waiting');
});
