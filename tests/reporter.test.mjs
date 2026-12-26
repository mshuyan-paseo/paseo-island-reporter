import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, HEARTBEAT_MS, FALLBACK_TICK_MS, SNAPSHOT_RETRY_DELAYS_MS, CONNECT_RETRY_DELAYS_MS } from '../server/reporter.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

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
    pendingIntervals: () => [...intervals.values()].map((i) => i.ms),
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
  const timers = fakeTimers();
  let nowMs = Date.parse('2026-12-18T10:00:00Z');
  const fetchImpl = options.fetchImpl ?? (async () => ({ ok: true, status: 200 }));
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: options.hostLabel ?? '公司-pc', relayHosts: '' });
  let listCalls = 0;
  let subscribeCalls = 0;
  let subscribeFailTimes = options.subscribeFailTimes ?? 0;
  // 旧 listFailTimes 用例验证首次全量同步失败的盲窗门控；新架构首次同步由订阅首快照驱动，
  // 这里把剩余失败次数映射为“首快照/后续快照投递不完整页”触发同一 Full list failed 路径。
  let initialReplayFailures = options.listFailTimes ?? 0;
  const fullEntries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            subscribeCalls += 1;
            if (subscribeCalls <= subscribeFailTimes) throw new Error('subscribe boom');
            const entries = fullEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            const subscriptionId = `sub_reporter_${subscribeCalls}`;
            return {
              entries, pageInfo, subscriptionId,
              subscription: {
                subscriptionId,
                subscribe(o) {
                  observer = o;
                  // 真实 @getpaseo/client@0.22.4：subscribe 时同步回放首快照。
                  if (initialReplayFailures > 0) {
                    initialReplayFailures -= 1;
                    o.snapshot({ entries: null, pageInfo, subscriptionId });
                  } else {
                    o.snapshot({ entries, pageInfo, subscriptionId });
                  }
                  return () => {};
                },
                release: async () => {},
              },
            };
          }
          listCalls += 1;
          if (options.onListCall) return options.onListCall(listCalls);
          if (options.listFailTimes && listCalls <= options.listFailTimes) throw new Error('rpc boom');
          if (options.listFailAfter !== undefined && listCalls > options.listFailAfter) throw new Error('rpc boom');
          return { entries: fullEntries(), pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    },
    close: async () => {},
  };
  let connectCalls = 0;
  const connect = options.connect ?? (async () => {
    connectCalls += 1;
    if (options.connectFails && connectCalls <= options.connectFails) throw new Error('daemon not ready');
    return daemon;
  });
  const reporter = createReporter({
    settings,
    log: (m) => logs.push(m),
    connect,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
    timers,
    now: () => nowMs,
    readServerId: options.readServerId ?? (async () => 'srv_ABC'),
    ...(options.reporterServerId ? { reporterServerId: options.reporterServerId } : {}),
  });
  return {
    reporter, settings, timers, calls, logs, daemon,
    connectCalls: () => connectCalls,
    subscribeCalls: () => subscribeCalls,
    setSubscribeFailTimes(n) { subscribeFailTimes = n; },
    setNow(ms) { nowMs = ms; },
    setAgents(a) { agents = a; },
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    remove(agentId) { observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
    error() { observer.error(new Error('transport lost')); },
    snapshot() {
      if (initialReplayFailures > 0) {
        initialReplayFailures -= 1;
        observer.snapshot({ entries: null, pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });
      } else {
        observer.snapshot({ entries: fullEntries(), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });
      }
    },
    snapshotWith(payload) { observer.snapshot({ ...payload, subscriptionId: 's' }); },
    states() { return calls.filter((c) => c.url.includes('/api/states/')); },
    events() { return calls.filter((c) => c.url.includes('/api/events/')); },
  };
}

// R107：列表条目按真实 Paseo 0.22.4 完整快照（含必填 pendingPermissions）构造。
const running = (id) => withFullSnapshot({ id, title: id, status: 'running', labels: {}, pendingPermissions: [] });
const completed = (id) => withFullSnapshot({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, pendingPermissions: [] });
const waiting = (id) => withFullSnapshot({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'permission', labels: {}, pendingPermissions: [] });
const read = (id) => withFullSnapshot({ id, title: id, status: 'idle', labels: {}, pendingPermissions: [] });

// --- Regression: debounce / coalesce / heartbeat / gating / filtering -------------------------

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
  assert.equal(h.events().length, 0);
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
  assert.equal(h.states().length, 1);
  assert.equal(h.states()[0].body.state, '3');
  h.reporter.stop();
});

test('heartbeat re-posts snapshot every 60s', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  const before = h.states().length;
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, before + 1, 'heartbeat adds one snapshot POST');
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
  const snaps = h.states();
  const last = snaps[snaps.length - 1];
  assert.equal(last.body.state, '1', 'child not counted');
  assert.ok(!last.body.attributes.sessions.some((s) => s.id === 'child'));
  assert.equal(h.events().length, 0, 'no child transition');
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
  const snaps = h.states();
  assert.equal(snaps[snaps.length - 1].body.state, '1');
  h.reporter.stop();
});

// --- Snapshot backoff (no alert token involved) ----------------------------------------------

