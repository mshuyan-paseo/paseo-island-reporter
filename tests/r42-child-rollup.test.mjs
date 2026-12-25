// Dispatch 123-R42: local active/waiting child rollup to main session and stale finished suppression.
// Uses namespace import for server/filter.ts so the red baseline runs every test against the old
// code without failing at ESM link time on missing resolveLocalParentId.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as filterMod from '../server/filter.ts';
import { classifyState } from '../server/classify.ts';
import { SessionTracker } from '../server/transitions.ts';
import { createReporter, HEARTBEAT_MS } from '../server/reporter.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const T0 = Date.parse('2026-12-21T10:00:00Z');
const T_DISPATCH = '2026-12-21T10:00:05.000Z';
const T_FINAL = '2026-12-21T10:02:00.000Z';

const mainRunning = (id, over = {}) => ({ id, title: id, status: 'running', labels: {}, pendingPermissions: [], ...over });
const mainFinished = (id, over = {}) => ({
  id,
  title: id,
  status: 'idle',
  waitingOn: 0,
  requiresAttention: true,
  attentionReason: 'finished',
  labels: {},
  pendingPermissions: [],
  ...over,
});
const mainRead = (id, over = {}) => ({
  id,
  title: id,
  status: 'idle',
  waitingOn: 0,
  requiresAttention: false,
  attentionReason: null,
  labels: {},
  pendingPermissions: [],
  ...over,
});
const localChild = (id, parentId, over = {}) => ({
  id,
  title: id,
  status: 'running',
  labels: { 'paseo.parent-agent-id': parentId, 'dsh-orchestrator.role': 'worker' },
  pendingPermissions: [],
  ...over,
});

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
  };
}

function harness(initialAgents, serverId = 'srv_HOME') {
  let observer = null;
  const calls = [];
  const timers = fakeTimers();
  let nowMs = T0;
  const current = {
    status: 'ready',
    revision: 'r1',
    values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'home-pc', relayHosts: '' },
  };
  const settings = { read: async () => current, subscribe: () => () => {} };
  const fullEntries = () => initialAgents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (opts) => {
          if (opts && opts.subscribe) {
            const entries = fullEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_r42',
              subscription: {
                subscriptionId: 'sub_r42',
                subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId: 'sub_r42' }); return () => {}; },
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
    now: () => nowMs,
    readServerId: async () => serverId,
  });
  return {
    reporter,
    timers,
    calls,
    setNow(ms) { nowMs = ms; },
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    states() { return calls.filter((c) => c.url.includes('/api/states/')); },
    events() { return calls.filter((c) => c.url.includes('/api/events/')); },
  };
}

test('R42-00: resolveLocalParentId resolves local parent and isolates cross-host parent-server-id', () => {
  assert.equal(typeof filterMod.resolveLocalParentId, 'function', 'resolveLocalParentId must be exported');
  const resolveLocalParentId = filterMod.resolveLocalParentId;

  const both = {
    id: 'c1',
    status: 'running',
    parentAgentId: '  parent-direct  ',
    labels: { 'paseo.parent-agent-id': 'parent-label' },
  };
  assert.equal(resolveLocalParentId(both, 'srv_HOME'), 'parent-direct');
  assert.equal(filterMod.isMainSession(both), false);

  const blankDirect = {
    id: 'c2',
    status: 'running',
    parentAgentId: '   ',
    labels: { 'paseo.parent-agent-id': '  parent-label  ' },
  };
  assert.equal(resolveLocalParentId(blankDirect, 'srv_HOME'), 'parent-label');
  assert.equal(filterMod.isMainSession(blankDirect), false);

  const crossHost = {
    id: 'c3',
    status: 'running',
    parentAgentId: 'parent-direct',
    labels: { 'paseo.parent-agent-id': 'parent-label', 'paseo.parent-server-id': ' srv_REMOTE ' },
  };
  assert.equal(resolveLocalParentId(crossHost, 'srv_HOME'), null);
  assert.equal(filterMod.isMainSession(crossHost), false);

  const sameHost = {
    id: 'c4',
    status: 'running',
    labels: { 'paseo.parent-agent-id': 'parent-label', 'paseo.parent-server-id': ' srv_HOME ' },
  };
  assert.equal(resolveLocalParentId(sameHost, 'srv_HOME'), 'parent-label');
  assert.equal(filterMod.isMainSession(sameHost), false);

  const noServerLabel = {
    id: 'c5',
    status: 'running',
    labels: { 'paseo.parent-agent-id': 'parent-label' },
  };
  assert.equal(resolveLocalParentId(noServerLabel, 'srv_HOME'), 'parent-label');
  assert.equal(resolveLocalParentId(noServerLabel), 'parent-label');
  assert.equal(filterMod.isMainSession(noServerLabel), false);

  const root = { id: 'm1', status: 'idle', labels: {} };
  assert.equal(resolveLocalParentId(root, 'srv_HOME'), null);
  assert.equal(filterMod.isMainSession(root), true);
});

