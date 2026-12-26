import assert from 'node:assert/strict';
import test from 'node:test';
import * as reporterMod from '../server/reporter.ts';
import * as relayManagerMod from '../server/relay-manager.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

/**
 * R50 (dispatch 187): reporter/relay integration and expiry auto-dismiss timer.
 * Namespace imports keep the file loadable on the v0.1.20 red baseline.
 */
const { createReporter, DEBOUNCE_MS } = reporterMod;
const { createRelayManager } = relayManagerMod;
const CHOICES_KEY = 'session-workbench-choices';
const NOW = 1_000_000;

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 10) => { for (let i = 0; i < n; i += 1) await tick(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  return predicate();
}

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
function choicesDoc(cards, over = {}) {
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
const submission = (over = {}) => ({ action: 'ok', selectedIds: ['a'], messageId: 'm1', submittedAt: NOW - 1, sendFailed: false, ...over });
const resolved = (reason) => ({ at: NOW - 1, reason });
const agent = (id, status, over = {}) => withFullSnapshot({ id, title: id, status, labels: {}, pendingPermissions: [], ...over });
// R143: a session-workbench choices document is owned by the agent whose metadata stores it.
// Existing timer/relay fixtures predate ownership validation and share one helper; bind each
// injected document to that agent's id so they keep exercising the timer instead of rejection.
const withChoices = (a, docValue) => ({ ...a, metadata: { ...(a.metadata ?? {}), [CHOICES_KEY]: { ...docValue, agentId: a.id } } });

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
      for (const [h, t] of [...timeouts.entries()]) {
        if (t.ms === ms) { timeouts.delete(h); fns.push(t.fn); }
      }
      for (const fn of fns) fn();
    },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
    pendingDelays: () => [...timeouts.values()].map((t) => t.ms),
    pendingIntervals: () => [...intervals.values()].map((i) => i.ms),
  };
}

/** Real host timers wrapped only to observe active handles and which timer callback is currently executing. */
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
    pendingDelays: () => [...active.values()].map((h) => h.ms),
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
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'company-pc', relayHosts: '' });
  const fullEntries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            const entries = fullEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_r50',
              subscription: {
                subscriptionId: 'sub_r50',
                subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId: 'sub_r50' }); return () => {}; },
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
    log: (m) => logs.push(m),
    connect: async () => daemon,
    fetchImpl: async (url, init) => {
      const timer = timers.firing ? { id: timers.firing.id, kind: timers.firing.kind, ms: timers.firing.ms } : null;
      calls.push({ url, body: JSON.parse(init.body), at: Date.now(), timer });
      return { ok: true, status: 200 };
    },
    timers,
    now,
    readServerId: async () => 'srv_R50',
  });
  return {
    reporter, settings, timers, calls, logs,
    setAgents(a) { agents = a; },
    setNow(ms) { fixedNow = ms; },
    upsert(a) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: a } }); },
    remove(agentId) { observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
  };
}

// --- Reporter: alert priority, snapshot exit, timer scheduling --------------------------------

test('R50 reporter: pending choices on a running main session raises an immediate waiting alert snapshot', async () => {
  const h = harness([agent('a', 'running')]);
  try {
    await h.reporter.start();
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'baseline change stays debounced');
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    const initial = h.calls[0].body.attributes;
    assert.equal(initial.sessions[0].state, 'running');
    assert.equal(initial.alert_token, '');

    h.setNow(NOW + 1000);
    h.upsert(withChoices(agent('a', 'running'), choicesDoc([card({ expiresAt: NOW + 61_000 })])));
    await settle();
    assert.equal(h.calls.length, 2, 'waiting alert flushes immediately without debounce');
    const snap = h.calls[1].body;
    assert.equal(snap.state, '1');
    assert.equal(snap.attributes.sessions[0].id, 'a');
    assert.equal(snap.attributes.sessions[0].state, 'waiting');
    assert.ok(snap.attributes.alert_token, 'waiting alert carries a non-empty alert_token');
    assert.notEqual(snap.attributes.alert_token, initial.alert_token);
    assert.ok(h.timers.pendingDelays().includes(60_000), 'expiry timer armed for the remaining time until the pending card deadline');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0, 'stop clears debounce/alert/expiry timers');
});

