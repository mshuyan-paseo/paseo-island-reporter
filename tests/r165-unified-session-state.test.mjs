// R165 — island integration of the shared six-state unified session state machine.
// The shared module is loaded dynamically so the pre-implementation red baseline reports every
// behavioural failure independently instead of aborting the whole file at ESM link time.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as classify from '../server/classify.ts';
import * as filter from '../server/filter.ts';
import { SessionTracker } from '../server/transitions.ts';
import {
  CHOICES_KEY,
  NOW,
  QA_ANSWERS_KEY,
  blueTopic,
  legacyAnswersDoc,
  legacyChoicesDoc,
  mainAgent,
  makeQaDoc,
  orangeTopic,
  withMeta,
  withQa,
} from './helpers/r146-qa-fixture.mjs';

const TEMPLATE_SHA256 = '32005c5b2619c83ff67d5f3b76ed184888943bcd0f3bb1f87bae632cdb3da7b7';
const TEMPLATE_BYTES = 17_799;
const sharedUrl = new URL('../shared/session-state-machine.ts', import.meta.url);
const sharedLoad = import(sharedUrl.href).then(
  (module) => ({ ok: true, module }),
  (error) => ({ ok: false, error }),
);

async function shared(t) {
  const loaded = await sharedLoad;
  if (!loaded.ok) {
    assert.fail(`shared/session-state-machine.ts must exist and load as an ESM TypeScript module: ${loaded.error?.message ?? loaded.error}`);
  }
  return loaded.module;
}

const fullMain = (over = {}) => mainAgent({ id: 'main', title: 'Main', labels: {}, pendingPermissions: [], ...over });
const goal = (extra = {}) => ({ active: true, archivedAt: null, loop: { state: 'running' }, ...extra });
const withGoal = (agent, g) => ({ ...agent, metadata: { ...(agent.metadata ?? {}), 'session-workbench-goal': g } });
const childFinished = (over = {}) => ({
  id: 'child-1',
  title: 'Child',
  status: 'idle',
  labels: { 'paseo.parent-agent-id': 'main' },
  pendingPermissions: [],
  requiresAttention: true,
  attentionReason: 'finished',
  ...over,
});

test('R165 template: shared/session-state-machine.ts is byte-identical to the locked scripts main template', async (t) => {
  assert.equal(existsSync(sharedUrl), true, 'shared/session-state-machine.ts must be committed at the Rule 9 path');
  const bytes = readFileSync(sharedUrl);
  assert.equal(bytes.length, TEMPLATE_BYTES, 'locked template byte length');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    TEMPLATE_SHA256,
    'locked template SHA-256 (scripts main 72be8c3f)',
  );
  let cr = 0;
  for (const byte of bytes) if (byte === 0x0d) cr += 1;
  assert.equal(cr, 0, 'template must be pure LF with zero CR bytes');
  assert.ok(bytes.includes(0x0a), 'template has LF line terminators');
  // Optional out-of-repo raw byte comparison when an absolute template path is supplied. No local
  // machine path is ever hardcoded into this repository.
  const externalTemplate = process.env.R165_SESSION_STATE_MACHINE_TEMPLATE;
  if (externalTemplate) {
    assert.deepEqual(bytes, readFileSync(externalTemplate), 'repository copy must equal the scripts main template byte for byte');
  }
  const m = await shared(t);
  for (const name of [
    'deriveUnifiedSessionState',
    'projectUnifiedStateForIsland',
    'isChildSessionSignals',
    'aggregateUnifiedSessionState',
    'UNIFIED_SESSION_STATE_PRIORITY',
  ]) {
    assert.notEqual(m[name], undefined, `shared module exports ${name}`);
  }
});