test('R42-01: main idle+waitingOn=0+finished with local running dsh-orchestrator worker classifies running and emits 0 completion alerts', () => {
  const main = mainFinished('ca26e54e', { title: 'TV HDMI main', attentionTimestamp: '2026-12-21T10:00:00Z' });
  const worker = localChild('d4e3c8e3', 'ca26e54e', { title: 'HDMI CEC worker' });

  assert.equal(classifyState(main, { hasActiveChild: true }), 'running');

  const t = new SessionTracker();
  t.reconcile([mainRunning('ca26e54e', { title: 'TV HDMI main' })], T0, 'srv_HOME');
  const r = t.reconcile([main, worker], T0 + 5000, 'srv_HOME');
  assert.equal(r.sessions.length, 1);
  assert.equal(r.sessions[0].id, 'ca26e54e');
  assert.equal(r.sessions[0].state, 'running');
  assert.deepEqual(r.transitions, []);
  assert.equal(r.changed, false);
});

test('R42-02: viewing main clears requiresAttention while local child still runs keeps main running and counted', () => {
  const main = mainRead('ca26e54e');
  const activeVariants = [
    localChild('d4e3c8e3', 'ca26e54e', { status: 'running' }),
    localChild('d4e3c8e4', 'ca26e54e', { status: 'initializing' }),
    localChild('d4e3c8e5', 'ca26e54e', { status: 'idle', waitingOn: 1 }),
  ];

  for (const child of activeVariants) {
    const t = new SessionTracker();
    t.reconcile([mainRunning('ca26e54e')], T0, 'srv_HOME');
    const r = t.reconcile([main, child], T0 + 5000, 'srv_HOME');
    assert.equal(r.sessions.length, 1, `child status=${child.status} waitingOn=${child.waitingOn ?? 0}`);
    assert.equal(r.sessions[0].id, 'ca26e54e');
    assert.equal(r.sessions[0].state, 'running');
    assert.deepEqual(r.transitions, []);
  }
});

