// Dispatch 73-B red baselines: goal-mode (session-workbench) intermediate rounds must never
// notify "completed", and a generic 3s running->completed settle window must absorb transient
// completions. These FAIL before the fix (semantic layer + settle layer).
// Host contract (verified by dispatch): Paseo 0.22.0 agent_update / fullList entries carry the
// full agent.metadata, so metadata["session-workbench-goal"] is readable on both paths.
// Note: the SDK status enum is initializing/idle/running/error/closed (no "completed"); a truly
// finished goal arrives as idle + attention finished + goal.active=false, which is what the
// race test below feeds (dispatch 73-B §4.2.2 intent).
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyState, readActiveUnstalledGoal } from '../server/classify.ts';
import { SessionTracker, COMPLETED_SETTLE_MS } from '../server/transitions.ts';
import { createReporter, HEARTBEAT_MS } from '../server/reporter.ts';

const tick = () => new Promise((r) => setImmediate(r));
const T0 = Date.parse('2026-12-20T10:00:00Z');

const goal = (over = {}) => ({ active: true, archivedAt: null, ...over });
const withGoal = (agent, g) => ({ ...agent, metadata: { 'session-workbench-goal': g } });
const running = (id, over = {}) => ({ id, title: id, status: 'running', labels: {}, ...over });
const finished = (id, over = {}) => ({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, ...over });
const read = (id) => ({ id, title: id, status: 'idle', labels: {} });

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

test('73B waiting/error outrank goal-mode suppression (0ms alert priority)', () => {
  const g = goal({ loop: { state: 'running' } });
  assert.equal(classifyState(withGoal({ ...finished('a'), pendingPermissions: [{ id: 'p' }] }, g)), 'waiting');
  assert.equal(classifyState(withGoal({ ...finished('a'), requiresAttention: true, attentionReason: 'permission' }, g)), 'waiting');
  assert.equal(classifyState(withGoal({ ...finished('a'), status: 'error' }, g)), 'error');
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

// --- Layer 2: tracker settle window -------------------------------------------------------------

test('73B goal intermediate idle+finished holds running at 1s/10s/60s with zero transitions and no settle deadline', () => {
  const t = new SessionTracker();
  const g = goal({ loop: { state: 'running' } });
  t.reconcile([withGoal(running('a'), g)], T0);
  for (const dt of [1000, 10000, 60000]) {
    const r = t.reconcile([withGoal(finished('a'), g)], T0 + dt);
    assert.equal(r.sessions[0].state, 'running', `dt=${dt}`);
    assert.deepEqual(r.transitions, [], `dt=${dt}`);
    assert.equal(r.nextSettleAtMs, null, `dt=${dt}`);
    assert.equal(r.changed, false, `dt=${dt}`);
  }
});

test('73B goal completion race: active=true then active=false confirms exactly one completed after the 3s window', () => {
  const t = new SessionTracker();
  t.reconcile([withGoal(running('a'), goal({ loop: { state: 'running' } }))], T0);
  const mid = t.reconcile([withGoal(finished('a'), goal({ loop: { state: 'running' } }))], T0 + 1000);
  assert.equal(mid.sessions[0].state, 'running');
  assert.deepEqual(mid.transitions, []);
  const done = t.reconcile([withGoal(finished('a'), goal({ active: false }))], T0 + 2000);
  assert.equal(done.sessions[0].state, 'running', 'still inside the window started at firstSeen');
  assert.deepEqual(done.transitions, []);
  // The settle window starts at the first raw-completed frame (active=false), not the semantic round end.
  assert.equal(done.nextSettleAtMs, T0 + 2000 + COMPLETED_SETTLE_MS);
  const confirmed = t.reconcile([withGoal(finished('a'), goal({ active: false }))], T0 + 5000);
  assert.equal(confirmed.sessions[0].state, 'completed');
  assert.equal(confirmed.transitions.length, 1);
  assert.equal(confirmed.transitions[0].from, 'running');
  assert.equal(confirmed.transitions[0].to, 'completed');
  assert.equal(confirmed.nextSettleAtMs, null);
});

test('73B stalled goal releases completed after the 3s window', () => {
  const t = new SessionTracker();
  const stalled = goal({ loop: { state: 'stalled', reason: 'max_continuations' } });
  t.reconcile([running('a')], T0);
  const mid = t.reconcile([withGoal(finished('a'), stalled)], T0 + 1000);
  assert.equal(mid.sessions[0].state, 'running');
  assert.deepEqual(mid.transitions, []);
  const confirmed = t.reconcile([withGoal(finished('a'), stalled)], T0 + 4000);
  assert.equal(confirmed.transitions.length, 1);
  assert.equal(confirmed.transitions[0].to, 'completed');
});

test('73B transient completed->running within 3s: zero transitions, since preserved, pending cleared', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  const mid = t.reconcile([finished('a')], T0 + 1000);
  assert.equal(mid.sessions[0].state, 'running');
  assert.equal(mid.sessions[0].since, new Date(T0).toISOString());
  assert.deepEqual(mid.transitions, []);
  assert.equal(mid.nextSettleAtMs, T0 + 1000 + COMPLETED_SETTLE_MS);
  const back = t.reconcile([running('a')], T0 + 2000);
  assert.deepEqual(back.transitions, []);
  assert.equal(back.nextSettleAtMs, null);
  assert.equal(back.sessions[0].since, new Date(T0).toISOString());
  const again = t.reconcile([finished('a')], T0 + 2500);
  assert.deepEqual(again.transitions, []);
  const viewed = t.reconcile([read('a')], T0 + 2800);
  assert.deepEqual(viewed.transitions, []);
  assert.equal(viewed.sessions.length, 0);
  assert.equal(viewed.nextSettleAtMs, null);
});

test('73B transient completed->waiting/error inside the window alerts immediately (0ms)', () => {
  for (const [agent, state] of [
    [{ ...finished('a'), requiresAttention: true, attentionReason: 'permission' }, 'waiting'],
    [{ ...finished('a'), status: 'error' }, 'error'],
  ]) {
    const t = new SessionTracker();
    t.reconcile([running('a')], T0);
    t.reconcile([finished('a')], T0 + 1000);
    const r = t.reconcile([agent], T0 + 1500);
    assert.equal(r.transitions.length, 1);
    assert.equal(r.transitions[0].to, state);
    assert.equal(r.nextSettleAtMs, null);
  }
});

test('73B completed->null (viewed) inside the window drops silently and clears the deadline', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  t.reconcile([finished('a')], T0 + 1000);
  const r = t.reconcile([read('a')], T0 + 1500);
  assert.deepEqual(r.transitions, []);
  assert.equal(r.sessions.length, 0);
  assert.equal(r.nextSettleAtMs, null);
});