test('R165 shared kernel: deriveUnifiedSessionState truth table matches the locked six-state contract', async (t) => {
  const m = await shared(t);
  const expected = {
    needs_input: 'needs_confirm',
    failed: 'error',
    running: 'running',
    waiting: 'waiting',
    attention: 'needs_review',
    done: 'done',
  };
  for (const bucket of Object.keys(expected)) {
    for (const isChild of [false, true]) {
      for (const pending of [false, true]) {
        let want = expected[bucket];
        if (bucket === 'attention' && isChild) want = 'done';
        if (bucket !== 'needs_input' && pending && !isChild) want = 'needs_confirm';
        // A child/background subtask never turns a workbench QA signal into needs_confirm.
        assert.equal(
          m.deriveUnifiedSessionState({ officialBucket: bucket, isChild, hasPendingWorkbenchConfirmation: pending }),
          want,
          `bucket=${bucket} isChild=${isChild} pending=${pending}`,
        );
      }
    }
  }
  assert.deepEqual({ ...m.UNIFIED_SESSION_STATE_PRIORITY }, {
    needs_confirm: 6, error: 5, running: 4, waiting: 3, needs_review: 2, done: 1,
  });
  assert.throws(() => m.deriveUnifiedSessionState({ officialBucket: 'unknown', isChild: false, hasPendingWorkbenchConfirmation: false }), RangeError);
});

test('R165 shared projection: projectUnifiedStateForIsland covers every unified state with goalActive false and true', async (t) => {
  const m = await shared(t);
  const matrix = {
    needs_confirm: { false: 'waiting', true: 'waiting' },
    error: { false: 'error', true: 'error' },
    running: { false: 'running', true: 'running' },
    waiting: { false: 'running', true: 'running' },
    needs_review: { false: 'completed', true: 'completed' },
    done: { false: null, true: 'completed' },
  };
  let cells = 0;
  for (const state of Object.keys(matrix)) {
    for (const goalActive of [false, true]) {
      assert.equal(m.projectUnifiedStateForIsland(state, { goalActive }), matrix[state][String(goalActive)], `${state} goalActive=${goalActive}`);
      cells += 1;
    }
    assert.equal(m.projectUnifiedStateForIsland(state), matrix[state].false, `${state} default options`);
  }
  assert.equal(cells, 12);
  assert.equal(m.projectUnifiedStateForIsland('done', { goalActive: 'true' }), null, 'only literal true activates the goal placeholder');
  assert.throws(() => m.projectUnifiedStateForIsland('bogus'), RangeError);
});

test('R165 shared aggregation: aggregateUnifiedSessionState is priority-exact and done is the identity', async (t) => {
  const m = await shared(t);
  assert.equal(m.aggregateUnifiedSessionState([]), 'done');
  assert.equal(m.aggregateUnifiedSessionState(['done']), 'done');
  assert.equal(m.aggregateUnifiedSessionState(['done', 'needs_review']), 'needs_review');
  assert.equal(m.aggregateUnifiedSessionState(['needs_review', 'waiting']), 'waiting');
  assert.equal(m.aggregateUnifiedSessionState(['waiting', 'running']), 'running');
  assert.equal(m.aggregateUnifiedSessionState(['running', 'error']), 'error');
  assert.equal(m.aggregateUnifiedSessionState(['error', 'needs_confirm']), 'needs_confirm');
  assert.equal(
    m.aggregateUnifiedSessionState(['done', 'needs_review', 'waiting', 'running', 'error', 'needs_confirm']),
    'needs_confirm',
  );
  assert.equal(m.aggregateUnifiedSessionState(['done', 'done', 'done']), 'done', 'finished children only ever contribute done');
  assert.throws(() => m.aggregateUnifiedSessionState(['done', 'toString']), RangeError);
});