test('snapshot failure schedules a 3s retry that rebuilds the latest snapshot and resets backoff on success', async () => {
  let mode = 'fail';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'initial POST attempted');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'first failure schedules a 3s retry');
  mode = 'ok';
  h.setNow(Date.parse('2026-12-18T10:00:05Z'));
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[0]);
  await tick();
  const snaps = h.states();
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
  const count = h.states().length;
  assert.equal(count, 4, 'initial POST + exactly 3 retries');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, count + 1, 'heartbeat still re-posts');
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
  const snaps = h.states();
  assert.equal(snaps.length, 2);
  assert.equal(snaps[1].body.state, '2', 'debounced snapshot carries the latest sessions');
  assert.deepEqual(h.timers.pendingDelays(), []);
  h.reporter.stop();
});

// --- Scenario 1: boot first snapshot carries an empty alert_token -----------------------------

test('first boot snapshot carries empty alert_token even when a session is already completed', async () => {
  const h = harness([completed('a'), running('b')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1);
  assert.equal(h.states()[0].body.attributes.alert_token, '', 'boot never replays historical alerts');
  assert.equal(h.states()[0].body.state, '2');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

// --- Scenario 2: alert into completed/waiting = ONE snapshot with a non-empty token -----------

test('alert into completed cancels debounce and posts ONE snapshot with a non-empty alert_token; heartbeat and normal changes keep the confirmed token', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states()[0].body.attributes.alert_token, '', 'boot token empty');
  h.upsert(running('b'));
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'normal add debounced');
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.timers.pendingTimeouts(), 0, 'alert cancelled the pending debounce');
  assert.equal(h.states().length, 2, 'exactly one immediate snapshot for the alert');
  const alertToken = h.states()[1].body.attributes.alert_token;
  assert.notEqual(alertToken, '', 'alert token non-empty');
  assert.equal(h.states()[1].body.attributes.sessions.find((s) => s.id === 'a').state, 'completed');
  assert.equal(h.events().length, 0, 'no transition event');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[2].body.attributes.alert_token, alertToken, 'heartbeat re-sends the confirmed token');
  h.upsert(running('c'));
  h.timers.flushTimeouts();
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.attributes.alert_token, alertToken, 'normal change keeps the confirmed token');
  h.reporter.stop();
});

test('alert into waiting posts a single snapshot with non-empty alert_token and no event', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(waiting('a'));
  await tick();
  assert.equal(h.states().length, 2);
  assert.notEqual(h.states()[1].body.attributes.alert_token, '');
  assert.equal(h.states()[1].body.attributes.sessions[0].state, 'waiting');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

test('alert transition cancels the pending debounce and posts a single snapshot carrying alert_token', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'normal change debounced');
  assert.equal(h.calls.length, 0);
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.timers.pendingTimeouts(), 0, 'pending debounce cancelled by the alert flush');
  assert.equal(h.states().length, 1, 'one immediate snapshot');
  assert.notEqual(h.states()[0].body.attributes.alert_token, '');
  assert.equal(h.events().length, 0, 'no separate transition event');
  h.reporter.stop();
});

test('non-alert changes (running add/remove and completed->idle read) keep the 400ms debounce and the confirmed token', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1);
  h.upsert(running('b'));
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS]);
  assert.equal(h.states().length, 1);
  h.remove('b');
  assert.equal(h.timers.pendingTimeouts(), 1);
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 2);
  assert.equal(h.states()[1].body.state, '1');
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.states().length, 3, 'alert flushes immediately');
  const alertToken = h.states()[2].body.attributes.alert_token;
  assert.notEqual(alertToken, '');
  h.upsert(read('a'));
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'completed->idle read debounces, no alert');
  assert.equal(h.states().length, 3);
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 4);
  assert.equal(h.states()[3].body.state, '0', 'read session leaves the snapshot');
  assert.equal(h.states()[3].body.attributes.alert_token, alertToken, 'read keeps the confirmed token (dedup-safe)');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

// --- Scenario 3: failed alert snapshot backs off keeping the same token, confirms on success ---

test('failed alert snapshot backs off 3s/8s/15s keeping the same alert_token while the session stays, confirms on success', async () => {
  let mode = 'ok';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'boot snapshot ok');
  mode = 'fail';
  h.upsert(completed('a'));
  await tick();
  const alertToken = h.states()[1].body.attributes.alert_token;
  assert.notEqual(alertToken, '');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'alert failure schedules 3s retry');
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[0]);
  await tick();
  assert.equal(h.states()[2].body.attributes.alert_token, alertToken, '3s retry keeps the same token');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[1]], 'still failing -> 8s');
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[1]);
  await tick();
  assert.equal(h.states()[3].body.attributes.alert_token, alertToken, '8s retry keeps the same token');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[2]], '-> 15s');
  mode = 'ok';
  h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[2]);
  await tick();
  assert.equal(h.states()[4].body.attributes.alert_token, alertToken, '15s retry keeps the same token and succeeds');
  assert.deepEqual(h.timers.pendingDelays(), [], 'no retry after success');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[5].body.attributes.alert_token, alertToken, 'confirmed token retained on heartbeat');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