test('R42-03: stale finished suppressed when child ends before wake, real completion alerts immediately (0ms)', () => {
  const t = new SessionTracker();
  t.reconcile([mainRunning('m1')], T0, 'srv_HOME');

  // Main dispatched worker and ended turn with old attentionTimestamp T_DISPATCH.
  const whileRunning = t.reconcile([
    mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
    localChild('c1', 'm1', { status: 'running' }),
  ], T0 + 5000, 'srv_HOME');
  assert.equal(whileRunning.sessions.length, 1);
  assert.equal(whileRunning.sessions[0].state, 'running');
  assert.deepEqual(whileRunning.transitions, []);

  // Gap: child just ended (idle), main still carries stale T_DISPATCH -> suppress fake completion.
  const gap1 = t.reconcile([
    mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
    localChild('c1', 'm1', { status: 'idle', waitingOn: 0 }),
  ], T0 + 8000, 'srv_HOME');
  assert.deepEqual(gap1.sessions, []);
  assert.deepEqual(gap1.transitions, []);

  // Repeated reconcile with identical stale snapshot still emits 0 alerts.
  const gap2 = t.reconcile([
    mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
    localChild('c1', 'm1', { status: 'idle', waitingOn: 0 }),
  ], T0 + 9000, 'srv_HOME');
  assert.deepEqual(gap2.sessions, []);
  assert.deepEqual(gap2.transitions, []);

  // Main wakes up and genuinely finishes with new attentionTimestamp -> 0ms completed alert.
  const wake = t.reconcile([
    mainRunning('m1'),
    localChild('c1', 'm1', { status: 'idle', waitingOn: 0 }),
  ], T0 + 10000, 'srv_HOME');
  assert.equal(wake.sessions[0].state, 'running');
  assert.deepEqual(wake.transitions, []);

  const done = t.reconcile([
    mainFinished('m1', { attentionTimestamp: T_FINAL }),
    localChild('c1', 'm1', { status: 'idle', waitingOn: 0 }),
  ], T0 + 12000, 'srv_HOME');
  assert.equal(done.sessions.length, 1);
  assert.equal(done.sessions[0].state, 'completed');
  assert.equal(done.transitions.length, 1);
  assert.equal(done.transitions[0].from, 'running');
  assert.equal(done.transitions[0].to, 'completed');

  // Even without an intermediate running frame, a new attentionTimestamp fires immediately (0ms).
  const t2 = new SessionTracker();
  t2.reconcile([mainRunning('m2')], T0, 'srv_HOME');
  t2.reconcile([
    mainFinished('m2', { attentionTimestamp: T_DISPATCH }),
    localChild('c2', 'm2', { status: 'running' }),
  ], T0 + 1000, 'srv_HOME');
  const directDone = t2.reconcile([
    mainFinished('m2', { attentionTimestamp: T_FINAL }),
    localChild('c2', 'm2', { status: 'idle', waitingOn: 0 }),
  ], T0 + 2000, 'srv_HOME');
  assert.equal(directDone.sessions.length, 1);
  assert.equal(directDone.sessions[0].state, 'completed');
  assert.equal(directDone.transitions.length, 1);
  assert.equal(directDone.transitions[0].to, 'completed');

  // If main disappears and later reappears as a new session with the same timestamp, no stale suppression lingers.
  const t3 = new SessionTracker();
  t3.reconcile([
    mainFinished('m3', { attentionTimestamp: T_DISPATCH }),
    localChild('c3', 'm3', { status: 'running' }),
  ], T0, 'srv_HOME');
  t3.reconcile([], T0 + 1000, 'srv_HOME');
  const fresh = t3.reconcile([mainFinished('m3', { attentionTimestamp: T_DISPATCH })], T0 + 2000, 'srv_HOME');
  assert.equal(fresh.sessions.length, 1);
  assert.equal(fresh.sessions[0].state, 'completed');
  assert.equal(fresh.transitions.length, 1);
  assert.equal(fresh.transitions[0].from, 'none');
  assert.equal(fresh.transitions[0].to, 'completed');
});

test('R42-04: child pending permission escalates main to waiting alert and recovers to running after approval', () => {
  const cases = [
    localChild('c1', 'm1', { status: 'running', pendingPermissions: [{ id: 'p1' }] }),
    localChild('c2', 'm1', { status: 'idle', requiresAttention: true, attentionReason: 'permission' }),
  ];

  for (const waitingChild of cases) {
    const t = new SessionTracker();
    t.reconcile([mainRunning('m1')], T0, 'srv_HOME');
    t.reconcile([
      mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
      localChild(waitingChild.id, 'm1', { status: 'running' }),
    ], T0 + 1000, 'srv_HOME');

    const waitRes = t.reconcile([
      mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
      waitingChild,
    ], T0 + 2000, 'srv_HOME');
    assert.equal(waitRes.sessions.length, 1);
    assert.equal(waitRes.sessions[0].state, 'waiting');
    assert.equal(waitRes.transitions.length, 1);
    assert.equal(waitRes.transitions[0].from, 'running');
    assert.equal(waitRes.transitions[0].to, 'waiting');

    const resumed = t.reconcile([
      mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
      localChild(waitingChild.id, 'm1', { status: 'running', pendingPermissions: [], requiresAttention: false, attentionReason: null }),
    ], T0 + 3000, 'srv_HOME');
    assert.equal(resumed.sessions.length, 1);
    assert.equal(resumed.sessions[0].state, 'running');
    assert.deepEqual(resumed.transitions, []);

    const gap = t.reconcile([
      mainFinished('m1', { attentionTimestamp: T_DISPATCH }),
      localChild(waitingChild.id, 'm1', { status: 'idle', waitingOn: 0 }),
    ], T0 + 4000, 'srv_HOME');
    assert.deepEqual(gap.sessions, []);
    assert.deepEqual(gap.transitions, []);
  }
});