test('R165 child signals: isChildSessionSignals is the single authority shared with the island main filter', async (t) => {
  const m = await shared(t);
  assert.equal(m.PARENT_AGENT_LABEL, 'paseo.parent-agent-id');
  assert.equal(m.PARENT_SERVER_LABEL, 'paseo.parent-server-id');
  assert.equal(filter.PARENT_AGENT_LABEL, m.PARENT_AGENT_LABEL);
  assert.equal(filter.PARENT_SERVER_LABEL, m.PARENT_SERVER_LABEL);
  const signals = [
    [{ parentAgentId: 'parent-1' }, true],
    [{ parentAgentId: '' }, false],
    [{ parentAgentId: '   ' }, false],
    [{ parentAgent: 'parent-1' }, true],
    [{ parentAgent: { id: 'parent-1' } }, true],
    [{ parentAgent: { id: '   ' } }, false],
    [{ parent: { id: 'parent-1' } }, true],
    [{ parent: 'parent-1' }, true],
    [{ background: true }, true],
    [{ background: 'true' }, false],
    [{ labels: { 'paseo.parent-agent-id': '' } }, true],
    [{ labels: { 'paseo.parent-server-id': 'srv_remote' } }, true],
    [{ labels: Object.create({ 'paseo.parent-agent-id': 'inherited' }) }, false],
    [{ labels: { 'orchestrator.role': 'root' } }, false],
    [null, false],
    [undefined, false],
  ];
  for (const [input, expected] of signals) {
    assert.equal(m.isChildSessionSignals(input), expected, JSON.stringify(input));
  }
  // Every signal the shared predicate recognises is excluded by the island's main-session filter.
  for (const [input, expectedIsChild] of signals) {
    if (input === null || input === undefined || typeof input !== 'object') continue;
    const agent = { id: 'probe', status: 'running', labels: {}, archivedAt: null, ...input };
    assert.equal(filter.isMainCandidateIgnoringClosed(agent), !expectedIsChild, `candidate ${JSON.stringify(input)}`);
    assert.equal(filter.isMainSession(agent), !expectedIsChild, `main ${JSON.stringify(input)}`);
  }
});

test('R165 unified derivation: main official buckets map to the six unified states', async (t) => {
  await shared(t);
  assert.equal(typeof classify.deriveAgentUnifiedState, 'function', 'server/classify.ts exports the agent-level unified derivation');
  const cases = [
    ['needs_confirm', { status: 'running', pendingPermissions: [{ id: 'perm' }] }],
    ['needs_confirm', { status: 'idle', requiresAttention: true, attentionReason: 'permission' }],
    ['error', { status: 'idle', requiresAttention: true, attentionReason: 'error' }],
    ['running', { status: 'running' }],
    ['waiting', { status: 'idle', waitingOn: 2 }],
    ['waiting', { status: 'idle', backgroundWork: { count: 2, runningCount: 1 } }],
    ['needs_review', { status: 'idle', requiresAttention: true, attentionReason: 'finished' }],
    ['needs_review', { status: 'error', requiresAttention: true, attentionReason: 'finished' }],
    ['done', { status: 'idle', requiresAttention: false, attentionReason: null }],
    ['done', { status: 'error', requiresAttention: false }],
    ['done', { status: 'closed' }],
  ];
  for (const [expected, fields] of cases) {
    const agent = fullMain(fields);
    assert.equal(classify.deriveAgentUnifiedState(agent, undefined, NOW), expected, JSON.stringify(fields));
  }
});

test('R165 main QA: unread workbench replies and pending cards produce needs_confirm then island waiting', async (t) => {
  await shared(t);
  assert.equal(typeof classify.deriveAgentUnifiedState, 'function');
  const blue = withQa(fullMain({ id: 'main', status: 'running' }), makeQaDoc({ agentId: 'main', updatedAt: NOW, alertRevision: 4, topics: [blueTopic('qa-1')] }));
  assert.equal(classify.deriveAgentUnifiedState(blue, undefined, NOW), 'needs_confirm', 'pure-blue unread reply -> needs_confirm');
  assert.equal(classify.classifyState(blue, undefined, NOW), 'waiting', 'needs_confirm -> island waiting');
  const orange = withQa(fullMain({ id: 'main', status: 'idle', requiresAttention: true, attentionReason: 'finished' }), makeQaDoc({ agentId: 'main', updatedAt: NOW, alertRevision: 5, topics: [orangeTopic('qa-1', NOW + 5000)] }));
  assert.equal(classify.deriveAgentUnifiedState(orange, undefined, NOW), 'needs_confirm', 'pending confirmation card outranks attention');
  assert.equal(classify.classifyState(orange, undefined, NOW), 'waiting');
  const legacyChoices = withMeta(fullMain({ id: 'main', status: 'running' }), { [CHOICES_KEY]: legacyChoicesDoc() });
  assert.equal(classify.deriveAgentUnifiedState(legacyChoices, undefined, NOW), 'needs_confirm', 'legacy choices only (QA key absent) still actionable');
  assert.equal(classify.classifyState(legacyChoices, undefined, NOW), 'waiting');
  const legacyAnswers = withMeta(fullMain({ id: 'main', status: 'running' }), { [QA_ANSWERS_KEY]: legacyAnswersDoc() });
  assert.equal(classify.deriveAgentUnifiedState(legacyAnswers, undefined, NOW), 'needs_confirm');
  assert.equal(classify.classifyState(legacyAnswers, undefined, NOW), 'waiting');
  assert.equal(classify.deriveAgentUnifiedState(blue, { review: { source: 'invalid', archived: false, alertRevision: null, pendingCount: 0, unreadCount: 0, actionableCount: 0, actionable: false, earliestExpiresAt: null } }, NOW), 'running', 'clearing the workbench signal falls back to the official bucket');
});

