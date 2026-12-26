import assert from 'node:assert/strict';
import test from 'node:test';
import * as filterMod from '../server/filter.ts';
import * as transitionsMod from '../server/transitions.ts';
import * as reporterMod from '../server/reporter.ts';
import * as relayManagerMod from '../server/relay-manager.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

/**
 * R129 (dispatch 241-IR-r129): asleep-main resurrection settle window and faster ordinary debounce.
 * Namespace imports keep this file loadable on the unmodified v0.1.25 red baseline.
 */
const { createReporter } = reporterMod;
const { SessionTracker } = transitionsMod;
const { createRelayManager } = relayManagerMod;

const NOW = 1_000_000;
const OLD_ATTN_TS = '2026-12-26T00:30:00.000Z';
const OLD_DONE_TS = '2026-12-26T00:30:05.000Z';
const NEW_DONE_TS = '2026-12-26T02:30:00.000Z';
const ARCHIVED_AT = '2026-12-26T00:45:00.000Z';

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await tick(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agent = (id, status, over = {}) => withFullSnapshot({
  id,
  title: id,
  status,
  labels: {},
  pendingPermissions: [],
  ...over,
});
const running = (id, over = {}) => agent(id, 'running', over);
const closed = (id, over = {}) => agent(id, 'closed', { updatedAt: OLD_DONE_TS, ...over });
const completed = (id, over = {}) => agent(id, 'idle', {
  requiresAttention: true,
  attentionReason: 'finished',
  attentionTimestamp: OLD_ATTN_TS,
  updatedAt: OLD_DONE_TS,
  ...over,
});
const read = (id, over = {}) => agent(id, 'idle', over);
const waiting = (id, over = {}) => agent(id, 'idle', {
  requiresAttention: true,
  attentionReason: 'permission',
  ...over,
});
const errored = (id, over = {}) => agent(id, 'error', {
  requiresAttention: true,
  attentionReason: 'error',
  ...over,
});

function fakeTimers() {
  const timeouts = new Map();
  const intervals = new Map();
  let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { id: h, fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { id: h, fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    fireTimeout(ms) {
      const fns = [];
      for (const [h, t] of [...timeouts.entries()]) {
        if (t.ms === ms) { timeouts.delete(h); fns.push(t.fn); }
      }
      for (const fn of fns) fn();
      return fns.length;
    },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
    pendingDelays: () => [...timeouts.values()].map((t) => t.ms),
    pendingIntervals: () => [...intervals.values()].map((i) => i.ms),
  };
}

/** Real host timers wrapped only to observe active handles and the callback currently executing. */
function realTrackingTimers() {
  const active = new Map();
  let id = 0;
  let firing = null;
  return {
    active,
    get firing() { return firing; },
    setTimeout(fn, ms) {
      const h = { id: ++id, kind: 'timeout', ms };
      h.real = setTimeout(() => {
        active.delete(h.id);
        firing = h;
        try { fn(); } finally { firing = null; }
      }, ms);
      active.set(h.id, h);
      return h;
    },
    clearTimeout(h) { if (h && active.has(h.id)) { active.delete(h.id); clearTimeout(h.real); } },
    setInterval(fn, ms) {
      const h = { id: ++id, kind: 'interval', ms };
      h.real = setInterval(() => {
        firing = h;
        try { fn(); } finally { firing = null; }
      }, ms);
      active.set(h.id, h);
      return h;
    },
    clearInterval(h) { if (h && active.has(h.id)) { active.delete(h.id); clearInterval(h.real); } },
    pendingTimeouts: () => [...active.values()].filter((h) => h.kind === 'timeout').length,
    pendingIntervals: () => [...active.values()].filter((h) => h.kind === 'interval').length,
  };
}

function fakeSettings(values) {
  let current = { status: 'ready', revision: 'r1', values };
  const listeners = new Set();
  return {
    read: async () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(v) { current = { status: 'ready', revision: 'r2', values: v }; [...listeners].forEach((fn) => fn(current)); },
  };
}

function harness(initialAgents, options = {}) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const logs = [];
  const timers = options.timers ?? fakeTimers();
  let fixedNow = options.nowMs ?? NOW;
  const now = options.now ?? (() => fixedNow);
  const settings = fakeSettings({
    enabled: true,
    haUrl: 'https://ha.example/',
    haToken: 'tok',
    hostLabel: 'company-pc',
    relayHosts: '',
  });
  const fullEntries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          const entries = fullEntries();
          const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
          if (listOpts && listOpts.subscribe) {
            return {
              entries,
              pageInfo,
              subscriptionId: 'sub_r129',
              subscription: {
                subscriptionId: 'sub_r129',
                subscribe(o) {
                  observer = o;
                  o.snapshot({ entries, pageInfo, subscriptionId: 'sub_r129' });
                  return () => {};
                },
                release: async () => {},
              },
            };
          }
          return { entries, pageInfo };
        },
      },
    },
    close: async () => {},
  };
  const reporter = createReporter({
    settings,
    log: (m) => logs.push(m),
    connect: async () => daemon,
    fetchImpl: async (url, init) => {
      const timer = timers.firing ? { id: timers.firing.id, kind: timers.firing.kind, ms: timers.firing.ms } : null;
      calls.push({ url, body: JSON.parse(init.body), timer });
      return { ok: true, status: 200 };
    },
    timers,
    now,
    readServerId: async () => 'srv_R129',
  });
  return {
    reporter,
    settings,
    timers,
    calls,
    logs,
    setAgents(a) { agents = a; },
    setNow(ms) { fixedNow = ms; },
    upsert(a) {
      if (!observer) throw new Error('directory observer is not established');
      observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: a } });
    },
    remove(agentId) {
      if (!observer) throw new Error('directory observer is not established');
      observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } });
    },
  };
}

