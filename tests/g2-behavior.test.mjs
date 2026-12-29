// Dispatch 51-B red baselines (behavioral, existing createReporter API):
// G2-2 resubscribe single-flight leak, G2-7 silent no-subscription branch,
// G2-8 HA POST log throttle. G2-9 late server-id re-read is retired by R227 S-B9 (Paseo 0.23.0
// injects server.host.id); its regression slot now guards fail-closed behavior instead.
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
      const entries = []; const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null }; const subscriptionId = `sub_g2_${n}`;
      const sub = {
        id: n, subscriptionId,
        subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId }); return () => { sub.cleaned = true; }; },
        release: async () => { sub.released = true; },
      };
      subs.push(sub);
      return { entries, pageInfo, subscriptionId, subscription: sub };
    }
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  } } }, close: async () => {} };
  const reporter = createReporter({ settings: settings(), log: () => {}, connect: async () => daemon, fetchImpl: async () => ({ ok: true, status: 200 }), timers, now: () => nowMs, serverId: 'srv_X' });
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
  const reporter = createReporter({ settings: settings(), log: (m) => logs.push(m), connect: async () => daemon, fetchImpl: async () => ({ ok: true, status: 200 }), timers, now: () => nowMs, serverId: 'srv_X' });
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
  const reporter = createReporter({ settings: settings(), log: (m) => logs.push(m), connect: async () => daemon, fetchImpl: async () => (fail ? { ok: false, status: 500 } : { ok: true, status: 200 }), timers, now: () => nowMs, serverId: 'srv_X' });
  await reporter.start(); await tick();
  timers.flushTimeouts(); await tick();
  for (let i = 0; i < 12; i += 1) { nowMs += HEARTBEAT_MS; timers.fireInterval(HEARTBEAT_MS); await tick(); }
  const failLogs = logs.filter((m) => m.includes('HA POST') && /failed|HTTP 5/.test(m));
  assert.ok(failLogs.length <= 3, `12 failures must throttle to <=3 lines, got ${failLogs.length}`);
  fail = false; nowMs += HEARTBEAT_MS; timers.fireInterval(HEARTBEAT_MS); await tick();
  assert.ok(logs.some((m) => /recover|restored|恢复/i.test(m)), 'recovery must log once');
  reporter.stop();
});

// G2-9 retired (R227 S-B9): the old implementation polled a host-internal file from the fallback
// tick to pick up a late identity. Under Paseo 0.23.0 the identity is server.host.id, injected
// synchronously at contribute time; its absence is fail-closed and no tick can revive it.
test('G2-9 retired (R227 S-B9): absent injected identity stays fail-closed with no polling or late revival', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  const logs = []; let connects = 0; const calls = [];
  const daemon = { api: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } }, close: async () => {} };
  const reporter = createReporter({ settings: settings(), log: (m) => logs.push(m), connect: async () => { connects += 1; return daemon; }, fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; }, timers, now: () => nowMs, serverId: '' });
  await reporter.start(); await tick();
  for (let i = 0; i < 5; i += 1) { nowMs += FALLBACK_TICK_MS; timers.fireInterval(FALLBACK_TICK_MS); await tick(); }
  timers.flushTimeouts(); await tick();
  assert.equal(connects, 0, 'no daemon connection without an injected identity');
  assert.equal(calls.length, 0, 'no report when the injected identity is missing');
  assert.equal(logs.filter((m) => m.includes('missing server.host.id')).length, 1, 'one explicit sanitized warning, no tick spam');
  reporter.stop();
});

test('G1-RPT-02: fullList recovery resets listFailStreak and logs recovery, next failure logs immediately as x1', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  const logs = [];
  let failList = true;
  const daemon = { api: { agents: { list: async (opts) => {
    if (opts && opts.subscribe) {
      const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null }; const subscriptionId = 'sub_g2_fail1';
      return {
        entries: null, pageInfo, subscriptionId,
        subscription: { subscriptionId, subscribe(o) { o.snapshot({ entries: null, pageInfo, subscriptionId }); return () => {}; }, release: async () => {} },
      };
    }
    if (failList) throw new Error('transient list boom');
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  } } }, close: async () => {} };
  const reporter = createReporter({
    settings: settings(),
    log: (m) => logs.push(m),
    connect: async () => daemon,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    timers,
    now: () => nowMs,
    serverId: 'srv_X',
  });
  await reporter.start(); await tick();
  // Wait for first fullList failure (x1).
  assert.equal(logs.filter((m) => m.includes('Full list failed (x1)')).length, 1);

  // Trigger a subscription error so fallback tick calls fullList again and succeeds.
  // Use a fresh daemon where fullList succeeds via snapshot-free recovery.
  // Better: drive fallback tick by failing initial subscribe too.
  reporter.stop();

  const logs2 = [];
  let obs = null;
  let fail2 = true;
  const daemon2 = { api: { agents: { list: async (opts) => {
    if (opts && opts.subscribe) {
      const entries = fail2 ? null : [];
      const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
      const subscriptionId = `sub_g2_${fail2 ? 'bad' : 'good'}`;
      return {
        entries, pageInfo, subscriptionId,
        subscription: { subscriptionId, subscribe(o) { obs = o; o.snapshot({ entries, pageInfo, subscriptionId }); return () => {}; }, release: async () => {} },
      };
    }
    if (fail2) throw new Error('transient list boom');
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  } } }, close: async () => {} };
  const reporter2 = createReporter({
    settings: settings(),
    log: (m) => logs2.push(m),
    connect: async () => daemon2,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    timers,
    now: () => nowMs,
    serverId: 'srv_X',
  });
  await reporter2.start(); await tick();
  assert.equal(logs2.filter((m) => m.includes('Full list failed (x1)')).length, 1);
  // Drop subscription so fallback tick drives fullList.
  obs.error(new Error('drop')); await tick();
  fail2 = false;
  nowMs += FALLBACK_TICK_MS; timers.fireInterval(FALLBACK_TICK_MS); await tick(); await tick();
  assert.ok(logs2.some((m) => m.includes('Full list recovered after 1 failure(s)')), `expected recovery log, got: ${JSON.stringify(logs2)}`);
  // Drop again if re-subscribed, then fail fullList again: MUST log x1 immediately (streak reset).
  if (obs) { obs.error(new Error('drop2')); await tick(); }
  fail2 = true;
  nowMs += FALLBACK_TICK_MS; timers.fireInterval(FALLBACK_TICK_MS); await tick(); await tick();
  assert.equal(logs2.filter((m) => m.includes('Full list failed (x1)')).length, 2, `expected second x1 log after recovery, got: ${JSON.stringify(logs2)}`);
  reporter2.stop();
});