test('73B non-running prev states and boot seed are unaffected by the settle window', () => {
  const t = new SessionTracker();
  const seed = t.reconcile([finished('a')], T0);
  assert.equal(seed.sessions[0].state, 'completed');
  assert.deepEqual(seed.transitions, []);
  assert.equal(seed.nextSettleAtMs, null);
  const t2 = new SessionTracker();
  t2.reconcile([{ ...finished('a'), requiresAttention: true, attentionReason: 'permission' }], T0);
  const r = t2.reconcile([finished('a')], T0 + 100);
  assert.equal(r.transitions.length, 1, 'waiting->completed stays immediate');
  assert.equal(r.transitions[0].to, 'completed');
});

test('73B completedSettleMs option is honored and earliest deadline wins across sessions', () => {
  const t = new SessionTracker({ completedSettleMs: 500 });
  t.reconcile([running('a'), running('b')], T0);
  const r1 = t.reconcile([finished('a'), running('b')], T0 + 1000);
  assert.equal(r1.nextSettleAtMs, T0 + 1500);
  const r2 = t.reconcile([finished('a'), finished('b')], T0 + 1200);
  assert.equal(r2.nextSettleAtMs, T0 + 1500, 'earliest deadline kept');
  const r3 = t.reconcile([finished('a'), finished('b')], T0 + 1500);
  assert.equal(r3.transitions.length, 1);
  assert.equal(r3.transitions[0].agent_id, 'a');
  assert.equal(r3.nextSettleAtMs, T0 + 1700);
  const r4 = t.reconcile([finished('a'), finished('b')], T0 + 1700);
  assert.equal(r4.transitions.length, 1);
  assert.equal(r4.transitions[0].agent_id, 'b');
  assert.equal(r4.nextSettleAtMs, null);
});