function relayHarness(initialAgents, options = {}) {
  let agents = initialAgents;
  let observer = null;
  let fixedNow = options.nowMs ?? NOW;
  const timers = options.timers ?? fakeTimers();
  const calls = [];
  const logs = [];
  const settings = fakeSettings({
    enabled: true,
    haUrl: 'https://ha.example/',
    haToken: 'tok',
    hostLabel: 'company-pc',
    relayHosts: 'srv_TARGET=cage',
  });
  const entries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const remoteDaemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          const list = entries();
          const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
          if (listOpts && listOpts.subscribe) {
            return {
              entries: list,
              pageInfo,
              subscriptionId: 'sub_r129_relay',
              subscription: {
                subscriptionId: 'sub_r129_relay',
                subscribe(o) {
                  observer = o;
                  o.snapshot({ entries: list, pageInfo, subscriptionId: 'sub_r129_relay' });
                  return () => {};
                },
                release: async () => {},
              },
            };
          }
          return { entries: list, pageInfo };
        },
      },
    },
    close: async () => {},
  };
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    connectRouted: async () => remoteDaemon,
    readLocalServerIdImpl: async () => 'srv_WRITER',
    createReporterImpl: (deps) => createReporter({
      ...deps,
      timers,
      now: () => fixedNow,
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
    }),
  });
  return {
    manager,
    settings,
    timers,
    calls,
    logs,
    setNow(ms) { fixedNow = ms; },
    upsert(a) {
      if (!observer) throw new Error('relay directory observer is not established');
      observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: a } });
    },
  };
}

// --- A. Filter single source of truth -------------------------------------------------------

test('R129 filter: isMainCandidateIgnoringClosed shares every exclusion with isMainSession and only relaxes closed', () => {
  const candidate = filterMod.isMainCandidateIgnoringClosed;
  assert.equal(typeof candidate, 'function', 'isMainCandidateIgnoringClosed must be exported');
  const base = { id: 'a', status: 'idle', labels: {} };
  const cases = [
    ['clean open main', base, true, true],
    ['closed main', { ...base, status: 'closed' }, true, false],
    ['parentAgentId', { ...base, parentAgentId: 'parent-1' }, false, false],
    ['empty parentAgentId', { ...base, parentAgentId: '' }, true, true],
    ['parent-agent-id label', { ...base, labels: { 'paseo.parent-agent-id': 'parent-1' } }, false, false],
    ['empty parent-agent-id label (presence wins)', { ...base, labels: { 'paseo.parent-agent-id': '' } }, false, false],
    ['parent-server-id label', { ...base, labels: { 'paseo.parent-server-id': 'srv_other' } }, false, false],
    ['both parent labels', { ...base, labels: { 'paseo.parent-agent-id': 'p', 'paseo.parent-server-id': 'srv_other' } }, false, false],
    ['background', { ...base, background: true }, false, false],
    ['archived', { ...base, archivedAt: ARCHIVED_AT }, false, false],
    ['closed child still excluded', { ...base, status: 'closed', parentAgentId: 'parent-1' }, false, false],
    ['closed background still excluded', { ...base, status: 'closed', background: true }, false, false],
    ['closed archived still excluded', { ...base, status: 'closed', archivedAt: ARCHIVED_AT }, false, false],
    ['closed with parent label still excluded', { ...base, status: 'closed', labels: { 'paseo.parent-agent-id': 'p' } }, false, false],
    ['unrelated labels do not exclude', { ...base, labels: { 'orchestrator.role': 'root', custom: 'x' } }, true, true],
  ];
  for (const [name, input, expectedCandidate, expectedMain] of cases) {
    assert.equal(candidate(input), expectedCandidate, `candidate: ${name}`);
    assert.equal(filterMod.isMainSession(input), expectedMain, `main: ${name}`);
  }
});

// --- A. SessionTracker state machine --------------------------------------------------------

