import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, HEARTBEAT_MS, SNAPSHOT_RETRY_DELAYS_MS, TRANSITION_RETRY_MS } from '../server/reporter.ts';

const tick = () => new Promise((r) => setImmediate(r));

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
  const timers = fakeTimers();
  let nowMs = Date.parse('2026-12-18T10:00:00Z');
  const fetchImpl = options.fetchImpl ?? (async () => ({ ok: true, status: 200 }));
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc' });
  const daemon = {
    api: {
      agents: {
        list: async (options) => {
          if (options && options.subscribe) {
            return {
              entries: [], pageInfo: { hasMore: false, nextCursor: null },
              subscription: { subscribe(o) { observer = o; return () => {}; }, release: async () => {} },
            };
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
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
    timers,
    now: () => nowMs,
    readServerId: async () => 'srv_ABC',
  });
  return {
    reporter, settings, timers, calls,
    setNow(ms) { nowMs = ms; },
    setAgents(a) { agents = a; },
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    remove(agentId) { observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
    snapshot() { observer.snapshot({ entries: agents.map((a) => ({ agent: a })), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' }); },
  };
}

const running = (id) => ({ id, title: id, status: 'running', labels: {} });
const completed = (id) => ({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {} });

test('debounced snapshot POST after change, correct slug and state count', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  assert.equal(h.timers.pendingTimeouts(), 1, 'change schedules one debounce');
  assert.equal(h.calls.length, 0, 'not posted before debounce flush');
  h.timers.flushTimeouts();
  await tick();
  const snap = h.calls.find((c) => c.url.includes('/api/states/sensor.paseo_island_srv_abc'));
  assert.ok(snap, 'snapshot posted to slug entity');
  assert.equal(snap.body.state, '1');
  assert.equal(snap.body.attributes.server_id, 'srv_ABC');
  assert.equal(snap.body.attributes.host_label, '公司-pc');
  assert.equal(snap.body.attributes.sessions[0].state, 'running');
  h.reporter.stop();
});

test('multiple changes within debounce coalesce to one POST', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.upsert(running('b'));
  h.upsert(running('c'));
  assert.equal(h.timers.pendingTimeouts(), 1, 'still one pending debounce');
  h.timers.flushTimeouts();
  await tick();
  const snaps = h.calls.filter((c) => c.url.includes('/api/states/'));
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].body.state, '3');
  h.reporter.stop();
});

test('heartbeat re-posts snapshot every 60s', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  const before = h.calls.filter((c) => c.url.includes('/api/states/')).length;
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  const after = h.calls.filter((c) => c.url.includes('/api/states/')).length;
  assert.equal(after, before + 1, 'heartbeat adds one snapshot POST');
  h.reporter.stop();
});

test('transition into completed posts an event', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  const ev = h.calls.find((c) => c.url.includes('/api/events/paseo_island_transition'));
  assert.ok(ev, 'transition event posted');
  assert.equal(ev.body.to, 'completed');
  assert.equal(ev.body.from, 'running');
  assert.equal(ev.body.agent_id, 'a');
  assert.equal(ev.body.server_id, 'srv_ABC');
  h.reporter.stop();
});

test('first snapshot does not post historical transitions', async () => {
  const h = harness([completed('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/events/')).length, 0);
  h.reporter.stop();
});

test('disabled gate suppresses POSTs', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.settings.set({ enabled: false, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc' });
  await tick();
  h.timers.flushTimeouts();
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.calls.length, 0, 'no POST while disabled');
  h.reporter.stop();
});

test('cross-host child upsert is never reported', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert({ id: 'child', title: 'child', status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: { 'paseo.parent-agent-id': 'remote', 'paseo.parent-server-id': 'srv_other' } });
  h.timers.flushTimeouts();
  await tick();
  const snaps = h.calls.filter((c) => c.url.includes('/api/states/'));
  const last = snaps[snaps.length - 1];
  assert.equal(last.body.state, '1', 'child not counted');
  assert.ok(!last.body.attributes.sessions.some((s) => s.id === 'child'));
  assert.equal(h.calls.filter((c) => c.url.includes('/api/events/')).length, 0, 'no child transition');
  h.reporter.stop();
});