// --- Reporter end-to-end with fake clock ---------------------------------------------------------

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
    fireTimeout(ms) {
      const fns = [];
      for (const [h, t] of [...timeouts.entries()]) {
        if (t.ms === ms) { timeouts.delete(h); fns.push(t.fn); }
      }
      fns.forEach((fn) => fn());
    },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
    pendingDelays: () => [...timeouts.values()].map((t) => t.ms),
  };
}

function harness(initialAgents) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const timers = fakeTimers();
  let nowMs = T0;
  let current = { status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'x', relayHosts: '' } };
  const settings = { read: async () => current, subscribe: () => () => {} };
  const daemon = {
    api: {
      agents: {
        list: async (opts) => {
          if (opts && opts.subscribe) {
            return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, subscription: { subscribe(o) { observer = o; return () => {}; }, release: async () => {} } };
          }
          return { entries: agents.map((a) => ({ agent: a })), pageInfo: { hasMore: false, nextCursor: null } };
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

test('73B reporter: goal completion race emits exactly one completed alert_token after the 3s window', async () => {
  const h = harness([withGoal(running('a'), goal({ loop: { state: 'running' } }))]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(withGoal(finished('a'), goal({ loop: { state: 'running' } })));
  await tick();
  h.setNow(T0 + 1000);
  h.upsert(withGoal(finished('a'), goal({ active: false })));
  await tick();
  assert.equal(h.states().length, 1, 'no alert inside the window');
  h.setNow(T0 + 5000);
  h.timers.fireTimeout(COMPLETED_SETTLE_MS);
  await tick();
  assert.equal(h.states().length, 2, 'exactly one confirmed completion POST');
  const token = h.states()[1].body.attributes.alert_token;
  assert.notEqual(token, '');
  assert.equal(h.states()[1].body.attributes.sessions[0].state, 'completed');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[2].body.attributes.alert_token, token, 'heartbeat keeps the confirmed token, no second alert');
  h.reporter.stop();
});

test('73B reporter: stalled goal releases a completed alert after the 3s window', async () => {
  const stalled = goal({ loop: { state: 'stalled', reason: 'max_continuations' } });
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(withGoal(finished('a'), stalled));
  await tick();
  assert.equal(h.states().length, 1);
  h.setNow(T0 + 3000);
  h.timers.fireTimeout(COMPLETED_SETTLE_MS);
  await tick();
  assert.equal(h.states().length, 2);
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

test('73B reporter: waiting/error during goal mode alert immediately (0ms)', async () => {
  const g = goal({ loop: { state: 'running' } });
  for (const [agent, state] of [
    [withGoal({ ...finished('a'), requiresAttention: true, attentionReason: 'permission' }, g), 'waiting'],
    [withGoal({ ...finished('a'), status: 'error' }, g), 'error'],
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

test('73B reporter: non-goal running->completed->running within 3s posts zero alerts; ->read drops silently', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(finished('a'));
  await tick();
  assert.equal(h.states().length, 1, 'transient completion suppressed');
  h.setNow(T0 + 1000);
  h.upsert(running('a'));
  await tick();
  assert.equal(h.states().length, 1, 'recovery inside window: zero POST');
  h.upsert(finished('a'));
  await tick();
  h.setNow(T0 + 2000);
  h.upsert(read('a'));
  await tick();
  assert.equal(h.states().length, 1, 'viewed inside window: no alert');
  h.timers.flushTimeouts();
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.state, '0');
  assert.equal(last.body.attributes.alert_token, '');
  h.reporter.stop();
});

test('73B reporter: stop() clears the settle timer, advancing the clock afterwards posts nothing', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(finished('a'));
  await tick();
  assert.ok(h.timers.pendingDelays().includes(COMPLETED_SETTLE_MS), 'settle timer pending before stop');
  const before = h.calls.length;
  h.reporter.stop();
  assert.equal(h.timers.pendingTimeouts(), 0, 'no pending timers after stop');
  h.setNow(T0 + 60000);
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.calls.length, before, 'zero POST after stop even past the settle deadline');
});