test('R42-05: multi-level descendant chain aggregates to root main and cyclic parent labels never loop infinitely', () => {
  const t = new SessionTracker();
  const chainRunning = t.reconcile([
    mainRead('root'),
    localChild('child', 'root', { status: 'idle', waitingOn: 0 }),
    localChild('grandchild', 'child', { status: 'running' }),
    // Cycles and dangling parent references
    localChild('cycA', 'cycB', { status: 'running' }),
    localChild('cycB', 'cycA', { status: 'running' }),
    localChild('selfC', 'selfC', { status: 'running' }),
    localChild('orphanD', 'missingParent', { status: 'running' }),
  ], T0, 'srv_HOME');

  assert.equal(chainRunning.sessions.length, 1);
  assert.equal(chainRunning.sessions[0].id, 'root');
  assert.equal(chainRunning.sessions[0].state, 'running');

  const chainWaiting = t.reconcile([
    mainRead('root'),
    localChild('child', 'root', { status: 'idle', waitingOn: 0 }),
    localChild('grandchild', 'child', { status: 'idle', pendingPermissions: [{ id: 'perm-g' }] }),
    localChild('cycA', 'cycB', { status: 'running' }),
    localChild('cycB', 'cycA', { status: 'running' }),
  ], T0 + 1000, 'srv_HOME');
  assert.equal(chainWaiting.sessions.length, 1);
  assert.equal(chainWaiting.sessions[0].id, 'root');
  assert.equal(chainWaiting.sessions[0].state, 'waiting');
  assert.equal(chainWaiting.transitions.length, 1);
  assert.equal(chainWaiting.transitions[0].to, 'waiting');
});

test('R42-06: closed, archived, background, error, plain idle, and cross-host children never pull up main', () => {
  assert.equal(typeof filterMod.resolveLocalParentId, 'function', 'resolveLocalParentId must be exported');
  const crossHostChild = {
    id: 'cross-1',
    title: 'cross-1',
    status: 'running',
    labels: { 'paseo.parent-agent-id': 'ca26e54e', 'paseo.parent-server-id': 'srv_remote' },
  };
  assert.equal(filterMod.resolveLocalParentId(crossHostChild, 'srv_home'), null);
  assert.equal(filterMod.resolveLocalParentId(crossHostChild, 'srv_remote'), 'ca26e54e');

  const nonQualifyingChildren = [
    // Reproduces home-pc old closed child 58c09d82
    localChild('58c09d82', 'ca26e54e', { status: 'closed' }),
    localChild('arch-1', 'ca26e54e', { status: 'running', archivedAt: '2026-12-21T09:00:00Z' }),
    localChild('bg-1', 'ca26e54e', { status: 'running', background: true }),
    localChild('err-1', 'ca26e54e', { status: 'error' }),
    localChild('err-2', 'ca26e54e', { status: 'idle', requiresAttention: true, attentionReason: 'error' }),
    localChild('idle-1', 'ca26e54e', { status: 'idle', waitingOn: 0 }),
    crossHostChild,
  ];

  const tRead = new SessionTracker();
  const rRead = tRead.reconcile([mainRead('ca26e54e'), ...nonQualifyingChildren], T0, 'srv_home');
  assert.deepEqual(rRead.sessions, []);

  const tDone = new SessionTracker();
  tDone.reconcile([mainRunning('ca26e54e')], T0, 'srv_home');
  const rDone = tDone.reconcile([mainFinished('ca26e54e', { attentionTimestamp: T_FINAL }), ...nonQualifyingChildren], T0 + 1000, 'srv_home');
  assert.equal(rDone.sessions.length, 1);
  assert.equal(rDone.sessions[0].state, 'completed');
  assert.equal(rDone.transitions.length, 1);
  assert.equal(rDone.transitions[0].to, 'completed');
});