test('R129 tracker: closed main resurrected as completed is suppressed for 2500ms then revealed silently at the deadline', () => {
  assert.equal(transitionsMod.RESUMED_COMPLETED_SETTLE_MS, 2500, 'RESUMED_COMPLETED_SETTLE_MS export');
  const t = new SessionTracker();
  const rBoot = t.reconcile([running('a')], NOW);
  assert.equal(rBoot.earliestResumedRevealAt, null, 'no resumed deadline in ordinary running state');
  const rClosed = t.reconcile([closed('a')], NOW + 1000);
  assert.deepEqual(rClosed.sessions, []);
  assert.equal(rClosed.earliestResumedRevealAt, null);

  const T = NOW + 2000;
  const r1 = t.reconcile([completed('a')], T);
  assert.deepEqual(r1.sessions, [], 'resurrection beat must not show completed');
  assert.deepEqual(r1.transitions, [], 'resurrection beat must not emit a transition');
  assert.equal(r1.changed, false, 'nothing visible changed yet');
  assert.equal(r1.earliestResumedRevealAt, T + 2500, 'deadline is exactly 2500ms after the resurrection sample');
  for (const dt of [0, 1, 1000, 2499]) {
    const held = t.reconcile([completed('a')], T + dt);
    assert.deepEqual(held.sessions, [], `dt=${dt}: still hidden inside settle window`);
    assert.deepEqual(held.transitions, [], `dt=${dt}: still no alert`);
    assert.equal(held.earliestResumedRevealAt, T + 2500, `dt=${dt}: deadline stays stable`);
  }
  const due = t.reconcile([completed('a')], T + 2500);
  assert.deepEqual(due.sessions, [{ id: 'a', title: 'a', state: 'completed', since: OLD_ATTN_TS }], 'due reveal uses approxSince and shows completed');
  assert.deepEqual(due.transitions, [], 'silent reveal never pushes a transition');
  assert.equal(due.changed, true, 'due reveal changes the snapshot');
  assert.equal(due.earliestResumedRevealAt, null, 'deadline cleared once revealed');
  const after = t.reconcile([completed('a')], T + 3000);
  assert.deepEqual(after.sessions, [{ id: 'a', title: 'a', state: 'completed', since: OLD_ATTN_TS }]);
  assert.deepEqual(after.transitions, []);
  assert.equal(after.changed, false);
  assert.equal(after.earliestResumedRevealAt, null);
});

test('R129 tracker: reading the resurrected completed main (done) inside settle clears it with zero visible output', () => {
  const t = new SessionTracker();
  t.reconcile([closed('a')], NOW);
  const suppressed = t.reconcile([completed('a')], NOW + 1000);
  assert.deepEqual(suppressed.sessions, []);
  assert.deepEqual(suppressed.transitions, []);
  assert.equal(suppressed.earliestResumedRevealAt, NOW + 3500);

  const done = t.reconcile([read('a')], NOW + 1500);
  assert.deepEqual(done.sessions, [], 'clear_agent_attention leaves no completed/done session');
  assert.deepEqual(done.transitions, []);
  assert.equal(done.changed, false);
  assert.equal(done.earliestResumedRevealAt, null, 'deadline removed immediately');
  const later = t.reconcile([read('a')], NOW + 5000);
  assert.deepEqual(later.sessions, []);
  assert.deepEqual(later.transitions, []);
  assert.equal(later.earliestResumedRevealAt, null);
});

test('R129 tracker: running inside settle cancels suppression and a later real turn completion is a running -> completed alert', () => {
  const t = new SessionTracker();
  t.reconcile([closed('a')], NOW);
  const held = t.reconcile([completed('a')], NOW + 1000);
  assert.deepEqual(held.sessions, []);
  assert.equal(held.earliestResumedRevealAt, NOW + 3500);

  const live = t.reconcile([running('a')], NOW + 1200);
  assert.deepEqual(live.sessions.map((s) => [s.id, s.state]), [['a', 'running']], 'only running becomes visible');
  assert.deepEqual(live.transitions, [], 'resuming work is not an alert');
  assert.equal(live.earliestResumedRevealAt, null, 'settle cancelled by running');

  const finished = t.reconcile([completed('a', { attentionTimestamp: NEW_DONE_TS, updatedAt: NEW_DONE_TS })], NOW + 1300);
  assert.equal(finished.transitions.length, 1, 'real running -> completed alerts immediately');
  assert.deepEqual(finished.transitions[0], {
    agent_id: 'a',
    title: 'a',
    from: 'running',
    to: 'completed',
    at: new Date(NOW + 1300).toISOString(),
  });
  assert.deepEqual(finished.sessions, [{ id: 'a', title: 'a', state: 'completed', since: new Date(NOW + 1300).toISOString() }]);
  assert.equal(finished.earliestResumedRevealAt, null);
});

test('R129 tracker: a new finished signature inside the settle window releases suppression as a real new completion', () => {
  const t = new SessionTracker();
  t.reconcile([closed('a')], NOW);
  const suppressed = t.reconcile([completed('a')], NOW + 1000);
  assert.deepEqual(suppressed.sessions, []);
  assert.deepEqual(suppressed.transitions, []);
  assert.equal(suppressed.earliestResumedRevealAt, NOW + 3500);

  const genuinelyNew = t.reconcile([
    completed('a', { attentionTimestamp: NEW_DONE_TS, updatedAt: NEW_DONE_TS }),
  ], NOW + 1500);
  assert.equal(genuinelyNew.transitions.length, 1, 'changed finishedSig is a real alert');
  assert.deepEqual(genuinelyNew.transitions[0], {
    agent_id: 'a',
    title: 'a',
    from: 'none',
    to: 'completed',
    at: new Date(NOW + 1500).toISOString(),
  });
  assert.deepEqual(genuinelyNew.sessions, [{ id: 'a', title: 'a', state: 'completed', since: new Date(NOW + 1500).toISOString() }]);
  assert.equal(genuinelyNew.changed, true);
  assert.equal(genuinelyNew.earliestResumedRevealAt, null, 'new-signature alert clears the old deadline');
});