test('R165 main completion: unread finished main maps to needs_review and island completed', async (t) => {
  await shared(t);
  const finished = fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'finished' });
  assert.equal(classify.deriveAgentUnifiedState(finished, undefined, NOW), 'needs_review');
  assert.equal(classify.classifyState(finished, undefined, NOW), 'completed');
  const read = fullMain({ status: 'idle', requiresAttention: false, attentionReason: null });
  assert.equal(classify.deriveAgentUnifiedState(read, undefined, NOW), 'done');
  assert.equal(classify.classifyState(read, undefined, NOW), null, 'done leaves the island without an active goal');
});

test('R165 child completion: a normally finished child is plain done and never needs_review or island completed', async (t) => {
  await shared(t);
  assert.equal(typeof classify.deriveAgentUnifiedState, 'function');
  const variants = [
    childFinished(),
    childFinished({ labels: {}, parentAgentId: 'main' }),
    childFinished({ labels: {}, parentAgent: { id: 'main' } }),
    childFinished({ labels: {}, parent: { id: 'main' } }),
    childFinished({ labels: {}, background: true }),
  ];
  for (const child of variants) {
    assert.equal(classify.deriveAgentUnifiedState(child, undefined, NOW), 'done', `child unified state ${JSON.stringify(child)}`);
    assert.equal(classify.classifyState(child, undefined, NOW), null, `finished child stays off the island as completed: ${JSON.stringify(child)}`);
  }
  // The QA panel belongs to interactive main sessions only: even a valid owned document on a child
  // is inert and can never produce needs_confirm -> waiting.
  const childRunning = childFinished({ status: 'running', requiresAttention: false, attentionReason: null, labels: { 'paseo.parent-agent-id': 'main' } });
  const childWithOwnedQa = withQa(childRunning, makeQaDoc({ agentId: 'child-1', updatedAt: NOW, alertRevision: 9, topics: [orangeTopic('qa-1', NOW + 5000)] }));
  assert.equal(classify.deriveAgentUnifiedState(childWithOwnedQa, undefined, NOW), 'running', 'child QA signal is inert');
  assert.equal(classify.classifyState(childWithOwnedQa, undefined, NOW), 'running');
  // A stale/misrouted context.review claiming actionable is also ignored for a child.
  const forgedReview = { source: 'qa-v1', archived: false, alertRevision: 99, pendingCount: 1, unreadCount: 0, actionableCount: 1, actionable: true, earliestExpiresAt: NOW + 5000 };
  assert.equal(classify.deriveAgentUnifiedState(childRunning, { review: forgedReview }, NOW), 'running');
  assert.equal(classify.classifyState(childRunning, { review: forgedReview }, NOW), 'running', 'child can never be elevated to waiting by forged QA');
  // Only a real official permission request (needs_input) can make a child needs_confirm.
  const childNeedsInput = childFinished({ status: 'running', requiresAttention: false, attentionReason: null, pendingPermissions: [{ id: 'perm-child' }] });
  assert.equal(classify.deriveAgentUnifiedState(childNeedsInput, undefined, NOW), 'needs_confirm');
  assert.equal(classify.classifyState(childNeedsInput, undefined, NOW), 'waiting');
  const childError = childFinished({ status: 'error', requiresAttention: true, attentionReason: 'error' });
  assert.equal(classify.deriveAgentUnifiedState(childError, undefined, NOW), 'error');
  assert.equal(classify.classifyState(childError, undefined, NOW), 'error');
});

