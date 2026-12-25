// Dispatch 73-B (annotation 2): goal-mode (session-workbench) unfinished intermediate states are
// intercepted by classifyState with ZERO artificial delay; goal finished / waiting / error /
// stalled all notify immediately. The 3s settle window was CANCELLED by annotation 2 — this file
// contains layer-1 regressions only and asserts 0-delay alerting everywhere else.
// Host contract (verified by dispatch): Paseo 0.22.0 agent_update / fullList entries carry the
// full agent.metadata, so metadata["session-workbench-goal"] is readable on both paths.
// Note: the SDK status enum is initializing/idle/running/error/closed (no "completed"); a truly
// finished goal arrives as idle + attention finished + goal.active=false, which is what the
// race test below feeds (dispatch 73-B §4.2 intent).
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyState, readActiveUnstalledGoal } from '../server/classify.ts';
import { SessionTracker } from '../server/transitions.ts';
import { createReporter, HEARTBEAT_MS } from '../server/reporter.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const T0 = Date.parse('2026-12-20T10:00:00Z');

const goal = (over = {}) => ({ active: true, archivedAt: null, ...over });
const withGoal = (agent, g) => ({ ...agent, metadata: { 'session-workbench-goal': g } });
const running = (id, over = {}) => withFullSnapshot({ id, title: id, status: 'running', labels: {}, pendingPermissions: [], ...over });
const finished = (id, over = {}) => withFullSnapshot({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, pendingPermissions: [], ...over });

// --- Layer 1: semantic classification ---------------------------------------------------------

test('73B goal intermediate rounds classify running for every loop state (undefined/running/waiting/resuming)', () => {
  for (const loopState of [undefined, 'running', 'waiting', 'resuming']) {
    const g = goal(loopState === undefined ? {} : { loop: { state: loopState } });
    assert.equal(classifyState(withGoal(finished('a'), g)), 'running', `loop=${loopState} idle+finished stays running`);
    if (loopState === undefined) {
      // No loop + no attention = silent draft, not active at all.
      assert.equal(classifyState(withGoal({ id: 'a', status: 'idle', labels: {} }, g)), null);
    } else {
      assert.equal(classifyState(withGoal({ id: 'a', status: 'idle', labels: {} }, g)), 'running', `loop=${loopState} idle without attention stays running`);
    }
  }
});

test('73B goal truly finished (active=false) or archived classifies completed', () => {
  assert.equal(classifyState(withGoal(finished('a'), goal({ active: false }))), 'completed');
  assert.equal(classifyState(withGoal(finished('a'), goal({ archivedAt: '2026-12-20T09:00:00Z' }))), 'completed');
});

test('73B goal stalled releases suppression and classifies completed for human intervention', () => {
  const g = goal({ loop: { state: 'stalled', reason: 'max_continuations' } });
  assert.equal(classifyState(withGoal(finished('a'), g)), 'completed');
  assert.equal(readActiveUnstalledGoal(withGoal(finished('a'), g)), null);
});

test('73B silent draft goal (active, no loop, no attention) classifies null, never occupies the island', () => {
  const g = goal();
  assert.equal(classifyState(withGoal({ id: 'a', status: 'idle', requiresAttention: false, labels: {} }, g)), null);
  assert.deepEqual(readActiveUnstalledGoal(withGoal({ id: 'a', status: 'idle', labels: {} }, g)), { loopState: null });
});

test('R64 官方 needs_input/failed 优先于目标胶囊；已读 status=error 不再自行报错', () => {
  const g = goal({ loop: { state: 'running' } });
  assert.equal(classifyState(withGoal({ ...finished('a'), pendingPermissions: [{ id: 'p' }] }, g)), 'waiting');
  assert.equal(classifyState(withGoal({ ...finished('a'), requiresAttention: true, attentionReason: 'permission' }, g)), 'waiting');
  // 官方 failed 只认未读 error（requiresAttention=true + reason=error）。status=error
  // 但注意力仍是 finished 时落 attention 桶；status error 已读属 done。不再仅凭 status 判错。
  assert.equal(classifyState(withGoal({ ...finished('a'), status: 'error' }, g)), 'completed');
  assert.equal(classifyState(withGoal({ ...finished('a'), requiresAttention: true, attentionReason: 'error' }, g)), 'error');
});