test('removal updates snapshot count', async () => {
  const h = harness([running('a'), running('b')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.remove('b');
  h.timers.flushTimeouts();
  await tick();
  const snaps = h.calls.filter((c) => c.url.includes('/api/states/'));
  assert.equal(snaps[snaps.length - 1].body.state, '1');
  h.reporter.stop();
});

test('snapshot failure schedules a 3s retry that rebuilds the latest snapshot and resets backoff on success', async () => {
  let mode = 'fail';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/states/')).length, 1, 'initial POST attempted');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'first failure schedules a 3s retry');
  mode = 'ok';
  h.setNow(Date.parse('2026-12-18T10:00:05Z'));
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[0]);
  await tick();
  const snaps = h.calls.filter((c) => c.url.includes('/api/states/'));
  assert.equal(snaps.length, 2, 'retry posted a second snapshot');
  assert.equal(snaps[1].body.state, '1');
  assert.equal(snaps[1].body.attributes.sessions[0].id, 'a');
  assert.equal(snaps[1].body.attributes.updated_at, '2026-12-18T10:00:05.000Z', 'retry rebuilds the snapshot instead of re-sending the stale body');
  assert.deepEqual(h.timers.pendingDelays(), [], 'no retry pending after success');
  mode = 'fail';
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'attempt counter reset: next failure starts again at 3s');
  h.reporter.stop();
});

test('snapshot retries back off 3s/8s/15s then stop, leaving the heartbeat as fallback', async () => {
  const h = harness([running('a')], { fetchImpl: async () => ({ ok: false, status: 500 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [3000]);
  h.timers.fireTimeout(3000);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [8000]);
  h.timers.fireTimeout(8000);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [15000]);
  h.timers.fireTimeout(15000);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [], 'no fast retry after the third failure');
  const count = h.calls.filter((c) => c.url.includes('/api/states/')).length;
  assert.equal(count, 4, 'initial POST + exactly 3 retries');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/states/')).length, count + 1, 'heartbeat still re-posts');
  assert.deepEqual(h.timers.pendingDelays(), [], 'heartbeat failure does not restart fast retries');
  h.reporter.stop();
});

test('snapshot fetch rejection enters the same bounded backoff', async () => {
  const h = harness([running('a')], { fetchImpl: async () => { throw new Error('network down'); } });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[0]);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[1]]);
  h.reporter.stop();
});

