// Dispatch 51-B red baselines (behavioral, existing createReporter API):
// G2-2 resubscribe single-flight leak, G2-7 silent no-subscription branch,
// G2-8 HA POST log throttle, G2-9 late server-id re-read. These FAIL before the fix.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, HEARTBEAT_MS, FALLBACK_TICK_MS } from '../server/reporter.ts';
const tick = () => new Promise((r) => setImmediate(r));

function fakeTimers() {
  const timeouts = new Map(); const intervals = new Map(); let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    flushTimeouts() { const fns = [...timeouts.values()].map((t) => t.fn); timeouts.clear(); fns.forEach((fn) => fn()); },
  };
}
const baseValues = { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'x', relayHosts: '' };
function settings() {
  let current = { status: 'ready', revision: 'r1', values: { ...baseValues } };
  const ls = new Set();
  return { read: async () => current, subscribe(fn) { ls.add(fn); return () => ls.delete(fn); }, set(v) { current = { status: 'ready', revision: 'r2', values: v }; [...ls].forEach((f) => f(current)); } };
}

// G2-2: a rebuild RPC hanging across a tick must not spawn a concurrent rebuild; stop releases all.
test('G2-2 subscribeDirectory single-flight: no concurrent rebuild, stop releases every subscription', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  const subs = []; let observer = null; let gateResolve = null;
  const gate = new Promise((r) => { gateResolve = r; });
  let subscribeCalls = 0;
  const daemon = { api: { agents: { list: async (opts) => {
    if (opts && opts.subscribe) {
      subscribeCalls += 1; const n = subscribeCalls;
      if (n === 2) await gate;
      const sub = { id: n, subscribe(o) { observer = o; return () => { sub.cleaned = true; }; }, release: async () => { sub.released = true; } };
      subs.push(sub);
      return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, subscription: sub };
    }
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  } } }, close: async () => {} };
  const reporter = createReporter({ settings: settings(), log: () => {}, connect: async () => daemon, fetchImpl: async () => ({ ok: true, status: 200 }), timers, now: () => nowMs, readServerId: async () => 'srv_X' });
  await reporter.start(); await tick();
  observer.error(new Error('lost')); await tick();
  nowMs += 6000; timers.fireInterval(FALLBACK_TICK_MS); await tick();   // rebuild #2 hangs
  nowMs += FALLBACK_TICK_MS; timers.fireInterval(FALLBACK_TICK_MS); await tick(); // must NOT start #3
  gateResolve(); await tick(); await tick();
  assert.equal(subscribeCalls, 2, 'no concurrent rebuild while one is in flight');
  reporter.stop(); await tick();
  assert.ok(subs.every((s) => s.released), 'every created subscription released on stop');
});

// G2-7: no-subscription result must log (redacted) and back off, not retry every tick.
test('G2-7 no-subscription branch logs and backs off', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  const logs = []; let subscribeCalls = 0;
  const daemon = { api: { agents: { list: async (opts) => {
    if (opts && opts.subscribe) { subscribeCalls += 1; return { entries: [], pageInfo: { hasMore: false, nextCursor: null } }; } // no subscription
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  } } }, close: async () => {} };
  const reporter = createReporter({ settings: settings(), log: (m) => logs.push(m), connect: async () => daemon, fetchImpl: async () => ({ ok: true, status: 200 }), timers, now: () => nowMs, readServerId: async () => 'srv_X' });
  await reporter.start(); await tick();
  assert.equal(subscribeCalls, 1);
  assert.ok(logs.some((m) => /subscription/i.test(m)), 'no-subscription branch must leave a log');
  const before = subscribeCalls;
  nowMs += 1000; timers.fireInterval(FALLBACK_TICK_MS); await tick(); // too soon for backoff
  assert.equal(subscribeCalls, before, 'backoff must defer the next attempt');
  reporter.stop();
});

// G2-8: persistent HA POST failures throttled (1st + every 10th), recovery logged once.
test('G2-8 HA POST failure logs throttled and recovery logged', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  const logs = []; let fail = true;
  const daemon = { api: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } }, close: async () => {} };
  const reporter = createReporter({ settings: settings(), log: (m) => logs.push(m), connect: async () => daemon, fetchImpl: async () => (fail ? { ok: false, status: 500 } : { ok: true, status: 200 }), timers, now: () => nowMs, readServerId: async () => 'srv_X' });
  await reporter.start(); await tick();
  timers.flushTimeouts(); await tick();
  for (let i = 0; i < 12; i += 1) { nowMs += HEARTBEAT_MS; timers.fireInterval(HEARTBEAT_MS); await tick(); }
  const failLogs = logs.filter((m) => m.includes('HA POST') && /failed|HTTP 5/.test(m));
  assert.ok(failLogs.length <= 3, `12 failures must throttle to <=3 lines, got ${failLogs.length}`);
  fail = false; nowMs += HEARTBEAT_MS; timers.fireInterval(HEARTBEAT_MS); await tick();
  assert.ok(logs.some((m) => /recover|restored|恢复/i.test(m)), 'recovery must log once');
  reporter.stop();
});

// G2-9: server-id absent at boot then appearing must be picked up on a later tick.
test('G2-9 late server-id is re-read and reporting starts', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  let serverId = '';
  const calls = [];
  const daemon = { api: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } }, close: async () => {} };
  const reporter = createReporter({ settings: settings(), log: () => {}, connect: async () => daemon, fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; }, timers, now: () => nowMs, readServerId: async () => serverId });
  await reporter.start(); await tick();
  timers.flushTimeouts(); await tick();
  assert.equal(calls.length, 0, 'no report while serverId missing');
  serverId = 'srv_LATE';
  nowMs += FALLBACK_TICK_MS; timers.fireInterval(FALLBACK_TICK_MS); await tick();
  timers.flushTimeouts(); await tick();
  assert.ok(calls.length >= 1, 'late server-id must be picked up and reporting start');
  reporter.stop();
});