test('R129 tracker: closed -> waiting and closed -> error alert immediately and are never suppressed', () => {
  for (const [label, nextAgent, expected] of [
    ['waiting', waiting('a'), 'waiting'],
    ['error', errored('a'), 'error'],
  ]) {
    const t = new SessionTracker();
    t.reconcile([closed('a')], NOW);
    const r = t.reconcile([nextAgent], NOW + 1000);
    assert.equal(r.transitions.length, 1, `${label}: immediate transition`);
    assert.deepEqual(r.transitions[0], {
      agent_id: 'a',
      title: 'a',
      from: 'none',
      to: expected,
      at: new Date(NOW + 1000).toISOString(),
    });
    assert.deepEqual(r.sessions, [{ id: 'a', title: 'a', state: expected, since: new Date(NOW + 1000).toISOString() }]);
    assert.equal(r.earliestResumedRevealAt, null, `${label}: no settle window`);
  }
});

test('R129 tracker: re-sleep, archive, deletion, and non-main candidates never leave a resumed deadline or late alert', () => {
  const t = new SessionTracker();
  t.reconcile([closed('a')], NOW);
  const held = t.reconcile([completed('a')], NOW + 1000);
  assert.equal(held.earliestResumedRevealAt, NOW + 3500);

  const reslept = t.reconcile([closed('a')], NOW + 1500);
  assert.deepEqual(reslept.sessions, []);
  assert.deepEqual(reslept.transitions, []);
  assert.equal(reslept.earliestResumedRevealAt, null, 're-sleep clears the deadline');
  const reResurrected = t.reconcile([completed('a')], NOW + 1600);
  assert.deepEqual(reResurrected.sessions, [], 'a fresh closed -> completed observation starts a fresh settle');
  assert.deepEqual(reResurrected.transitions, []);
  assert.equal(reResurrected.earliestResumedRevealAt, NOW + 4100, 're-sleep resets the full window from the new resurrection');
  const archived = t.reconcile([completed('a', { archivedAt: ARCHIVED_AT })], NOW + 1700);
  assert.deepEqual(archived.sessions, []);
  assert.deepEqual(archived.transitions, []);
  assert.equal(archived.earliestResumedRevealAt, null, 'archive clears the deadline');
  const archivedAgain = t.reconcile([completed('a', { archivedAt: ARCHIVED_AT })], NOW + 4100);
  assert.deepEqual(archivedAgain.sessions, []);
  assert.deepEqual(archivedAgain.transitions, [], 'archived session never reveals late');
  assert.equal(archivedAgain.earliestResumedRevealAt, null);

  const deleted = new SessionTracker();
  deleted.reconcile([closed('b')], NOW);
  assert.equal(deleted.reconcile([completed('b')], NOW + 1000).earliestResumedRevealAt, NOW + 3500);
  const removed = deleted.reconcile([], NOW + 1200);
  assert.deepEqual(removed.sessions, []);
  assert.deepEqual(removed.transitions, []);
  assert.equal(removed.earliestResumedRevealAt, null, 'deletion clears the deadline');
  const stillGone = deleted.reconcile([], NOW + 5000);
  assert.equal(stillGone.earliestResumedRevealAt, null);

  const excluded = [
    ['child parentAgentId', closed('c1', { parentAgentId: 'parent-1' })],
    ['child parent label', closed('c2', { labels: { 'paseo.parent-agent-id': 'parent-1' } })],
    ['child parent-server label', closed('c3', { labels: { 'paseo.parent-server-id': 'srv_other' } })],
    ['background', closed('c4', { background: true })],
    ['archived', closed('c5', { archivedAt: ARCHIVED_AT })],
  ];
  for (const [label, observed] of excluded) {
    const tx = new SessionTracker();
    tx.reconcile([observed], NOW);
    const restored = { ...observed, status: 'idle', requiresAttention: true, attentionReason: 'finished' };
    const r = tx.reconcile([restored], NOW + 1000);
    assert.deepEqual(r.sessions, [], `${label}: never visible`);
    assert.deepEqual(r.transitions, [], `${label}: never alerts`);
    assert.equal(r.earliestResumedRevealAt, null, `${label}: never tracked as a closed main`);
  }
});