test('73B malformed/missing goal metadata never throws and degrades to normal-session classification', () => {
  // Invalid goal shapes degrade to normal-session classification.
  const invalid = [
    undefined, null, 'str', 42, [],
    { active: 'true' }, { active: true, archivedAt: '2026-12-20T09:00:00Z' },
  ];
  for (const g of invalid) {
    const agent = { ...finished('a'), metadata: { 'session-workbench-goal': g } };
    assert.equal(classifyState(agent), 'completed', `invalid ${JSON.stringify(g)} treated as normal session`);
    assert.doesNotThrow(() => readActiveUnstalledGoal(agent));
  }
  // Live goal with missing/unknown loop state: still an intermediate round when finished.
  const unknownLoop = [
    { active: true, loop: null }, { active: true, loop: 'str' }, { active: true, loop: { state: 123 } },
    { active: true, loop: { state: 'paused' } },
  ];
  for (const g of unknownLoop) {
    const agent = { ...finished('a'), metadata: { 'session-workbench-goal': g } };
    assert.equal(classifyState(agent), 'running', `unknown loop ${JSON.stringify(g)} stays running when finished`);
    assert.deepEqual(readActiveUnstalledGoal(agent), { loopState: null });
  }
  for (const metadata of [undefined, null, 'str', 42, []]) {
    assert.doesNotThrow(() => readActiveUnstalledGoal({ ...finished('a'), metadata }));
    assert.equal(classifyState({ ...finished('a'), metadata }), 'completed');
  }
  assert.equal(readActiveUnstalledGoal(finished('a')), null);
  assert.equal(readActiveUnstalledGoal(withGoal(finished('a'), goal({ active: false }))), null);
  assert.deepEqual(readActiveUnstalledGoal(withGoal(finished('a'), goal({ loop: { state: 'waiting' } }))), { loopState: 'waiting' });
  assert.deepEqual(readActiveUnstalledGoal(withGoal(finished('a'), goal({ loop: { state: 'resuming' } }))), { loopState: 'resuming' });
  assert.deepEqual(readActiveUnstalledGoal(withGoal(finished('a'), goal({ loop: { state: 'running' } }))), { loopState: 'running' });
});

// --- Tracker: zero-delay semantics (original SessionTracker, no settle window) ------------------

test('73B goal intermediate idle+finished holds running at 1s/10s/60s with zero transitions', () => {
  const t = new SessionTracker();
  const g = goal({ loop: { state: 'running' } });
  t.reconcile([withGoal(running('a'), g)], T0);
  for (const dt of [1000, 10000, 60000]) {
    const r = t.reconcile([withGoal(finished('a'), g)], T0 + dt);
    assert.equal(r.sessions[0].state, 'running', `dt=${dt}`);
    assert.deepEqual(r.transitions, [], `dt=${dt}`);
    assert.equal(r.changed, false, `dt=${dt}`);
  }
});

test('73B goal completion race: active=true then active=false fires completed immediately (0 delay)', () => {
  const t = new SessionTracker();
  t.reconcile([withGoal(running('a'), goal({ loop: { state: 'running' } }))], T0);
  const mid = t.reconcile([withGoal(finished('a'), goal({ loop: { state: 'running' } }))], T0 + 1000);
  assert.equal(mid.sessions[0].state, 'running');
  assert.deepEqual(mid.transitions, []);
  const done = t.reconcile([withGoal(finished('a'), goal({ active: false }))], T0 + 2000);
  assert.equal(done.sessions[0].state, 'completed');
  assert.equal(done.transitions.length, 1, 'no artificial delay: transition on the same reconcile');
  assert.equal(done.transitions[0].from, 'running');
  assert.equal(done.transitions[0].to, 'completed');
});

test('73B stalled goal releases completed immediately (0 delay)', () => {
  const t = new SessionTracker();
  const stalled = goal({ loop: { state: 'stalled', reason: 'max_continuations' } });
  t.reconcile([running('a')], T0);
  const r = t.reconcile([withGoal(finished('a'), stalled)], T0 + 1000);
  assert.equal(r.transitions.length, 1);
  assert.equal(r.transitions[0].to, 'completed');
});

test('73B non-goal running->completed keeps the existing immediate 0-delay transition', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  const r = t.reconcile([finished('a')], T0 + 5000);
  assert.equal(r.transitions.length, 1);
  assert.equal(r.transitions[0].from, 'running');
  assert.equal(r.transitions[0].to, 'completed');
  assert.equal(r.sessions[0].since, new Date(T0 + 5000).toISOString());
});

// --- Reporter end-to-end with fake clock: zero-delay alerting -------------------------------------

function fakeTimers() {
  const timeouts = new Map();
  const intervals = new Map();
  let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    flushTimeouts() { const fns = [...timeouts.values()].map((t) => t.fn); timeouts.clear(); fns.forEach((fn) => fn()); },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
  };
}