test('R50 reporter: submitting one of two cards keeps waiting; submitting all (including sendFailed) restores running in the snapshot', async () => {
  const running = agent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t = NOW + 1000;
    h.setNow(t);
    const c1 = card({ cardId: 'c1', expiresAt: t + 60_000 });
    const c2 = card({ cardId: 'c2', expiresAt: t + 90_000 });
    h.upsert(withChoices(running, choicesDoc([c1, c2])));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting');
    const waitingToken = h.calls.at(-1).body.attributes.alert_token;
    assert.ok(waitingToken);

    // One answered, one still pending: stays waiting, no state change.
    h.setNow(t + 1000);
    h.upsert(withChoices(running, choicesDoc([{ ...c1, submission: submission() }, c2])));
    await settle();
    assert.equal(h.calls.length, 2, 'still waiting: no state change report');
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting');

    // Last card answered with sendFailed:true -> still a submission object -> immediate exit from waiting.
    h.setNow(t + 2000);
    h.upsert(withChoices(running, choicesDoc([{ ...c1, submission: submission() }, { ...c2, submission: submission({ sendFailed: true }) }])));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'expiry timer cleared; leaving waiting uses normal debounce');
    h.setNow(t + 3000);
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    const last = h.calls.at(-1).body;
    assert.equal(last.attributes.sessions.length, 1);
    assert.equal(last.attributes.sessions[0].state, 'running');
    assert.equal(last.state, '1');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R50 reporter: agent resolved and archived pending choices both leave waiting on the next update', async () => {
  const running = agent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    let t = NOW + 1000;
    h.setNow(t);
    h.upsert(withChoices(running, choicesDoc([card({ expiresAt: t + 60_000 })])));
    await settle();
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting');
    for (const reason of ['withdrawn', 'answered_in_chat', 'superseded']) {
      // Re-arm waiting first, then resolve with each reason.
      h.setNow(t += 1000);
      h.upsert(withChoices(running, choicesDoc([card({ cardId: `p-${reason}`, expiresAt: t + 60_000 })])));
      await settle();
      assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting', `pending before resolving ${reason}`);
      h.setNow(t += 1000);
      h.upsert(withChoices(running, choicesDoc([card({ cardId: `p-${reason}`, expiresAt: t + 60_000, resolved: resolved(reason) })])));
      await settle();
      assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], `resolve ${reason} clears expiry timer`);
      h.timers.fireTimeout(DEBOUNCE_MS);
      await settle();
      assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'running', `resolve ${reason} restores running in snapshot`);
      t += 1000;
    }
    // Archived document with a still-future card: leaves waiting and clears the expiry timer.
    h.setNow(t += 1000);
    const archCard = card({ cardId: 'arch-1', expiresAt: t + 60_000 });
    h.upsert(withChoices(running, choicesDoc([archCard])));
    await settle();
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [60_000], 'pending archived-later card arms its expiry timer');
    h.setNow(t += 1000);
    h.upsert(withChoices(running, choicesDoc([archCard], { archivedAt: t })));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'archived doc clears expiry timer');
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'running');
  } finally {
    h.reporter.stop();
  }
});