test('R165 goal keepalive: an active unstalled goal holds the green running light for needs_review and done without flicker', async (t) => {
  await shared(t);
  const activeGoal = goal({ loop: { state: 'running' } });
  const finishedGoal = fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { 'session-workbench-goal': activeGoal } });
  const readGoal = fullMain({ status: 'idle', requiresAttention: false, attentionReason: null, metadata: { 'session-workbench-goal': activeGoal } });
  // The shared kernel keeps the pure six-state derivation independent of goal mode.
  assert.equal(classify.deriveAgentUnifiedState(finishedGoal, undefined, NOW), 'needs_review');
  assert.equal(classify.deriveAgentUnifiedState(readGoal, undefined, NOW), 'done');
  // Island projection applies the active unstalled goal: both weak terminal states keep the green
  // running light instead of emitting completed/off-island.
  assert.equal(classify.classifyState(finishedGoal, undefined, NOW), 'running');
  assert.equal(classify.classifyState(readGoal, undefined, NOW), 'running');
  for (const loopState of ['running', 'waiting', 'resuming']) {
    const g = goal({ loop: { state: loopState } });
    assert.equal(classify.classifyState(withGoal(fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }), g), undefined, NOW), 'running', `needs_review goal loop=${loopState}`);
    assert.equal(classify.classifyState(withGoal(fullMain({ status: 'idle', requiresAttention: false, attentionReason: null }), g), undefined, NOW), 'running', `done goal loop=${loopState}`);
  }
  // The shared projection's own goal placeholder is the completed green light; the island's legacy
  // contract renders the same keepalive as running. Either way it never disappears or flickers.
  const m = await shared(t);
  assert.equal(m.projectUnifiedStateForIsland('needs_review', { goalActive: true }), 'completed');
  assert.equal(m.projectUnifiedStateForIsland('done', { goalActive: true }), 'completed');
  // A paused/archived/stalled goal is not active and releases the normal terminal projection.
  for (const stopped of [
    goal({ paused: true }),
    goal({ archivedAt: '2026-12-27T00:00:00Z' }),
    goal({ loop: { state: 'stalled', reason: 'max_continuations' } }),
    goal({ active: false }),
  ]) {
    assert.equal(classify.classifyState(withGoal(fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }), stopped), undefined, NOW), 'completed', JSON.stringify(stopped));
    assert.equal(classify.classifyState(withGoal(fullMain({ status: 'idle', requiresAttention: false, attentionReason: null }), stopped), undefined, NOW), null, JSON.stringify(stopped));
  }
  // Tracker-level no-flicker proof: active goal intermediate finishes keep one continuous running
  // light with zero transitions; only deactivation yields the single real completed alert.
  const T0 = Date.parse('2026-12-27T00:00:00Z');
  const tracker = new SessionTracker();
  const boot = tracker.reconcile([withGoal(fullMain({ status: 'running' }), activeGoal)], T0);
  assert.deepEqual(boot.sessions.map((s) => s.state), ['running']);
  for (const [dt, fields] of [
    [1000, { status: 'idle', requiresAttention: true, attentionReason: 'finished' }],
    [2000, { status: 'idle', requiresAttention: false, attentionReason: null }],
    [3000, { status: 'idle', requiresAttention: true, attentionReason: 'finished' }],
  ]) {
    const r = tracker.reconcile([withGoal(fullMain(fields), activeGoal)], T0 + dt);
    assert.deepEqual(r.sessions.map((s) => s.state), ['running'], `dt=${dt}`);
    assert.deepEqual(r.transitions, [], `dt=${dt}: goal keepalive emits no completion transition`);
    assert.equal(r.changed, false, `dt=${dt}: no flicker`);
  }
  const released = tracker.reconcile([withGoal(fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }), goal({ active: false }))], T0 + 4000);
  assert.equal(released.sessions[0].state, 'completed');
  assert.equal(released.transitions.length, 1);
  assert.equal(released.transitions[0].from, 'running');
  assert.equal(released.transitions[0].to, 'completed');
});