test('R42-07: 官方 needs_input/failed 优先于子会话聚合；已读 error 属官方 done，可被子会话等待/活动覆盖', () => {
  assert.equal(classifyState(mainFinished('m1')), 'completed');
  assert.equal(classifyState(mainFinished('m1'), { suppressStaleFinished: true }), null);
  assert.equal(classifyState(mainFinished('m1'), { hasActiveChild: true }), 'running');
  assert.equal(classifyState(mainRunning('m1'), { hasWaitingChild: true }), 'waiting');
  assert.equal(classifyState({ id: 'm1', status: 'error' }, { hasWaitingChild: true, hasActiveChild: true }), 'waiting');
  assert.equal(classifyState({ id: 'm1', status: 'idle', requiresAttention: true, attentionReason: 'error' }, { hasWaitingChild: true }), 'error');
  assert.equal(classifyState({ id: 'm1', status: 'error', pendingPermissions: [{ id: 'p' }] }, { hasActiveChild: true }), 'waiting');
  assert.equal(classifyState({ id: 'm1', status: 'idle', requiresAttention: true, attentionReason: 'permission' }, { hasActiveChild: true }), 'waiting');

  const t = new SessionTracker();
  const res = t.reconcile([
    { id: 'm-err', title: 'm-err', status: 'error', labels: {} },
    localChild('c-wait-1', 'm-err', { status: 'running', pendingPermissions: [{ id: 'p1' }] }),
    { id: 'm-wait', title: 'm-wait', status: 'idle', requiresAttention: true, attentionReason: 'permission', labels: {} },
    localChild('c-run-2', 'm-wait', { status: 'running' }),
  ], T0, 'srv_HOME');
  const byId = new Map(res.sessions.map((s) => [s.id, s.state]));
  assert.equal(byId.get('m-err'), 'waiting');
  assert.equal(byId.get('m-wait'), 'waiting');
});

test('R42-08: plugin restart first reconcile (booted=false) with stale finished main and running child classifies running and suppresses gap fake-complete', () => {
  const t = new SessionTracker();
  const upd = '2026-12-21T09:59:30.000Z';
  const boot = t.reconcile([
    mainFinished('ca26e54e', { attentionTimestamp: T_DISPATCH, updatedAt: upd }),
    localChild('d4e3c8e3', 'ca26e54e', { status: 'running' }),
  ], T0, 'srv_HOME');
  assert.equal(boot.sessions.length, 1);
  assert.equal(boot.sessions[0].state, 'running');
  assert.equal(boot.sessions[0].since, upd);
  assert.deepEqual(boot.transitions, []);

  // Child finishes right after restart while main still holds old T_DISPATCH -> suppressed.
  const gap = t.reconcile([
    mainFinished('ca26e54e', { attentionTimestamp: T_DISPATCH, updatedAt: upd }),
    localChild('d4e3c8e3', 'ca26e54e', { status: 'idle', waitingOn: 0 }),
  ], T0 + 1000, 'srv_HOME');
  assert.deepEqual(gap.sessions, []);
  assert.deepEqual(gap.transitions, []);

  // Main wakes and finishes with new timestamp -> immediate 0ms alert.
  t.reconcile([
    mainRunning('ca26e54e'),
    localChild('d4e3c8e3', 'ca26e54e', { status: 'idle', waitingOn: 0 }),
  ], T0 + 2000, 'srv_HOME');
  const done = t.reconcile([
    mainFinished('ca26e54e', { attentionTimestamp: T_FINAL }),
    localChild('d4e3c8e3', 'ca26e54e', { status: 'idle', waitingOn: 0 }),
  ], T0 + 3000, 'srv_HOME');
  assert.equal(done.sessions.length, 1);
  assert.equal(done.sessions[0].state, 'completed');
  assert.equal(done.transitions.length, 1);
  assert.equal(done.transitions[0].to, 'completed');
});