// --- Scenario 4: recovery/read during backoff rolls the token back to the confirmed one --------

test('failed alert then session viewed during backoff rolls alert_token back to the confirmed empty token (no late vibration)', async () => {
  let mode = 'ok';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  mode = 'fail';
  h.upsert(completed('a'));
  await tick();
  assert.notEqual(h.states()[1].body.attributes.alert_token, '');
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);
  h.upsert(read('a'));
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'retry cancelled, normal debounce scheduled');
  mode = 'ok';
  h.timers.flushTimeouts();
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.attributes.alert_token, '', 'token rolled back to confirmed empty string');
  assert.equal(last.body.state, '0', 'read session left the snapshot');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

test('failed alert then recovery to running during backoff rolls alert_token back to the confirmed empty token', async () => {
  let mode = 'ok';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  mode = 'fail';
  h.upsert(completed('a'));
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);
  h.upsert(running('a'));
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'recovery cancels the alert retry');
  mode = 'ok';
  h.timers.flushTimeouts();
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.attributes.alert_token, '', 'recovered session never gets a late unconfirmed token');
  assert.equal(last.body.attributes.sessions[0].state, 'running');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

test('failed alert after a prior confirmed alert rolls back to that prior confirmed token on read', async () => {
  let mode = 'ok';
  const h = harness([running('a')], { fetchImpl: async () => (mode === 'fail' ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  const t1 = h.states()[1].body.attributes.alert_token;
  assert.notEqual(t1, '');
  h.upsert(running('a'));
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states()[2].body.attributes.alert_token, t1, 'normal change keeps the confirmed token');
  mode = 'fail';
  h.upsert(completed('a'));
  await tick();
  const t2 = h.states()[3].body.attributes.alert_token;
  assert.notEqual(t2, '');
  assert.notEqual(t2, t1);
  assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);
  h.upsert(read('a'));
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS]);
  mode = 'ok';
  h.timers.flushTimeouts();
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.attributes.alert_token, t1, 'rolled back to the prior confirmed token, not the unconfirmed new one');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

// --- Scenario 5: single-flight ordering -------------------------------------------------------

test('single-flight: a new alert during an in-flight POST does not issue a concurrent POST and is re-sent after it settles, preserving the new unconfirmed token', async () => {
  let resolveFirst;
  const firstGate = new Promise((r) => { resolveFirst = r; });
  let statePosts = 0;
  const h = harness([running('a')], {
    fetchImpl: async (url) => {
      if (url.includes('/api/states/')) { statePosts += 1; if (statePosts === 1) await firstGate; }
      return { ok: true, status: 200 };
    },
  });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'POST#1 in flight');
  assert.equal(h.states()[0].body.attributes.alert_token, '', 'boot snapshot token empty');
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.states().length, 1, 'no concurrent second POST while first in flight');
  assert.equal(h.timers.pendingTimeouts(), 0, 'alert cancelled debounce; single-flight holds the re-send');
  resolveFirst();
  await tick();
  await tick();
  assert.equal(h.states().length, 2, 'dirty re-send issued immediately after the first POST settled');
  const secondToken = h.states()[1].body.attributes.alert_token;
  assert.notEqual(secondToken, '', 'new alert token preserved (not wiped by the older success)');
  assert.equal(h.states()[1].body.attributes.sessions[0].state, 'completed');
  assert.equal(h.events().length, 0, 'zero event requests');
  h.reporter.stop();
});

test('single-flight: a normal change during an in-flight POST does not issue a concurrent POST', async () => {
  let resolveFirst;
  const gate = new Promise((r) => { resolveFirst = r; });
  let statePosts = 0;
  const h = harness([running('a')], {
    fetchImpl: async (url) => {
      if (url.includes('/api/states/')) { statePosts += 1; if (statePosts === 1) await gate; }
      return { ok: true, status: 200 };
    },
  });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'POST#1 in flight');
  h.upsert(running('b'));
  await tick();
  assert.equal(h.states().length, 1, 'no concurrent POST during flight');
  resolveFirst();
  await tick();
  await tick();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 2);
  assert.equal(h.states()[1].body.state, '2', 'latest state re-sent after the first POST settled');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

// --- Scenario 6: startup connect bounded backoff reconnect ------------------------------------

test('startup connect failure backs off 2s/5s/10s then reconnects, completes fullList and starts heartbeat', async () => {
  const h = harness([running('a')], { connectFails: 3 });
  await h.reporter.start();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[0]], 'first failure schedules a 2s connect retry');
  assert.equal(h.states().length, 0, 'nothing posted while disconnected');
  assert.equal(h.timers.pendingIntervals().length, 0, 'no heartbeat while disconnected');
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[0]);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[1]], 'second failure -> 5s');
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[1]);
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[2]], 'third failure -> 10s');
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[2]);
  await tick();
  assert.equal(h.connectCalls(), 4, 'fourth connect succeeds');
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'fullList change debounced after reconnect');
  assert.ok(h.timers.pendingIntervals().includes(HEARTBEAT_MS), 'heartbeat started after reconnect');
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'snapshot posted after reconnect');
  assert.equal(h.states()[0].body.attributes.alert_token, '', 'first snapshot after boot carries empty token');
  const before = h.states().length;
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, before + 1, 'heartbeat runs after successful reconnect');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