test('R165 parent rollup: finished children contribute only done while waiting children roll up through shared priority', async (t) => {
  await shared(t);
  const T0 = Date.parse('2026-12-27T00:00:00Z');
  const runningChild = (over = {}) => ({ id: 'c1', title: 'c1', status: 'running', labels: { 'paseo.parent-agent-id': 'main' }, pendingPermissions: [], ...over });
  // Finished/unread child is done, not needs_review: it never tints the parent.
  const tracker = new SessionTracker();
  const boot = tracker.reconcile([fullMain({ status: 'idle', requiresAttention: false, attentionReason: null }), childFinished()], T0);
  assert.deepEqual(boot.sessions, [], 'done parent + done child => no island session');
  const parentFinished = tracker.reconcile([fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'finished' }), childFinished()], T0 + 1000);
  assert.deepEqual(parentFinished.sessions.map((s) => [s.id, s.state]), [['main', 'completed']]);
  // Active child rolls up running; a child permission request escalates the parent to waiting.
  const active = tracker.reconcile([fullMain({ status: 'idle', requiresAttention: false, attentionReason: null }), runningChild()], T0 + 2000);
  assert.deepEqual(active.sessions.map((s) => [s.id, s.state]), [['main', 'running']]);
  const waiting = tracker.reconcile([fullMain({ status: 'running' }), runningChild({ pendingPermissions: [{ id: 'perm-child' }] })], T0 + 3000);
  assert.deepEqual(waiting.sessions.map((s) => [s.id, s.state]), [['main', 'waiting']]);
  assert.ok(waiting.transitions.some((x) => x.agent_id === 'main' && x.to === 'waiting'));
  // Parent's own unread error keeps precedence over a waiting child, as locked by R42.
  const parentError = tracker.reconcile([fullMain({ status: 'idle', requiresAttention: true, attentionReason: 'error' }), runningChild({ pendingPermissions: [{ id: 'perm-child' }] })], T0 + 4000);
  assert.deepEqual(parentError.sessions.map((s) => [s.id, s.state]), [['main', 'error']]);
  // Initializing child remains active under the legacy R42 rollup contract.
  const initializing = tracker.reconcile([fullMain({ status: 'idle', requiresAttention: false, attentionReason: null }), runningChild({ status: 'initializing' })], T0 + 5000);
  assert.deepEqual(initializing.sessions.map((s) => [s.id, s.state]), [['main', 'running']]);
});

test('R165 export compatibility: officialStateBucket, waitingCount, mapping and shared re-exports stay stable', async (t) => {
  const m = await shared(t);
  assert.equal(typeof classify.officialStateBucket, 'function');
  assert.equal(typeof classify.officialStateInput, 'function');
  assert.equal(typeof classify.waitingCount, 'function');
  assert.equal(typeof classify.readActiveUnstalledGoal, 'function');
  assert.equal(classify.waitingCount(fullMain({ status: 'idle', waitingOn: 2 })), 2);
  assert.equal(classify.waitingCount(fullMain({ status: 'idle', waitingOn: null, backgroundWork: { count: 3, runningCount: 1 } })), 1);
  assert.deepEqual({ ...classify.OFFICIAL_BUCKET_TO_ISLAND }, {
    needs_input: 'waiting', failed: 'error', running: 'running', waiting: 'running', attention: 'completed', done: null,
  });
  assert.equal(classify.officialStateBucket(fullMain({ status: 'running', pendingPermissions: [{ id: 'p' }] })), 'needs_input');
  assert.equal(classify.officialStateBucket(fullMain({ status: 'idle', waitingOn: 2 })), 'waiting');
  // The island delegates to the exact same shared kernel objects/functions as every other plugin.
  for (const name of [
    'deriveUnifiedSessionState',
    'projectUnifiedStateForIsland',
    'isChildSessionSignals',
    'aggregateUnifiedSessionState',
    'UNIFIED_SESSION_STATE_PRIORITY',
    'UNIFIED_SESSION_STATE_ORDER',
  ]) {
    assert.equal(classify[name], m[name], `classify.ts re-exports the shared ${name} identity`);
  }
  assert.equal(classify.deriveAgentUnifiedState, classify.deriveUnifiedStateForAgent, 'alias identity');
});