function harness(initialAgents) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const timers = fakeTimers();
  let nowMs = T0;
  const current = { status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'x', relayHosts: '' } };
  const settings = { read: async () => current, subscribe: () => () => {} };
  const daemon = {
    api: {
      agents: {
        list: async (opts) => {
          if (opts && opts.subscribe) {
            const entries = agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_fix73b',
              subscription: {
                subscriptionId: 'sub_fix73b',
                subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId: 'sub_fix73b' }); return () => {}; },
                release: async () => {},
              },
            };
          }
        return { entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null } };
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
    now: () => nowMs,
    readServerId: async () => 'srv_ABC',
  });
  return {
    reporter, timers, calls,
    setNow(ms) { nowMs = ms; },
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    states() { return calls.filter((c) => c.url.includes('/api/states/')); },
  };
}

test('73B reporter: goal intermediate rounds produce zero completion POSTs at 1s/10s/60s', async () => {
  const g = goal({ loop: { state: 'running' } });
  const h = harness([withGoal(running('a'), g)]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  const before = h.calls.length;
  assert.equal(h.states()[0].body.attributes.sessions[0].state, 'running');
  for (const dt of [1000, 10000, 60000]) {
    h.setNow(T0 + dt);
    h.upsert(withGoal(finished('a'), g));
    await tick();
    assert.equal(h.calls.length, before, `dt=${dt}: no extra POST`);
  }
  assert.ok(h.states().every((s) => s.body.attributes.alert_token === ''), 'no alert token ever');
  h.reporter.stop();
});

test('73B reporter: goal completion race emits exactly one completed alert_token immediately (0 delay)', async () => {
  const h = harness([withGoal(running('a'), goal({ loop: { state: 'running' } }))]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(withGoal(finished('a'), goal({ loop: { state: 'running' } })));
  await tick();
  assert.equal(h.states().length, 1, 'intermediate round: no alert');
  h.setNow(T0 + 1000);
  h.upsert(withGoal(finished('a'), goal({ active: false })));
  await tick();
  assert.equal(h.states().length, 2, 'confirmed completion POSTs on the same update, no settle delay');
  const token = h.states()[1].body.attributes.alert_token;
  assert.notEqual(token, '');
  assert.equal(h.states()[1].body.attributes.sessions[0].state, 'completed');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[2].body.attributes.alert_token, token, 'heartbeat keeps the confirmed token, no second alert');
  h.reporter.stop();
});

test('73B reporter: stalled goal releases a completed alert immediately (0 delay)', async () => {
  const stalled = goal({ loop: { state: 'stalled', reason: 'max_continuations' } });
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(withGoal(finished('a'), stalled));
  await tick();
  assert.equal(h.states().length, 2, 'stalled alerts without any window');
  assert.notEqual(h.states()[1].body.attributes.alert_token, '');
  assert.equal(h.states()[1].body.attributes.sessions[0].state, 'completed');
  h.reporter.stop();
});

test('73B reporter: silent draft goal never occupies the island', async () => {
  const h = harness([withGoal({ id: 'a', title: 'a', status: 'idle', requiresAttention: false, labels: {} }, goal())]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  // Zero active sessions: no change-driven POST; the heartbeat carries the empty snapshot.
  assert.equal(h.states().length, 0);
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[0].body.state, '0');
  assert.deepEqual(h.states()[0].body.attributes.sessions, []);
  assert.equal(h.states()[0].body.attributes.alert_token, '');
  h.reporter.stop();
});

test('R64 reporter: 目标模式中官方 needs_input/failed 仍立即告警（0ms）', async () => {
  const g = goal({ loop: { state: 'running' } });
  for (const [agent, state] of [
    [withGoal({ ...finished('a'), requiresAttention: true, attentionReason: 'permission' }, g), 'waiting'],
    [withGoal({ ...finished('a'), requiresAttention: true, attentionReason: 'error' }, g), 'error'],
  ]) {
    const h = harness([withGoal(running('a'), g)]);
    await h.reporter.start();
    h.timers.flushTimeouts();
    await tick();
    h.upsert(agent);
    await tick();
    assert.equal(h.states().length, 2, `${state} posted without waiting for any window`);
    assert.notEqual(h.states()[1].body.attributes.alert_token, '');
    assert.equal(h.states()[1].body.attributes.sessions[0].state, state);
    h.reporter.stop();
  }
});

test('73B reporter: non-goal running->completed keeps immediate 0-delay alert', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(finished('a'));
  await tick();
  assert.equal(h.states().length, 2, 'normal completion still flushes immediately');
  assert.notEqual(h.states()[1].body.attributes.alert_token, '');
  assert.equal(h.states()[1].body.attributes.sessions[0].state, 'completed');
  assert.equal(h.timers.pendingTimeouts(), 0, 'no settle/debounce timer left behind');
  h.reporter.stop();
});