test('R129 tracker: a closed main already present in the boot snapshot is protected, and multiple deadlines aggregate to the earliest reveal', () => {
  const boot = new SessionTracker();
  const rBoot = boot.reconcile([closed('a')], NOW);
  assert.deepEqual(rBoot.sessions, []);
  assert.deepEqual(rBoot.transitions, []);
  assert.equal(rBoot.earliestResumedRevealAt, null);
  const first = boot.reconcile([completed('a')], NOW + 1000);
  assert.deepEqual(first.sessions, [], 'boot-observed closed is protected on later resurrection');
  assert.deepEqual(first.transitions, []);
  assert.equal(first.earliestResumedRevealAt, NOW + 3500);

  const t = new SessionTracker();
  t.reconcile([closed('a'), closed('b')], NOW);
  const aResumes = t.reconcile([completed('a'), closed('b')], NOW + 1000);
  assert.deepEqual(aResumes.sessions, []);
  assert.equal(aResumes.earliestResumedRevealAt, NOW + 3500);
  const bResumes = t.reconcile([completed('a'), completed('b')], NOW + 1400);
  assert.deepEqual(bResumes.sessions, [], 'both completions are still settling');
  assert.deepEqual(bResumes.transitions, []);
  assert.equal(bResumes.earliestResumedRevealAt, NOW + 3500, 'earliest of a=3500 and b=3900 wins');

  const onlyAEligible = t.reconcile([completed('a'), completed('b')], NOW + 3500);
  assert.deepEqual(onlyAEligible.sessions, [{ id: 'a', title: 'a', state: 'completed', since: OLD_ATTN_TS }], 'only the due session reveals');
  assert.deepEqual(onlyAEligible.transitions, [], 'revealing a is silent');
  assert.equal(onlyAEligible.changed, true);
  assert.equal(onlyAEligible.earliestResumedRevealAt, NOW + 3900, 'deadline advances to the remaining session');

  const bothDue = t.reconcile([completed('a'), completed('b')], NOW + 3900);
  assert.deepEqual(bothDue.sessions.map((s) => [s.id, s.state]), [['a', 'completed'], ['b', 'completed']]);
  assert.deepEqual(bothDue.transitions, [], 'revealing b is silent too');
  assert.equal(bothDue.changed, true);
  assert.equal(bothDue.earliestResumedRevealAt, null, 'no deadlines remain');
});

// --- B. Reporter integration: settle window and silent reveal -------------------------------

test('R129 reporter: boot-observed closed -> idle(finished) -> clear attention within settle emits zero completed snapshots and zero alert_token', async () => {
  const h = harness([closed('a')]);
  try {
    await h.reporter.start();
    assert.equal(h.calls.length, 0, 'closed boot is not reportable');
    assert.deepEqual(h.timers.pendingDelays(), [], 'closed boot arms no report timer');

    h.setNow(NOW + 1000);
    h.upsert(completed('a'));
    await settle();
    assert.equal(h.calls.length, 0, 'resurrection must not POST immediately');
    assert.deepEqual(h.timers.pendingDelays(), [2500], 'only the resumed settle timer is armed');

    h.setNow(NOW + 1300);
    h.upsert(read('a')); // mobile clear_agent_attention lands inside the settle window
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [], 'reading cancels the resumed settle timer immediately');
    assert.equal(h.calls.length, 0, 'no completed snapshot and no alert_token were ever emitted');
    assert.equal(h.calls.filter((c) => c.body.attributes.sessions.some((s) => s.state === 'completed')).length, 0);
    assert.equal(h.calls.filter((c) => c.body.attributes.alert_token !== '').length, 0);

    h.setNow(NOW + 4000);
    assert.equal(h.timers.fireTimeout(2500), 0, 'the canceled callback is no longer armed');
    await settle();
    assert.equal(h.calls.length, 0, 'nothing is posted late');
  } finally {
    await h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
  assert.deepEqual(h.timers.pendingIntervals(), []);
});

test('R129 reporter: resumed completed auto-reveals silently after 2500ms with no new update and no alert_token', async () => {
  const h = harness([closed('a')]);
  try {
    await h.reporter.start();
    h.setNow(NOW + 1000);
    h.upsert(completed('a'));
    await settle();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.timers.pendingDelays(), [2500]);

    // No further agent_update arrives: only the resumed settle timer wakes the reporter.
    h.setNow(NOW + 3500);
    assert.equal(h.timers.fireTimeout(2500), 1, 'one resumed settle timeout was armed');
    await settle();
    assert.equal(h.calls.length, 1, 'due timer posts exactly one silent snapshot');
    const snap = h.calls[0].body;
    assert.equal(snap.state, '1');
    assert.equal(snap.attributes.alert_token, '', 'silent reveal does not mint or send an alert_token');
    assert.deepEqual(snap.attributes.sessions, [{ id: 'a', title: 'a', state: 'completed', since: OLD_ATTN_TS }]);
    assert.deepEqual(h.timers.pendingDelays(), [], 'settle timer is cleared after reveal; no debounce remains');

    h.setNow(NOW + 5000);
    assert.equal(h.timers.fireTimeout(2500), 0);
    await settle();
    assert.equal(h.calls.length, 1, 'no duplicate reveal later');
  } finally {
    await h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
  assert.deepEqual(h.timers.pendingIntervals(), []);
});

test('R129 reporter: silent resumed reveal keeps a previously confirmed non-empty alert_token unchanged', async () => {
  const h = harness([closed('a'), running('b')]);
  try {
    await h.reporter.start();
    assert.deepEqual(h.timers.pendingDelays(), [400], 'ordinary boot snapshot uses the 400ms debounce');
    h.setNow(NOW + 400);
    h.timers.fireTimeout(400);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    h.setNow(NOW + 500);
    h.upsert(completed('b')); // a normal real completion confirms a non-empty token
    await settle();
    assert.equal(h.calls.length, 2);
    const confirmed = h.calls[1].body.attributes.alert_token;
    assert.ok(confirmed.length > 0, 'prior real alert has a non-empty token');

    h.setNow(NOW + 1000);
    h.upsert(completed('a'));
    await settle();
    assert.equal(h.calls.length, 2, 'closed -> completed is suppressed');
    assert.deepEqual(h.timers.pendingDelays(), [2500]);

    h.setNow(NOW + 3500);
    h.timers.fireTimeout(2500);
    await settle();
    assert.equal(h.calls.length, 3, 'due reveal posts one silent snapshot');
    const snap = h.calls[2].body.attributes;
    assert.equal(snap.alert_token, confirmed, 'confirmed alert_token is reused unchanged, so no new vibration');
    assert.deepEqual(snap.sessions.map((s) => [s.id, s.state]), [['a', 'completed'], ['b', 'completed']]);
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    await h.reporter.stop();
  }
});