test('startup connect keeps retrying at the 30s cap and stop clears the pending connect retry', async () => {
  const h = harness([running('a')], { connectFails: 99 });
  await h.reporter.start();
  assert.deepEqual(h.timers.pendingDelays(), [2000]);
  h.timers.fireTimeout(2000); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [5000]);
  h.timers.fireTimeout(5000); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [10000]);
  h.timers.fireTimeout(10000); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [30000]);
  h.timers.fireTimeout(30000); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [30000], 'capped at 30s');
  h.timers.fireTimeout(30000); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [30000], 'still capped at 30s');
  h.reporter.stop();
  assert.equal(h.timers.pendingTimeouts(), 0, 'stop clears the pending connect retry');
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.connectCalls(), 6, 'no further connect attempt after stop');
  assert.equal(h.states().length, 0);
});

// --- Scenario 7: fullList RPC error is caught; G1-10 gates false-0 POSTs until first list success --

test('fullList RPC error is caught, logged, and never posts a false 0 before the first list succeeds', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const h = harness([running('a')], { listFailTimes: 1 });
    await h.reporter.start();
    await tick();
    assert.ok(h.logs.some((m) => m.includes('Full list failed')), 'failure logged without sensitive detail');
    assert.ok(h.timers.pendingIntervals().includes(HEARTBEAT_MS), 'heartbeat still established');
    h.timers.fireInterval(HEARTBEAT_MS);
    await tick();
    // G1-10 (dispatch 100-B): startup fullList failure leaves NO known session count; the heartbeat
    // timer stays armed but must not POST a false 0 (HA keeps the previous run's value instead).
    assert.equal(h.states().length, 0, 'heartbeat must not post a false 0 while no list has succeeded');
    h.snapshot();
    await tick();
    h.timers.flushTimeouts();
    await tick();
    const last = h.states()[h.states().length - 1];
    assert.equal(last.body.state, '1', 'subscription snapshot rebuilt sessions after the transient failure');
    assert.equal(h.events().length, 0);
    h.reporter.stop();
    await tick();
    assert.equal(unhandled.length, 0, 'no uncaught rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// --- G1-10 (dispatch 100-B): startup first-list gate ---------------------------------------------

test('G1-10: startup fullList failure gates heartbeat AND settings-callback snapshots; recovery reports normally', async () => {
  const h = harness([running('a')], { listFailTimes: 1 });
  await h.reporter.start();
  await tick();
  assert.equal(h.states().length, 0, 'no POST before the first successful list');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 0, 'heartbeat gated while no list has succeeded');
  // A settings save during the blind window must not emit a false 0 either.
  h.settings.set({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' });
  await tick();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 0, 'settings callback must not emit a false 0 snapshot');
  // Recovery: the subscription snapshot triggers a successful fullList.
  h.snapshot();
  await tick();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'recovery posts the real snapshot');
  assert.equal(h.states()[0].body.state, '1');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 2, 'heartbeat resumes after the first successful list');
  h.reporter.stop();
});

test('G1-10: a successful first list with zero sessions still heartbeats a true 0 (no over-gating)', async () => {
  const h = harness([]);
  await h.reporter.start();
  await tick();
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 1, 'known-empty is a real 0, not a false 0');
  assert.equal(h.states()[0].body.state, '0');
  h.reporter.stop();
});

test('G1-RPT-01: startup fullList fails -> snapshot arrives -> second fullList fails -> heartbeat and settings callback emit 0 POST', async () => {
  const h = harness([running('a')], { listFailTimes: 2 });
  await h.reporter.start();
  await tick();
  // Directory snapshot arrives while NO fullList has ever populated agents.
  h.snapshot();
  await tick();
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 0, 'heartbeat must not emit a false 0 after snapshot when second fullList failed');
  h.settings.set({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' });
  await tick();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 0, 'settings callback must not emit a false 0 after snapshot when second fullList failed');
  h.reporter.stop();
});

test('G1-RPT-01: startup fullList fails -> snapshot arrives -> second fullList pending -> heartbeat/settings emit 0 POST until fullList settles', async () => {
  let resolveSecondList;
  const secondListGate = new Promise((resolve) => { resolveSecondList = resolve; });
  const h = harness([running('a')], {
    listFailTimes: 1,
    onListCall(callNo) {
      if (callNo === 1) return secondListGate;
      return { entries: [{ agent: running('a'), project: null }], pageInfo: { hasMore: false, nextCursor: null } };
    },
  });
  await h.reporter.start();
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list failed (x1)')), '首次同步失败进入盲窗');
  // 订阅再次投递完整首快照（含下一页游标），后续页请求挂起：第二轮全量同步仍在途。
  h.snapshotWith({
    entries: [{ agent: running('a'), project: null }],
    pageInfo: { hasMore: true, nextCursor: 'pending-page-2', prevCursor: null },
  });
  await tick();
  // Second full sync is still pending: heartbeat and settings callback MUST emit 0 POSTs.
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  h.settings.set({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' });
  await tick();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 0, 'no false 0 while second fullList is still in flight');
  // Once the real fullList resolves, reporting resumes normally with state 1.
  resolveSecondList({ entries: [{ agent: running('a'), project: null }], pageInfo: { hasMore: false, nextCursor: null } });
  await tick();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1);
  assert.equal(h.states()[0].body.state, '1');
  h.reporter.stop();
});