test('R50 timer: single expiry timer tracks the earliest pending card across sessions and re-arms on submit/resolve', async () => {
  const h = harness([]);
  try {
    await h.reporter.start();
    const t = NOW;
    const a = agent('a', 'running');
    const b = agent('b', 'running');
    const aCard1 = card({ cardId: 'a1', expiresAt: t + 6000 });
    const aCard2 = card({ cardId: 'a2', expiresAt: t + 9000 });
    const bCard = card({ cardId: 'b1', expiresAt: t + 3000 });

    h.upsert(withChoices(a, choicesDoc([aCard1, aCard2])));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [6000], 'one timer for the earliest card of session a');
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting');

    h.upsert(withChoices(b, choicesDoc([bCard])));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [3000], 'earlier deadline in session b replaces the timer');

    // Submitting b's only card leaves a pending: expiry timer returns to a's earliest (6000).
    h.upsert(withChoices(b, choicesDoc([{ ...bCard, submission: submission() }])));
    await settle();
    assert.ok(h.timers.pendingDelays().includes(DEBOUNCE_MS), 'b waiting->running debounced');
    assert.ok(h.timers.pendingDelays().includes(6000), 'earliest pending deadline is a1 again');
    assert.ok(!h.timers.pendingDelays().includes(3000), 'stale b deadline timer cleared');

    // Resolving a1 leaves a2: timer moves to 9000.
    h.upsert(withChoices(a, choicesDoc([{ ...aCard1, resolved: resolved('answered_in_chat') }, aCard2])));
    await settle();
    assert.ok(h.timers.pendingDelays().includes(9000), 'timer refreshed to next pending card');
    assert.ok(!h.timers.pendingDelays().includes(6000));

    // Resolving a2 leaves no pending choices at all: the expiry timer is gone entirely.
    h.upsert(withChoices(a, choicesDoc([{ ...aCard1, resolved: resolved('answered_in_chat') }, { ...aCard2, resolved: resolved('withdrawn') }])));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'no expiry timer remains when no card is pending');

    // Removing the last pending session also clears it.
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    h.upsert(withChoices(a, choicesDoc([card({ cardId: 'a3', expiresAt: t + 20_000 })])));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [20_000]);
    h.remove('a');
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'removal clears the expiry timer');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R50 timer: expiry beyond the 32-bit setTimeout range is armed in bounded chunks', async () => {
  const MAX = reporterMod.CHOICES_EXPIRY_MAX_DELAY_MS;
  assert.equal(typeof MAX, 'number', 'CHOICES_EXPIRY_MAX_DELAY_MS export is required');
  assert.ok(Number.isFinite(MAX) && MAX > 0 && MAX <= 2_147_483_647, 'chunk bound must be finite and 32-bit safe');
  const h = harness([], { nowMs: NOW });
  try {
    await h.reporter.start();
    const total = 5_000_000_000; // > 2^31-1 ms: a single raw setTimeout would overflow to 1ms
    const expiresAt = NOW + total;
    h.upsert(withChoices(agent('a', 'running'), choicesDoc([card({ expiresAt })])));
    await settle();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.timers.pendingDelays(), [MAX], 'first chunk capped at the bounded maximum, never the raw overflowing delay');
    assert.ok(h.timers.pendingDelays().every((ms) => ms <= 2_147_483_647));

    h.setNow(NOW + MAX);
    h.timers.fireTimeout(MAX);
    await settle();
    assert.ok(h.timers.pendingDelays().includes(MAX), 'still beyond one chunk -> next bounded chunk');
    assert.equal(h.calls.length, 1, 'an intermediate chunk while still pending changes nothing and posts nothing');
    assert.equal(h.calls.at(-1).body.attributes.sessions[0].state, 'waiting');

    h.setNow(NOW + 2 * MAX);
    h.timers.fireTimeout(MAX);
    await settle();
    const remainder = expiresAt - (NOW + 2 * MAX);
    assert.ok(remainder > 0 && remainder < MAX);
    assert.deepEqual(h.timers.pendingDelays(), [remainder], 'final chunk targets the exact deadline');
    assert.equal(h.calls.length, 1);

    h.setNow(expiresAt);
    h.timers.fireTimeout(remainder);
    await settle();
    assert.equal(h.calls.length, 2, 'deadline chunk recomputes and reports once');
    const last = h.calls.at(-1).body;
    assert.equal(last.attributes.sessions[0].state, 'running');
    assert.equal(last.state, '1');
    assert.deepEqual(h.timers.pendingDelays(), [], 'expired timer is not re-armed');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R50 timer: expiry callback firing just before the wall-clock deadline stays armed from its sample and reports at expiry', async () => {
  const t = NOW + 1000;
  const delay = 180;
  const expiresAt = t + delay;
  let clock = t;
  let crossing = false;
  let crossingCalls = 0;
  const now = () => {
    if (!crossing) return clock;
    crossingCalls += 1;
    return crossingCalls === 1 ? expiresAt - 1 : expiresAt;
  };
  const h = harness([], { now });
  try {
    await h.reporter.start();
    h.upsert(withChoices(agent('a', 'running'), choicesDoc([card({ expiresAt })])));
    await settle();
    assert.equal(h.calls.length, 1, 'waiting alert delivered immediately');
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [delay], 'expiry timer armed for the full remaining delay');

    // The real host timer can fire a hair early relative to the wall clock: the reconcile sample is
    // still inside the pending window (expiresAt - 1), while the clock ticks onto expiresAt before a
    // second, independent scheduling read would happen.
    crossing = true;
    h.timers.fireTimeout(delay);
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [1], 'the still-pending reconcile sample keeps one timer armed for the exact remaining 1ms');
    assert.equal(h.calls.length, 1, 'nothing is reported before the card actually expires');

    crossing = false;
    clock = expiresAt;
    h.timers.fireTimeout(1);
    await settle();
    assert.equal(h.calls.length, 2, 'deadline report fires without any new agent event');
    const last = h.calls.at(-1).body;
    assert.equal(last.state, '1');
    assert.equal(last.attributes.sessions[0].state, 'running');
    assert.deepEqual(h.timers.pendingDelays(), [], 'expired timer is not re-armed');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R50 timer: a recompute that samples just before expiry and arms after it must not drop the live expiry timer', async () => {
  const t = NOW + 1000;
  const delay = 180;
  const expiresAt = t + delay;
  let clock = t;
  let crossing = false;
  let crossingCalls = 0;
  const now = () => {
    if (!crossing) return clock;
    crossingCalls += 1;
    return crossingCalls === 1 ? expiresAt - 1 : expiresAt;
  };
  const h = harness([], { now });
  const running = agent('a', 'running');
  try {
    await h.reporter.start();
    h.upsert(withChoices(running, choicesDoc([card({ expiresAt })])));
    await settle();
    assert.equal(h.calls.length, 1, 'waiting alert delivered immediately');
    assert.deepEqual(h.timers.pendingDelays(), [delay], 'expiry timer armed while waiting');

    // An unrelated upsert is delivered 1ms before the deadline: reconcile still classifies the card
    // as pending (waiting -> waiting), but the wall clock crosses expiresAt before the timer would
    // be re-armed. The existing timer must be refreshed from the same sample, never cleared and lost.
    crossing = true;
    h.upsert(withChoices(running, choicesDoc([card({ expiresAt })])));
    await settle();
    assert.deepEqual(h.timers.pendingDelays(), [1], 'expiry timer is re-armed for the remaining 1ms from the reconcile sample instead of being cleared and lost');
    assert.equal(h.calls.length, 1, 'unchanged waiting state posts nothing extra');

    crossing = false;
    clock = expiresAt;
    h.timers.fireTimeout(1);
    await settle();
    assert.equal(h.calls.length, 2, 'the kept timer reports expiry with no further events');
    const last = h.calls.at(-1).body;
    assert.equal(last.state, '1');
    assert.equal(last.attributes.sessions[0].state, 'running');
    assert.deepEqual(h.timers.pendingDelays(), [], 'expired timer is not re-armed');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

// --- Real timer expiry without any new agent_update event -------------------------------------

test('R50 timer: real timer expiry with no new events recomputes and reports exit from waiting', async () => {
  const timers = realTrackingTimers();
  const h = harness([], { timers, now: () => Date.now() });
  try {
    await h.reporter.start();
    assert.equal(h.calls.length, 0, 'empty start posts nothing');
    const upsertedAt = Date.now();
    const expiresAt = upsertedAt + 180;
    // No further agent_update/remove/snapshot event is ever delivered after this upsert.
    h.upsert(withChoices(agent('a', 'running'), choicesDoc([card({ expiresAt })])));

    assert.equal(await waitFor(() => h.calls.length >= 1, 300), true, 'waiting is reported immediately on the transition');
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'waiting');
    assert.equal(h.calls[0].body.state, '1');
    assert.ok(h.calls[0].body.attributes.alert_token, 'waiting alert token delivered');
    assert.equal(h.calls[0].timer, null, 'waiting alert was emitted by the upsert transition itself, not by a timer callback');
    const armedTimeouts = [...timers.active.values()].filter((handle) => handle.kind === 'timeout');
    assert.equal(armedTimeouts.length, 1, 'exactly one real timeout (the card expiry) is armed while waiting');
    const expiryTimer = armedTimeouts[0];
    assert.ok(expiryTimer.ms > 0 && expiryTimer.ms <= 180, `expiry timeout armed for the remaining card lifetime (got ${expiryTimer.ms}ms)`);

    // Only the real expiry timer can produce the next report (heartbeat is 60s, ordinary debounce 400ms).
    // The observation budget is deliberately load-tolerant: host CPU contention may deschedule this
    // process, which delays the test's polling but must not be mistaken for a late production report.
    // Promptness is asserted causally below from the timer callback that actually emitted the POST.
    assert.equal(await waitFor(() => h.calls.length >= 2, 10_000), true, 'real timer must trigger recompute and report without any new event');
    await settle();
    assert.equal(h.calls.length, 2, 'exactly one expiry report');
    const expiryCall = h.calls[1];
    const last = expiryCall.body;
    assert.equal(last.state, '1');
    assert.equal(last.attributes.sessions.length, 1);
    assert.equal(last.attributes.sessions[0].id, 'a');
    assert.equal(last.attributes.sessions[0].state, 'running', 'expired orange reverts to the original running state');
    assert.ok(expiryCall.at >= expiresAt, 'reported only after the card actually expired');
    // Causal promptness: the second POST was started synchronously inside a real timeout callback
    // whose delay is bounded by this card's remaining lifetime. It therefore came from the expiry
    // timer itself, not from the 400ms ordinary debounce, the 3s/8s/15s snapshot retry or the 60s heartbeat interval.
    assert.ok(expiryCall.timer !== null && expiryCall.timer.kind === 'timeout', `expiry report must be emitted from an expiry timeout callback (got ${JSON.stringify(expiryCall.timer)})`);
    assert.ok(expiryCall.timer.ms > 0 && expiryCall.timer.ms <= expiryTimer.ms, `expiry callback delay ${expiryCall.timer.ms}ms must stay within the armed expiry remainder ${expiryTimer.ms}ms`);
    assert.equal(timers.pendingTimeouts(), 0, 'the expiry timeout is not re-armed after the card expired');
  } finally {
    h.reporter.stop();
  }
  assert.equal(timers.active.size, 0, 'stop clears expiry timer, heartbeat and fallback tick');
});