test('R129 reporter: running inside settle cancels the completed flicker and a 400ms normal debounce reports only running', async () => {
  const h = harness([closed('a')]);
  try {
    await h.reporter.start();
    h.setNow(NOW + 1000);
    h.upsert(completed('a'));
    await settle();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.timers.pendingDelays(), [2500]);

    h.setNow(NOW + 1200);
    h.upsert(running('a'));
    await settle();
    assert.equal(h.calls.length, 0, 'running is a normal non-alert change, not an immediate alert');
    assert.deepEqual(h.timers.pendingDelays(), [400], '2500ms settle timer was replaced by the 400ms ordinary debounce');
    assert.equal(h.timers.pendingTimeouts(), 1, 'exactly one timer remains');

    h.setNow(NOW + 1600);
    h.timers.fireTimeout(400);
    await settle();
    assert.equal(h.calls.length, 1, 'only one running snapshot is posted');
    const snap = h.calls[0].body;
    assert.equal(snap.attributes.alert_token, '', 'no alert token for running');
    assert.deepEqual(snap.attributes.sessions.map((s) => [s.id, s.state]), [['a', 'running']]);
    assert.equal(h.calls.some((c) => c.body.attributes.sessions.some((s) => s.state === 'completed')), false, 'no completed flicker');
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    await h.reporter.stop();
  }
});

test('R129 reporter: closed -> running -> idle(finished) real new round alerts immediately with a new alert_token', async () => {
  const h = harness([closed('a'), running('b')]);
  const ordinaryDebounce = reporterMod.DEBOUNCE_MS;
  try {
    await h.reporter.start();
    assert.deepEqual(h.timers.pendingDelays(), [ordinaryDebounce]);
    h.setNow(NOW + ordinaryDebounce);
    h.timers.fireTimeout(ordinaryDebounce);
    await settle();
    assert.equal(h.calls.length, 1, 'boot baseline delivered');
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    h.setNow(NOW + 500);
    h.upsert(completed('b'));
    await settle();
    assert.equal(h.calls.length, 2, 'prior genuine completion confirms a token');
    const previousToken = h.calls[1].body.attributes.alert_token;
    assert.ok(previousToken.length > 0);

    h.setNow(NOW + 1000);
    h.upsert(running('a'));
    await settle();
    assert.equal(h.calls.length, 2, 'running frame is debounced, not posted yet');
    assert.deepEqual(h.timers.pendingDelays(), [ordinaryDebounce]);

    h.setNow(NOW + 1100);
    h.upsert(completed('a', { attentionTimestamp: NEW_DONE_TS, updatedAt: NEW_DONE_TS }));
    await settle();
    assert.equal(h.calls.length, 3, 'real completion posts immediately (0ms), cancelling the pending debounce');
    assert.deepEqual(h.timers.pendingDelays(), [], 'no debounce or settle timer remains');
    const snap = h.calls[2].body;
    const token = snap.attributes.alert_token;
    assert.ok(token.length > 0, 'real new completion carries a non-empty alert_token');
    assert.notEqual(token, previousToken, 'new alert issues a fresh alert_token');
    assert.deepEqual(snap.attributes.sessions.map((s) => [s.id, s.state]), [['a', 'completed'], ['b', 'completed']]);
    const a = snap.attributes.sessions.find((s) => s.id === 'a');
    assert.equal(a.since, new Date(NOW + 1100).toISOString(), 'new completion uses the transition time');
  } finally {
    await h.reporter.stop();
  }
});

test('R129 reporter: a changed finished signature inside settle releases suppression and alerts immediately', async () => {
  const h = harness([closed('a')]);
  try {
    await h.reporter.start();
    h.setNow(NOW + 1000);
    h.upsert(completed('a'));
    await settle();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.timers.pendingDelays(), [2500]);

    h.setNow(NOW + 1500);
    h.upsert(completed('a', { attentionTimestamp: NEW_DONE_TS, updatedAt: NEW_DONE_TS }));
    await settle();
    assert.equal(h.calls.length, 1, 'new finishedSig is a real new completion and bypasses the settle wait');
    const snap = h.calls[0].body;
    assert.ok(snap.attributes.alert_token.length > 0, 'real new completion carries a non-empty alert_token');
    assert.deepEqual(snap.attributes.sessions, [{ id: 'a', title: 'a', state: 'completed', since: new Date(NOW + 1500).toISOString() }]);
    assert.deepEqual(h.timers.pendingDelays(), [], 'old 2500ms resume timer is cleared');
  } finally {
    await h.reporter.stop();
  }
});