test('new change during snapshot retry wait cancels the retry and debounces the latest snapshot', async () => {
  let fail = true;
  const h = harness([running('a')], { fetchImpl: async () => (fail ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);
  fail = false;
  h.upsert(running('b'));
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'old retry cancelled, normal debounce scheduled');
  h.timers.flushTimeouts();
  await tick();
  const snaps = h.calls.filter((c) => c.url.includes('/api/states/'));
  assert.equal(snaps.length, 2);
  assert.equal(snaps[1].body.state, '2', 'debounced snapshot carries the latest sessions');
  assert.deepEqual(h.timers.pendingDelays(), []);
  h.reporter.stop();
});

test('failed transition retries once after 3s while the session stays in the same alert state', async () => {
  let failEvents = true;
  const h = harness([running('a')], { fetchImpl: async (url) => (url.includes('/api/events/') && failEvents ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  const events = () => h.calls.filter((c) => c.url.includes('/api/events/'));
  assert.equal(events().length, 1);
  assert.ok(h.timers.pendingDelays().includes(TRANSITION_RETRY_MS), 'transition retry scheduled');
  failEvents = false;
  h.timers.fireTimeout(TRANSITION_RETRY_MS);
  await tick();
  assert.equal(events().length, 2, 'retried exactly once');
  assert.equal(events()[1].body.agent_id, 'a');
  assert.equal(events()[1].body.from, 'running');
  assert.equal(events()[1].body.to, 'completed');
  assert.ok(!h.timers.pendingDelays().includes(TRANSITION_RETRY_MS), 'no second transition retry');
  h.reporter.stop();
});

test('transition retry is cancelled when the session returns to running within 3s', async () => {
  const h = harness([running('a')], { fetchImpl: async (url) => (url.includes('/api/events/') ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/events/')).length, 1);
  h.upsert(running('a'));
  await tick();
  h.timers.fireTimeout(TRANSITION_RETRY_MS);
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/events/')).length, 1, 'no stale transition re-post after recovery');
  h.reporter.stop();
});

test('transition retry is cancelled when the session is already read and leaves the snapshot', async () => {
  const h = harness([running('a')], { fetchImpl: async (url) => (url.includes('/api/events/') ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  h.upsert({ id: 'a', title: 'a', status: 'idle', labels: {} });
  await tick();
  h.timers.fireTimeout(TRANSITION_RETRY_MS);
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/events/')).length, 1, 'no late alert for an already-read session');
  h.reporter.stop();
});

test('transition retry fires at most once even when it fails again', async () => {
  const h = harness([running('a')], { fetchImpl: async (url) => (url.includes('/api/events/') ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  h.timers.fireTimeout(TRANSITION_RETRY_MS);
  await tick();
  assert.equal(h.calls.filter((c) => c.url.includes('/api/events/')).length, 2, 'initial + single retry');
  assert.ok(!h.timers.pendingDelays().includes(TRANSITION_RETRY_MS), 'no further retry after allowRetry=false');
  h.reporter.stop();
});

test('stop clears all snapshot and transition retry timers', async () => {
  const h = harness([running('a')], { fetchImpl: async () => ({ ok: false, status: 500 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  assert.deepEqual(h.timers.pendingDelays().sort((x, y) => x - y), [TRANSITION_RETRY_MS, SNAPSHOT_RETRY_DELAYS_MS[0]], 'both retry kinds pending before stop');
  const before = h.calls.length;
  h.reporter.stop();
  assert.equal(h.timers.pendingTimeouts(), 0, 'no pending timers after stop');
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.calls.length, before, 'no POST after stop');
});

test('alert transition cancels the pending debounce and posts the snapshot before the transition event', async () => {
  let resolveSnapshot;
  const snapshotGate = new Promise((r) => { resolveSnapshot = r; });
  const h = harness([running('a')], {
    fetchImpl: async (url) => {
      if (url.includes('/api/states/')) { await snapshotGate; }
      return { ok: true, status: 200 };
    },
  });
  await h.reporter.start();
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'normal change is debounced');
  assert.equal(h.calls.length, 0, 'nothing posted before the alert');
  h.upsert(completed('a'));
  await tick();
  const snaps = () => h.calls.filter((c) => c.url.includes('/api/states/'));
  const events = () => h.calls.filter((c) => c.url.includes('/api/events/'));
  assert.equal(h.timers.pendingTimeouts(), 0, 'pending debounce cancelled by the alert flush');
  assert.equal(snaps().length, 1, 'snapshot POST issued immediately');
  assert.equal(events().length, 0, 'transition waits for the in-flight snapshot');
  resolveSnapshot();
  await tick();
  assert.equal(snaps().length, 1, 'no extra snapshot');
  assert.equal(events().length, 1, 'transition posted right after the snapshot resolves');
  assert.equal(events()[0].body.to, 'completed');
  assert.ok(h.calls[0].url.includes('/api/states/'), 'snapshot recorded before the transition');
  assert.ok(h.calls[1].url.includes('/api/events/'));
  h.reporter.stop();
});

test('non-alert changes (running add/remove and completed->idle read) keep the 1s debounce', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  const snaps = () => h.calls.filter((c) => c.url.includes('/api/states/'));
  const events = () => h.calls.filter((c) => c.url.includes('/api/events/'));
  assert.equal(snaps().length, 1);
  h.upsert(running('b'));
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'running add debounces');
  assert.equal(snaps().length, 1, 'no POST before flush');
  h.remove('b');
  assert.equal(h.timers.pendingTimeouts(), 1, 'running remove coalesces into the same debounce');
  assert.equal(snaps().length, 1);
  h.timers.flushTimeouts();
  await tick();
  assert.equal(snaps().length, 2);
  assert.equal(snaps()[1].body.state, '1');
  assert.equal(events().length, 0, 'no alert transition for running changes');
  h.upsert(completed('a'));
  await tick();
  assert.equal(snaps().length, 3, 'alert flushes immediately');
  assert.equal(events().length, 1);
  h.upsert({ id: 'a', title: 'a', status: 'idle', labels: {} });
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'completed->idle read debounces, no alert');
  assert.equal(snaps().length, 3, 'no immediate POST for the read');
  assert.equal(events().length, 1);
  h.timers.flushTimeouts();
  await tick();
  assert.equal(snaps().length, 4);
  assert.equal(snaps()[3].body.state, '0', 'read session leaves the snapshot');
  h.reporter.stop();
});

test('stale transition is skipped when the session returns to running while the snapshot is in flight', async () => {
  let resolveSnapshot;
  const snapshotGate = new Promise((r) => { resolveSnapshot = r; });
  const h = harness([running('a')], {
    fetchImpl: async (url) => {
      if (url.includes('/api/states/')) { await snapshotGate; }
      return { ok: true, status: 200 };
    },
  });
  await h.reporter.start();
  h.upsert(completed('a'));
  await tick();
  const events = () => h.calls.filter((c) => c.url.includes('/api/events/'));
  assert.equal(h.calls.filter((c) => c.url.includes('/api/states/')).length, 1, 'immediate snapshot in flight');
  assert.equal(events().length, 0);
  h.upsert(running('a'));
  await tick();
  assert.equal(events().length, 0, 'still no transition while snapshot unresolved');
  resolveSnapshot();
  await tick();
  assert.equal(events().length, 0, 'recovered session never gets the stale completed alert');
  h.reporter.stop();
});

test('stale transition is skipped when the session is read while the snapshot is in flight', async () => {
  let resolveSnapshot;
  const snapshotGate = new Promise((r) => { resolveSnapshot = r; });
  const h = harness([running('a')], {
    fetchImpl: async (url) => {
      if (url.includes('/api/states/')) { await snapshotGate; }
      return { ok: true, status: 200 };
    },
  });
  await h.reporter.start();
  h.upsert(completed('a'));
  await tick();
  const events = () => h.calls.filter((c) => c.url.includes('/api/events/'));
  assert.equal(events().length, 0);
  h.upsert({ id: 'a', title: 'a', status: 'idle', labels: {} });
  await tick();
  resolveSnapshot();
  await tick();
  assert.equal(events().length, 0, 'already-read session never gets the stale completed alert');
  h.reporter.stop();
});

test('failed immediate snapshot backs off 3s while the transition still posts and retries in parallel', async () => {
  let mode = 'fail';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  const snaps = () => h.calls.filter((c) => c.url.includes('/api/states/'));
  const events = () => h.calls.filter((c) => c.url.includes('/api/events/'));
  assert.equal(snaps().length, 1, 'initial snapshot attempted');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'initial failure schedules a 3s snapshot retry');
  h.upsert(completed('a'));
  await tick();
  assert.equal(snaps().length, 2, 'alert flush issues an immediate snapshot');
  assert.equal(events().length, 1, 'transition still posted after the failed snapshot');
  assert.deepEqual(h.timers.pendingDelays().sort((x, y) => x - y), [SNAPSHOT_RETRY_DELAYS_MS[0], TRANSITION_RETRY_MS], 'snapshot backoff and same-state transition retry pending in parallel');
  mode = 'ok';
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[0]);
  await tick();
  assert.equal(snaps().length, 3, 'snapshot retry re-sends the latest state');
  assert.equal(snaps()[2].body.attributes.sessions[0].state, 'completed');
  assert.equal(events().length, 2, 'transition retried once');
  assert.equal(events()[1].body.to, 'completed');
  assert.deepEqual(h.timers.pendingDelays(), [], 'no further retries after recovery');
  h.reporter.stop();
});