// --- G1-09 (dispatch 100-B): projectless coverage via the opted-in lean connection ---------------
// Host contract (audit 117-G1, pinned 0.22.2 SDK): with projectless_workspaces opted in, the
// host sends projectless agents as full list entries / upserts; without the opt-in it filters them
// (upsert downgraded to remove). The opt-in itself is proven by the REAL hello capture in
// tests/g1-09-projectless.test.mjs; these regressions prove counting/alerting handles projectless
// sessions faithfully (main counted + alerts, sub-session still excluded).

test('G1-09: projectless main session is counted and alerts normally', async () => {
  const h = harness([running('pl-main')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states()[0].body.state, '1', 'projectless main session counted');
  h.upsert(completed('pl-main'));
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.state, '1');
  assert.ok(last.body.attributes.alert_token, 'completion alert rides the snapshot atomically');
  assert.equal(last.body.attributes.sessions[0].id, 'pl-main');
  h.reporter.stop();
});

test('G1-09: projectless sub-session (parent label) is still excluded from counting', async () => {
  const h = harness([running('pl-main')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert({ id: 'pl-child', title: 'pl-child', status: 'running', labels: { 'paseo.parent-agent-id': 'pl-main' } });
  await tick();
  h.timers.flushTimeouts();
  await tick();
  const last = h.states()[h.states().length - 1];
  assert.equal(last.body.state, '1', 'projectless child never counted');
  assert.ok(!JSON.stringify(last.body.attributes).includes('pl-child'), 'child absent from snapshot attributes');
  h.reporter.stop();
});

// --- stop hygiene -----------------------------------------------------------------------------

test('stop clears pending snapshot retry and issues no POST afterwards', async () => {
  const h = harness([running('a')], { fetchImpl: async () => ({ ok: false, status: 500 }) });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.upsert(completed('a'));
  await tick();
  assert.ok(h.timers.pendingTimeouts() > 0, 'snapshot retry pending before stop');
  const before = h.calls.length;
  h.reporter.stop();
  assert.equal(h.timers.pendingTimeouts(), 0, 'no pending timers after stop');
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.calls.length, before, 'no POST after stop');
});

// --- Whole-lifecycle zero-event guarantee -----------------------------------------------------

test('full lifecycle never issues any /api/events/ request', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts(); await tick();
  h.upsert(completed('a')); await tick();
  h.timers.fireInterval(HEARTBEAT_MS); await tick();
  h.upsert(running('a')); h.timers.flushTimeouts(); await tick();
  h.upsert(waiting('a')); await tick();
  h.upsert({ id: 'a', title: 'a', status: 'error', labels: {} }); await tick();
  h.remove('a'); h.timers.flushTimeouts(); await tick();
  assert.equal(h.events().length, 0, 'zero event requests across the whole lifecycle');
  assert.ok(h.states().length > 0);
  h.reporter.stop();
});

// --- Dispatch 31: relay identity / writer attribute / disconnect semantics ---------------------

test('relay instance uses target serverId slug and configured hostLabel; reporter attribute is the writer', async () => {
  const h = harness([running('a')], {
    readServerId: async () => 'srv_q6h9fRcT5zn1',
    reporterServerId: 'srv_nrFyUful_SWy',
    hostLabel: 'cage',
  });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  const snap = h.calls.find((c) => c.url.includes('/api/states/sensor.paseo_island_srv_q6h9frct5zn1'));
  assert.ok(snap, 'snapshot posted to the TARGET host slug');
  assert.equal(snap.body.state, '1');
  assert.equal(snap.body.attributes.server_id, 'srv_q6h9fRcT5zn1', 'subject is the relayed host');
  assert.equal(snap.body.attributes.host_label, 'cage', 'configured display name');
  assert.equal(snap.body.attributes.reporter, 'srv_nrFyUful_SWy', 'writer is the local plugin host');
  assert.ok(h.logs.some((m) => m.includes('server=srv_q6h9fRcT5zn1') && m.includes('slug=srv_q6h9frct5zn1')), 'startup log carries target serverId and slug');
  h.reporter.stop();
});

test('local instance reporter attribute defaults to its own serverId', async () => {
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states()[0].body.attributes.reporter, 'srv_ABC');
  h.reporter.stop();
});