test('R50 timer: stop/dispose clears the expiry timer with zero leaks and zero late reports', async () => {
  const timers = realTrackingTimers();
  const h = harness([], { timers, now: () => Date.now() });
  try {
    await h.reporter.start();
    const expiresAt = Date.now() + 220;
    h.upsert(withChoices(agent('a', 'running'), choicesDoc([card({ expiresAt })])));
    assert.equal(await waitFor(() => h.calls.length >= 1, 300), true);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'waiting');
    const armed = timers.pendingDelays();
    assert.ok(armed.some((ms) => ms > 0 && ms <= 220), `expiry timer must be armed (active delays: ${armed.join(',')})`);
    assert.ok(timers.pendingIntervals() > 0, 'reporter heartbeat/tick intervals are active while running');

    // Plugin dispose path calls reporter.stop() (and relay-manager stop() calls each instance stop()).
    h.reporter.stop();
    assert.equal(timers.active.size, 0, 'dispose clears every timer including the choices expiry timer');
    assert.equal(timers.pendingTimeouts(), 0);
    assert.equal(timers.pendingIntervals(), 0);
    const reportsAtStop = h.calls.length;
    await sleep(360); // past the original deadline
    assert.equal(h.calls.length, reportsAtStop, 'no late report after dispose past the card deadline');
  } finally {
    h.reporter.stop();
  }
  assert.equal(timers.active.size, 0);
});