test('R42-09: reporter end-to-end passes serverId, isolates cross-host child, keeps local-child main running across view and emits 0 fake completion', async () => {
  const h = harness([
    mainFinished('ca26e54e', { title: 'TV HDMI main', attentionTimestamp: T_DISPATCH }),
    localChild('d4e3c8e3', 'ca26e54e', { status: 'running' }),
    mainRead('other_main', { title: 'other' }),
    {
      id: 'cross_child',
      title: 'cross_child',
      status: 'running',
      labels: { 'paseo.parent-agent-id': 'other_main', 'paseo.parent-server-id': 'srv_OTHER' },
    },
  ], 'srv_HOME');

  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1);
  assert.equal(h.states()[0].body.state, '1');
  assert.equal(h.states()[0].body.attributes.alert_token, '');
  assert.deepEqual(h.states()[0].body.attributes.sessions.map((s) => [s.id, s.state]), [['ca26e54e', 'running']]);

  // Viewing ca26e54e clears requiresAttention; local child still runs so heartbeat keeps count=1 running.
  h.setNow(T0 + 10_000);
  h.upsert(mainRead('ca26e54e', { title: 'TV HDMI main' }));
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  const afterView = h.states()[h.states().length - 1];
  assert.equal(afterView.body.state, '1');
  assert.deepEqual(afterView.body.attributes.sessions.map((s) => [s.id, s.state]), [['ca26e54e', 'running']]);

  // Child enters pending permission -> immediate 0ms waiting alert on main.
  h.setNow(T0 + 20_000);
  h.upsert(localChild('d4e3c8e3', 'ca26e54e', { status: 'running', pendingPermissions: [{ id: 'p1' }] }));
  await tick();
  const waitSnap = h.states()[h.states().length - 1];
  assert.equal(waitSnap.body.state, '1');
  assert.notEqual(waitSnap.body.attributes.alert_token, '');
  assert.deepEqual(waitSnap.body.attributes.sessions.map((s) => [s.id, s.state]), [['ca26e54e', 'waiting']]);
  const waitToken = waitSnap.body.attributes.alert_token;

  // Permission approved -> child resumes running -> main returns to running with no new alert token.
  h.setNow(T0 + 25_000);
  h.upsert(localChild('d4e3c8e3', 'ca26e54e', { status: 'running', pendingPermissions: [] }));
  h.timers.flushTimeouts();
  await tick();
  const resumedSnap = h.states()[h.states().length - 1];
  assert.equal(resumedSnap.body.state, '1');
  assert.equal(resumedSnap.body.attributes.alert_token, waitToken);
  assert.deepEqual(resumedSnap.body.attributes.sessions.map((s) => [s.id, s.state]), [['ca26e54e', 'running']]);

  // Second main m2: creates running child c2 while m2 is still running, then ends turn with stale
  // attentionTimestamp T_DISPATCH (matches real dsh-orchestrator dispatch ordering).
  h.setNow(T0 + 30_000);
  h.upsert(mainRunning('m2'));
  h.timers.flushTimeouts();
  await tick();
  h.upsert(localChild('c2', 'm2', { status: 'running' }));
  h.upsert(mainFinished('m2', { attentionTimestamp: T_DISPATCH }));
  h.timers.flushTimeouts();
  await tick();
  const tokenBeforeGap = h.states()[h.states().length - 1].body.attributes.alert_token;
  assert.equal(tokenBeforeGap, waitToken);

  // c2 ends -> gap with stale T_DISPATCH -> 0 fake completion alert.
  h.setNow(T0 + 35_000);
  h.upsert(localChild('c2', 'm2', { status: 'idle', waitingOn: 0 }));
  h.timers.flushTimeouts();
  await tick();
  const gapSnap = h.states()[h.states().length - 1];
  assert.equal(gapSnap.body.attributes.alert_token, tokenBeforeGap);
  assert.ok(!gapSnap.body.attributes.sessions.some((s) => s.id === 'm2'));

  // m2 wakes then genuinely completes with T_FINAL -> 0ms new alert_token with completed state.
  h.setNow(T0 + 40_000);
  h.upsert(mainRunning('m2'));
  h.timers.flushTimeouts();
  await tick();
  h.setNow(T0 + 45_000);
  h.upsert(mainFinished('m2', { attentionTimestamp: T_FINAL }));
  await tick();
  const doneSnap = h.states()[h.states().length - 1];
  assert.notEqual(doneSnap.body.attributes.alert_token, tokenBeforeGap);
  assert.equal(doneSnap.body.attributes.sessions.find((s) => s.id === 'm2')?.state, 'completed');
  assert.equal(h.events().length, 0);

  h.reporter.stop();
});