test('route acquisition failure (target offline) backs off 2s/5s/10s/30s and never posts meanwhile', async () => {
  const h = harness([running('a')], {
    connectFails: 4,
    readServerId: async () => 'srv_TARGET',
    reporterServerId: 'srv_WRITER',
    hostLabel: 'cage',
  });
  await h.reporter.start();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[0]]);
  assert.equal(h.calls.length, 0, 'no HA write while the route cannot be acquired');
  assert.equal(h.timers.pendingIntervals().length, 0, 'no heartbeat while disconnected');
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[0]); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[1]]);
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[1]); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[2]]);
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[2]); await tick();
  assert.deepEqual(h.timers.pendingDelays(), [CONNECT_RETRY_DELAYS_MS[3]], 'capped at 30s');
  assert.equal(h.calls.length, 0, 'still no HA write');
  h.timers.fireTimeout(CONNECT_RETRY_DELAYS_MS[3]); await tick();
  assert.equal(h.connectCalls(), 5, 'fifth attempt acquires the route');
  h.timers.flushTimeouts(); await tick();
  const snap = h.calls.find((c) => c.url.includes('/api/states/sensor.paseo_island_srv_target'));
  assert.ok(snap, 'snapshot posted after the route is acquired');
  assert.equal(snap.body.state, '1');
  assert.equal(snap.body.attributes.reporter, 'srv_WRITER');
  h.reporter.stop();
});

test('mid-run route loss keeps the last known session count (never a false 0) until recovery', async () => {
  // 首次订阅首快照成功（sessions known）；此后普通回退全量 RPC 全部失败，模拟目标主机路由丢失。
  const h = harness([running('a')], { listFailAfter: 0 });
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states()[0].body.state, '1');
  h.error(); // subscription error path — same path a routed transport close triggers
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Directory subscription failed')), 'subscription loss logged');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  const snaps = h.states();
  assert.equal(snaps[snaps.length - 1].body.state, '1', 'heartbeat re-posts the last known count, not 0');
  assert.ok(snaps.every((s) => s.body.state !== '0'), 'no false zero during the outage');
  // Fallback tick keeps reconciling: fullList fails (logged), sessions retained.
  h.timers.fireInterval(45_000);
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list failed')), 'RPC failure logged without sensitive detail');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[h.states().length - 1].body.state, '1', 'still the last known count');
  h.reporter.stop();
});

test('relay instance with enabled=false issues no POST (does not overwrite the sensor)', async () => {
  const h = harness([running('a')], {
    readServerId: async () => 'srv_TARGET',
    reporterServerId: 'srv_WRITER',
    hostLabel: 'cage',
  });
  await h.reporter.start();
  h.settings.set({ enabled: false, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'cage', relayHosts: 'srv_TARGET=cage' });
  await tick();
  h.timers.flushTimeouts();
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.calls.length, 0, 'disabled relay never writes HA');
  h.reporter.stop();
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.calls.length, 0, 'stop after disable still writes nothing');
});