// --- Cross-host relay: same metadata via agents.list full snapshots, same expiry timer --------

function relayHarness(agents, options = {}) {
  const timers = options.timers ?? fakeTimers();
  const calls = [];
  const logs = [];
  let nowMs = options.nowMs ?? NOW;
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'company-pc', relayHosts: 'srv_TARGET=cage' });
  const fullRemoteEntries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const remoteDaemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            const entries = fullRemoteEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_r50_relay',
              subscription: {
                subscriptionId: 'sub_r50_relay',
                subscribe(o) { o.snapshot({ entries, pageInfo, subscriptionId: 'sub_r50_relay' }); return () => {}; },
                release: async () => {},
              },
            };
          }
          return { entries: fullRemoteEntries(), pageInfo: { hasMore: false, nextCursor: null } };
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
      now: () => nowMs,
      fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    }),
  });
  return {
    manager, settings, timers, calls, logs,
    setNow(ms) { nowMs = ms; },
  };
}

test('R50 relay: relayed host pending choices is reported as waiting on the target sensor and expires automatically', async () => {
  const remote = withChoices(agent('remote-main', 'running'), choicesDoc([card({ expiresAt: NOW + 5000 })]));
  const h = relayHarness([remote]);
  try {
    h.manager.start();
    await settle(14);
    assert.deepEqual(h.manager.list(), ['srv_TARGET']);
    assert.ok(h.timers.pendingDelays().includes(DEBOUNCE_MS), 'boot change debounced');
    assert.ok(h.timers.pendingDelays().includes(5000), 'relayed instance arms expiry timer from remote metadata');
    assert.equal(h.calls.length, 0, 'nothing posted before debounce');

    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    const first = h.calls[0];
    assert.ok(first.url.endsWith('/api/states/sensor.paseo_island_srv_target'), `target sensor slug: ${first.url}`);
    assert.equal(first.body.attributes.server_id, 'srv_TARGET');
    assert.equal(first.body.attributes.host_label, 'cage');
    assert.equal(first.body.attributes.reporter, 'srv_WRITER');
    assert.equal(first.body.state, '1');
    assert.equal(first.body.attributes.sessions[0].id, 'remote-main');
    assert.equal(first.body.attributes.sessions[0].state, 'waiting');

    // Deadline arrives with no new remote update: the relayed instance auto-dismisses orange.
    h.setNow(NOW + 5000);
    h.timers.fireTimeout(5000);
    await settle();
    assert.equal(h.calls.length, 2, 'relay expiry reports once without new events');
    const last = h.calls.at(-1);
    assert.ok(last.url.endsWith('/api/states/sensor.paseo_island_srv_target'));
    assert.equal(last.body.state, '1');
    assert.equal(last.body.attributes.sessions[0].state, 'running');
    assert.equal(last.body.attributes.reporter, 'srv_WRITER');
    assert.deepEqual(h.timers.pendingDelays(), [], 'relayed expiry timer cleared after firing');
  } finally {
    h.manager.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0, 'relay stop clears all timeout timers');
  assert.deepEqual(h.timers.pendingIntervals(), [], 'relay stop clears heartbeat/fallback intervals');
});

test('R50 relay: remote child choices metadata never enters the relayed snapshot or escalates its parent', async () => {
  const parent = agent('remote-parent', 'running');
  const child = withChoices(agent('remote-child', 'idle', { parentAgentId: 'remote-parent' }), choicesDoc([card({ expiresAt: NOW + 5000 })]));
  const h = relayHarness([parent, child]);
  try {
    h.manager.start();
    await settle(14);
    assert.ok(!h.timers.pendingDelays().includes(5000), 'child choices never arm an expiry timer');
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    const snap = h.calls[0].body;
    assert.equal(snap.state, '1');
    assert.deepEqual(snap.attributes.sessions.map((s) => s.id), ['remote-parent']);
    assert.equal(snap.attributes.sessions[0].state, 'running');
    assert.ok(!snap.attributes.sessions.some((s) => s.state === 'waiting'));
  } finally {
    h.manager.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
  assert.deepEqual(h.timers.pendingIntervals(), []);
});