test('R129 reporter: closed -> waiting and closed -> error both alert immediately and never arm the settle timer', async () => {
  for (const [label, nextAgent, expected] of [
    ['waiting', waiting('a'), 'waiting'],
    ['error', errored('a'), 'error'],
  ]) {
    const h = harness([closed('a')]);
    try {
      await h.reporter.start();
      h.setNow(NOW + 1000);
      h.upsert(nextAgent);
      await settle();
      assert.equal(h.calls.length, 1, `${label}: one immediate POST`);
      const snap = h.calls[0].body;
      assert.equal(snap.state, '1');
      assert.deepEqual(snap.attributes.sessions.map((s) => [s.id, s.state]), [['a', expected]]);
      assert.ok(snap.attributes.alert_token.length > 0, `${label}: real alert_token`);
      assert.deepEqual(h.timers.pendingDelays(), [], `${label}: no resumed settle timer was armed`);
    } finally {
      await h.reporter.stop();
    }
    assert.equal(h.timers.pendingTimeouts(), 0, `${label}: stop clears everything`);
    assert.deepEqual(h.timers.pendingIntervals(), []);
  }
});

test('R129 reporter: re-sleep, archive, or deletion inside settle clears the timer and produces no late POST', async () => {
  for (const kind of ['re-sleep', 'archive', 'delete']) {
    const h = harness([closed('a')]);
    try {
      await h.reporter.start();
      h.setNow(NOW + 1000);
      h.upsert(completed('a'));
      await settle();
      assert.equal(h.calls.length, 0, `${kind}: initial resurrection suppressed`);
      assert.deepEqual(h.timers.pendingDelays(), [2500], `${kind}: timer armed before mutation`);

      h.setNow(NOW + 1500);
      if (kind === 're-sleep') h.upsert(closed('a'));
      else if (kind === 'archive') h.upsert(completed('a', { archivedAt: ARCHIVED_AT }));
      else h.remove('a');
      await settle();
      assert.deepEqual(h.timers.pendingDelays(), [], `${kind}: resumed timer cleared`);
      assert.equal(h.timers.pendingTimeouts(), 0, `${kind}: no timeout leak`);
      assert.equal(h.calls.length, 0, `${kind}: mutation itself posts nothing`);

      h.setNow(NOW + 4000);
      assert.equal(h.timers.fireTimeout(2500), 0, `${kind}: stale 2500ms callback cannot run`);
      await settle();
      assert.equal(h.calls.length, 0, `${kind}: zero late POST past the original deadline`);

      if (kind === 're-sleep') {
        h.setNow(NOW + 4500);
        h.upsert(completed('a'));
        await settle();
        assert.equal(h.calls.length, 0, 're-sleep reset: old-signature resurrection is suppressed again');
        assert.deepEqual(h.timers.pendingDelays(), [2500], 'a fresh full settle window is armed after re-sleep');
      }
    } finally {
      await h.reporter.stop();
    }
    assert.equal(h.timers.pendingTimeouts(), 0, `${kind}: stop leaves no timeout`);
    assert.deepEqual(h.timers.pendingIntervals(), [], `${kind}: stop leaves no interval`);
  }
});

test('R129 relay: relayed closed -> completed is suppressed, read-cancelled, and auto-reveals silently on the target sensor', async () => {
  const h = relayHarness([closed('remote-main')]);
  try {
    h.manager.start();
    await settle(16);
    assert.deepEqual(h.manager.list(), ['srv_TARGET'], 'relay instance created from the boot snapshot');
    assert.equal(h.calls.length, 0, 'relayed closed boot posts nothing');

    h.setNow(NOW + 1000);
    h.upsert(completed('remote-main'));
    await settle();
    assert.equal(h.calls.length, 0, 'relayed closed -> completed is suppressed');
    assert.deepEqual(h.timers.pendingDelays(), [2500], 'relayed instance arms the same resumed settle timer');

    h.setNow(NOW + 1300);
    h.upsert(read('remote-main'));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [], 'remote clear_agent_attention cancels the relayed timer');
    assert.equal(h.calls.length, 0, 'relay clear emits no completed snapshot');

    h.upsert(closed('remote-main'));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [], 're-sleep resets the relayed observation');
    h.setNow(NOW + 1600);
    h.upsert(completed('remote-main'));
    await settle();
    assert.equal(h.calls.length, 0, 'second relayed resurrection stays suppressed');
    assert.deepEqual(h.timers.pendingDelays(), [2500]);

    h.setNow(NOW + 4100);
    assert.equal(h.timers.fireTimeout(2500), 1);
    await settle();
    assert.equal(h.calls.length, 1, 'relay due timer posts exactly once with no new remote update');
    const call = h.calls[0];
    assert.ok(call.url.endsWith('/api/states/sensor.paseo_island_srv_target'), `target slug: ${call.url}`);
    assert.equal(call.body.state, '1');
    assert.equal(call.body.attributes.alert_token, '', 'relayed silent reveal carries no alert_token');
    assert.equal(call.body.attributes.server_id, 'srv_TARGET');
    assert.equal(call.body.attributes.host_label, 'cage');
    assert.equal(call.body.attributes.reporter, 'srv_WRITER');
    assert.deepEqual(call.body.attributes.sessions, [{ id: 'remote-main', title: 'remote-main', state: 'completed', since: OLD_ATTN_TS }]);
    assert.deepEqual(h.timers.pendingDelays(), [], 'relayed settle timer cleared after reveal');
  } finally {
    await h.manager.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0, 'relay stop clears every timeout');
  assert.deepEqual(h.timers.pendingIntervals(), [], 'relay stop clears heartbeat/fallback intervals');
});

