import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, HEARTBEAT_MS } from '../server/reporter.ts';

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
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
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

function harness(initialAgents) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const timers = fakeTimers();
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
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers,
    now: () => Date.parse('2026-12-18T10:00:00Z'),
    readServerId: async () => 'srv_ABC',
  });
  return {
    reporter, settings, timers, calls,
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