// Dispatch 44-Y / B1-4: establishment failures of the directory subscription must leave a
// throttled, redacted log (first failure, then every 10th); a successful establishment resets
// the streak. The fallback tick / resubscribe behavior itself is unchanged.
test('subscription establishment failure logs once, throttles by failure count, resets on recovery', async () => {
  const base = Date.parse('2026-12-18T10:00:00Z');
  const h = harness([], { subscribeFailTimes: 1000 });
  await h.reporter.start();
  const establishLogs = () => h.logs.filter((m) => m.includes('establish failed'));
  assert.equal(establishLogs().length, 1, 'first establishment failure logs exactly one line');
  assert.ok(establishLogs()[0].includes('subscribe boom'), 'error message included');
  assert.ok(establishLogs()[0].length <= 300, 'message length-capped');

  // Failures #2..#9 stay silent; #10 logs again.
  for (let i = 1; i <= 9; i += 1) {
    h.setNow(base + i * 60_000);
    h.timers.fireInterval(FALLBACK_TICK_MS);
    await tick();
    await tick();
  }
  assert.equal(establishLogs().length, 2, 'only failure #10 adds a second line');
  assert.ok(establishLogs()[1].includes('10'), 'throttled line carries the failure count');

  // Recovery: establishment succeeds, streak resets.
  h.setSubscribeFailTimes(0);
  h.setNow(base + 10 * 60_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  assert.equal(h.subscribeCalls(), 11);

  // A later runtime loss + new establishment failure logs again as a first failure.
  h.setSubscribeFailTimes(1000);
  h.error();
  await tick();
  h.setNow(base + 11 * 60_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  assert.equal(establishLogs().length, 3, 'failure after recovery logs again as first');
  h.reporter.stop();
});

// --- Dispatch 134-A / G2-RPT-01: runtime subscription error log throttle ------------------------
// The runtime error callback used to log unconditionally on every loss (audit-133-g2 §5: ~80
// homogeneous lines/hour under sustained flapping evict the daemon's 500-line diagnostic buffer).
// Contract mirrors subEstablishFailures: first + every 10th. Precise rework (134-A): the streak
// resets ONLY when the subscription actually receives healthy directory data (a snapshot or a
// valid upsert/remove update) — NOT on mere (re)establishment. Under real flapping
// (error -> rebuild -> error before any data) resetting on establishment would emit a false
// "recovered" line every cycle and DOUBLE the log volume. ONE recovery log is emitted when healthy
// data ends a consecutive-error streak.

// S3 (dispatch 137-D, audit-136-z1 §S3) faithful-labelling correction: the cycles below are a
// SYNTHETIC worst case, NOT a reproduction of normal host behaviour. The real SDK
// (@getpaseo/client/dist/connection/owned.js:159-181) replays the buffered snapshot synchronously
// inside subscribe() on the normal path (`deliver(observer)`, then the buffered updates), and
// `ready` only resolves after accept stored a snapshot — so a successful (re)establishment normally
// DOES carry data and "rebuilt but no data" is unreachable on that path. The genuine boundary is the
// overflow branch (owned.js:163-172): it does NOT replay synchronously, it releases the subscription
// and restarts the registration, so a rebuild without data IS possible there. This harness's
// subscription double (`subscribe(o)` above) only records the observer and never replays a snapshot,
// which is exactly what constructs the synthetic timing exercised here.
// Causal attribution: what actually stops the log flood is the FAILURE THROTTLE (first + every 10th)
// plus the data-gated reset acting as jitter protection. The 134-A reset rework is safe and
// behaviour-neutral on the real host's normal path; it is not the root cure for the flooding.

test('G2-RPT-01: 25 synthetic worst-case flapping cycles (error -> rebuild without data) log only #1/#10/#20 with zero false recovery; healthy snapshot then logs one recovery', async () => {
  const base = Date.parse('2026-12-18T10:00:00Z');
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.setSubscribeFailTimes(1000); // 合成最坏情况：每次重建都失败/无健康数据到达
  const errorLogs = () => h.logs.filter((m) => m.includes('Directory subscription failed'));
  const recoveryLogs = () => h.logs.filter((m) => m.includes('Directory subscription recovered'));
  // Worst-case SYNTHETIC flapping: each runtime error is followed by a due rebuild attempt that
  // yields NO healthy snapshot/update (establishment fails); mere attempts must not claim recovery.
  for (let i = 1; i <= 25; i += 1) {
    h.error();
    await tick();
    h.setNow(base + i * 60_000);
    h.timers.fireInterval(FALLBACK_TICK_MS);
    await tick();
    await tick();
  }
  assert.equal(errorLogs().length, 3, 'only errors #1/#10/#20 log across 25 synthetic worst-case cycles');
  assert.ok(errorLogs()[0].includes('x1'), 'first line carries count 1');
  assert.ok(errorLogs()[1].includes('x10'), 'tenth line carries count 10');
  assert.ok(errorLogs()[2].includes('x20'), 'twentieth line carries count 20');
  assert.equal(recoveryLogs().length, 0, 're-establishment without healthy data must not emit a false recovery line');
  // 重建最终成功：真实 SDK 同步回放完整首快照（健康数据），恰好一条带完整 25 连败计数的恢复日志。
  h.setSubscribeFailTimes(0);
  h.setNow(base + 26 * 60_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  assert.equal(recoveryLogs().length, 1, 'healthy snapshot logs exactly one recovery line');
  assert.ok(recoveryLogs()[0].includes('25'), 'recovery line carries the full 25-error streak');
  assert.equal(errorLogs().length, 3, 'recovery adds no error line');
  // Only now does the next failure restart at x1.
  h.error();
  await tick();
  assert.equal(errorLogs().length, 4, 'failure after real recovery logs again');
  assert.ok(errorLogs()[3].includes('x1'), 'streak restarted at 1');
  h.reporter.stop();
});

test('G2-RPT-01: snapshot success resets the runtime error streak with one recovery log', async () => {
  const base = Date.parse('2026-12-18T10:00:00Z');
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.setSubscribeFailTimes(1000); // 退避到点的重建不含健康数据（建立失败），不得重置连败计数
  const errorLogs = () => h.logs.filter((m) => m.includes('Directory subscription failed'));
  const recoveryLogs = () => h.logs.filter((m) => m.includes('Directory subscription recovered'));
  h.error(); h.error(); h.error();
  await tick();
  assert.equal(errorLogs().length, 1, 'three consecutive errors log only the first');
  // Re-establish without data: must NOT reset or claim recovery.
  h.setNow(base + 60_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  assert.equal(recoveryLogs().length, 0, 're-establishment alone is not recovery');
  // 重建最终成功：真实 SDK 同步回放完整健康首快照，重置连败并记录恰好一条恢复日志。
  h.setSubscribeFailTimes(0);
  h.setNow(base + 120_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  await tick();
  assert.equal(recoveryLogs().length, 1, 'snapshot success logs one recovery line');
  assert.ok(recoveryLogs()[0].includes('3'), 'recovery carries the 3-error streak');
  h.error();
  await tick();
  assert.equal(errorLogs().length, 2, 'next error logs as first again');
  assert.ok(errorLogs()[1].includes('x1'), 'streak restarted at 1');
  h.reporter.stop();
});

test('G2-RPT-01: valid upsert/remove update events reset the error streak with one recovery log', async () => {
  const base = Date.parse('2026-12-18T10:00:00Z');
  const h = harness([running('a')]);
  await h.reporter.start();
  h.timers.flushTimeouts();
  await tick();
  h.setSubscribeFailTimes(1000); // 重建不含健康数据；改由订阅上有效的 upsert/remove 证明恢复
  const errorLogs = () => h.logs.filter((m) => m.includes('Directory subscription failed'));
  const recoveryLogs = () => h.logs.filter((m) => m.includes('Directory subscription recovered'));
  h.error(); h.error(); h.error();
  await tick();
  assert.equal(errorLogs().length, 1, 'three consecutive errors log only the first');
  // Re-establish without data: no reset, no recovery line.
  h.setNow(base + 60_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  assert.equal(recoveryLogs().length, 0, 're-establishment alone is not recovery');
  // A valid upsert is healthy directory data: resets the streak with one recovery line.
  h.upsert(running('b'));
  await tick();
  assert.equal(recoveryLogs().length, 1, 'valid upsert logs one recovery line');
  assert.ok(recoveryLogs()[0].includes('3'), 'recovery carries the 3-error streak');
  h.error();
  await tick();
  assert.equal(errorLogs().length, 2, 'next error logs as first again');
  assert.ok(errorLogs()[1].includes('x1'), 'streak restarted at 1');
  h.error();
  await tick();
  assert.equal(errorLogs().length, 2, 'second error stays silent');
  // Re-establish again (still no reset), then a valid remove arrives as healthy data.
  h.setNow(base + 120_000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick();
  await tick();
  assert.equal(recoveryLogs().length, 1, 're-establishment still not recovery');
  h.remove('b');
  await tick();
  assert.equal(recoveryLogs().length, 2, 'valid remove logs one recovery line');
  assert.ok(recoveryLogs()[1].includes('2'), 'recovery carries the 2-error streak');
  h.reporter.stop();
});

// --- Dispatch 134-A / G2-RPT-02: fullList pagination must not overwrite in-window updates --------

test('G2-RPT-02: fullList pagination cannot overwrite updates arriving in its await window (worst-case timing)', async () => {
  // R107-r2：订阅回放的完整首快照带下一页游标，后续游标页请求被挂起；等待期间实时更新到达
  // （a 完成、c 新建、b 删除），随后较旧后续页落地，窗口增量回放不得被旧页覆盖。
  let releasePage = null;
  const staleFirst = {
    entries: [{ agent: running('a'), project: null }, { agent: running('b'), project: null }],
    pageInfo: { hasMore: true, nextCursor: 'stale-page-2', prevCursor: null },
  };
  const staleSecond = {
    entries: [{ agent: running('a'), project: null }, { agent: running('b'), project: null }],
    pageInfo: { hasMore: false, nextCursor: null },
  };
  const h = harness([running('a'), running('b')], {
    onListCall: (n) => {
      if (n === 1) return new Promise((resolve) => { releasePage = () => resolve(staleSecond); });
      throw new Error(`unexpected extra list call ${n}`);
    },
  });
  await h.reporter.start(); // 订阅首快照完整落库（a,b running），无额外非订阅请求
  h.timers.flushTimeouts();
  await tick();
  h.snapshotWith(staleFirst); // 同步回放较旧首页并续翻下一页；后续页请求在窗口内挂起
  await tick();
  assert.ok(releasePage, '后续游标页请求在途');
  // Real updates arrive while the page is suspended.
  h.upsert(completed('a')); // status update: a finished
  h.upsert(running('c')); // creation: c appears
  h.remove('b'); // removal: b disappears
  await tick();
  releasePage(); // 较旧后续页（a,b running；无 c）迟到落地
  await tick();
  await tick();
  h.timers.fireInterval(HEARTBEAT_MS); // force a snapshot of the reconciled state
  await tick();
  const last = h.states()[h.states().length - 1];
  const byId = Object.fromEntries(last.body.attributes.sessions.map((s) => [s.id, s.state]));
  assert.equal(byId.a, 'completed', 'the in-window completion is not reverted to running by the old page');
  assert.equal(byId.c, 'running', 'the in-window creation survives the old page refill');
  assert.equal(byId.b, undefined, 'the in-window removal is not resurrected by the old page');
  assert.equal(last.body.state, '2', 'count reflects a + c, not the stale page');
  h.reporter.stop();
});

// --- Dispatch 134-A / G2-RPT-03: stop() aborts an in-flight snapshot POST ------------------------

test('G2-RPT-03: stop() aborts an in-flight snapshot POST immediately — zero late writes, zero error logs, zero retries', async () => {
  let capturedSignal = null;
  const h = harness([running('a')], {
    // Faithful fetch stand-in: suspends until settled and rejects with AbortError when the
    // request signal aborts (exactly what real fetch does).
    fetchImpl: (url, init) => {
      capturedSignal = init.signal;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })));
      });
    },
  });
  await h.reporter.start();
  h.timers.flushTimeouts(); // debounce fires -> snapshot POST in flight (suspended)
  await tick();
  assert.ok(capturedSignal, 'snapshot POST is in flight');
  assert.equal(capturedSignal.aborted, false, 'not aborted while running');
  const callsBefore = h.calls.length;
  const logsBefore = h.logs.length;
  h.reporter.stop();
  assert.equal(capturedSignal.aborted, true, 'stop() aborts the in-flight POST signal immediately');
  await tick();
  await tick(); // let the abort rejection settle
  assert.equal(h.calls.length, callsBefore, 'no late write after stop');
  assert.equal(h.logs.length, logsBefore, 'no failure log for the stop-aborted POST');
  assert.equal(h.timers.pendingTimeouts(), 0, 'no retry queued after stop');
  assert.deepEqual(h.timers.pendingIntervals(), [], 'heartbeat/tick cleared');
});