test('R129 reporter: stop() clears the resumed settle timer with real timers, zero leaks and zero late POST', async () => {
  const timers = realTrackingTimers();
  const h = harness([closed('a')], { timers, now: () => Date.now() });
  try {
    await h.reporter.start();
    h.upsert(completed('a'));
    await settle(3);
    assert.equal(h.calls.length, 0, 'resurrection is suppressed before stop');
    const armedTimeouts = [...timers.active.values()].filter((handle) => handle.kind === 'timeout');
    assert.equal(armedTimeouts.length, 1, 'exactly one real resumed settle timeout is armed');
    assert.ok(armedTimeouts[0].ms > 0 && armedTimeouts[0].ms <= 2500, `resumed timeout bounded by remaining settle window (got ${armedTimeouts[0].ms}ms)`);
    assert.ok(timers.pendingIntervals() > 0, 'heartbeat/fallback intervals are active while running');

    await h.reporter.stop();
    assert.equal(timers.active.size, 0, 'stop clears resumed settle, heartbeat and fallback timers');
    assert.equal(timers.pendingTimeouts(), 0);
    assert.equal(timers.pendingIntervals(), 0);

    await sleep(2700); // past the original 2500ms settle deadline
    assert.equal(h.calls.length, 0, 'no late silent reveal after stop');
  } finally {
    await h.reporter.stop();
  }
  assert.equal(timers.active.size, 0);
});

test('R129 reporter: DEBOUNCE_MS is 400 and completed -> done posts at 400ms, not at 399ms', async () => {
  assert.equal(reporterMod.DEBOUNCE_MS, 400, 'DEBOUNCE_MS export must be 400');
  const h = harness([completed('a')]);
  try {
    await h.reporter.start();
    assert.deepEqual(h.timers.pendingDelays(), [400], 'ordinary boot change is debounced 400ms');
    h.setNow(NOW + 400);
    h.timers.fireTimeout(400);
    await settle();
    assert.equal(h.calls.length, 1, 'baseline snapshot delivered at 400ms');
    const confirmed = h.calls[0].body.attributes.alert_token;
    assert.equal(confirmed, '', 'boot snapshot has no alert token');
    assert.equal(h.calls[0].body.state, '1');

    h.setNow(NOW + 5000);
    h.upsert(read('a')); // completed -> done (read-cleared)
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [400], 'completed -> done is an ordinary 400ms debounced change');

    h.setNow(NOW + 5000 + 399);
    await settle();
    assert.equal(h.calls.length, 1, '399ms: not posted yet');
    assert.equal(h.timers.pendingTimeouts(), 1, '399ms: the 400ms timer is still pending');

    h.setNow(NOW + 5000 + 400);
    assert.equal(h.timers.fireTimeout(400), 1, '400ms: timer fires exactly on the boundary');
    await settle();
    assert.equal(h.calls.length, 2, '400ms: posted promptly');
    const last = h.calls[1].body;
    assert.equal(last.state, '0');
    assert.deepEqual(last.attributes.sessions, []);
    assert.equal(last.attributes.alert_token, confirmed, 'ordinary read keeps the confirmed token (no vibration)');
    assert.deepEqual(h.timers.pendingDelays(), [], 'no timer remains');
  } finally {
    await h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
  assert.deepEqual(h.timers.pendingIntervals(), []);
});

test('R129 reporter: an early-fired settle timeout samples now() once, re-arms for 1ms, and reveals silently at the deadline', async () => {
  const atRestore = NOW + 1000;
  const revealAt = atRestore + 2500;
  let clock = atRestore;
  let crossing = false;
  let crossingCalls = 0;
  const now = () => {
    if (!crossing) return clock;
    crossingCalls += 1;
    return crossingCalls === 1 ? revealAt - 1 : revealAt;
  };
  const h = harness([closed('a')], { now });
  try {
    await h.reporter.start();
    h.upsert(completed('a'));
    await settle();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.timers.pendingDelays(), [2500], 'resume callback armed for the full 2500ms window');

    // Real host timers may fire a hair early relative to wall time. The callback's single clock sample
    // is still inside the settle window; a second independent read would already be at revealAt.
    crossing = true;
    assert.equal(h.timers.fireTimeout(2500), 1);
    await settle();
    assert.equal(crossingCalls, 1, 'one clock sample drives reconcile and rescheduling');
    assert.equal(h.calls.length, 0, 'still suppressed before the sampled deadline');
    assert.deepEqual(h.timers.pendingDelays(), [1], 'remaining revealAt - sampledNow = 1ms timer is re-armed');

    crossing = false;
    clock = revealAt;
    assert.equal(h.timers.fireTimeout(1), 1);
    await settle();
    assert.equal(h.calls.length, 1, 'deadline reveal fires without any new agent update');
    assert.equal(h.calls[0].body.attributes.alert_token, '', 'silent reveal keeps the empty token');
    assert.deepEqual(h.calls[0].body.attributes.sessions, [{ id: 'a', title: 'a', state: 'completed', since: OLD_ATTN_TS }]);
    assert.deepEqual(h.timers.pendingDelays(), [], 'no timer remains after the deadline reveal');
  } finally {
    await h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
  assert.deepEqual(h.timers.pendingIntervals(), []);
});
