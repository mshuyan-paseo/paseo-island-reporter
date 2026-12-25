// Dispatch 140-B (audit-138-z1 RPT-R1 / RPT-R2) — red/green regressions.
//
// RPT-R1: alert transitions consumed during the startup first-list blind window (first fullList
// failed, subscription updates already reconcile-consumed) set an unconfirmed alert token whose
// flushImmediately() is silently gated by postSnapshot's `!firstListSucceeded` early return. When
// the first fullList finally succeeds, recompute() sees NO new transition, so the token waited for
// the 60s heartbeat. Fix: after a successful fullList, an unconfirmed token flushes immediately
// (single-flight guarded). These tests prove: immediate delivery, no double vibration, no back-send
// for viewed/recovered alerts, no loss/duplication of an in-flight snapshot, and the
// "reporting still disabled at first-list success" combination.
//
// RPT-R2: relay-manager logged "Relay reconcile skipped: settings not ready" on EVERY reconcile;
// with the O1 45s tick armed (local server-id absent) plus persistently invalid settings that is
// ~80 homogeneous lines/hour. Fix: once per failure episode, reset on recovery. The "Relay skip:
// ... is the local host" notice repeats on every reconcile while the config keeps the local entry;
// it is now once per skip episode (re-adding the entry after removal logs again).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, HEARTBEAT_MS, FALLBACK_TICK_MS } from '../server/reporter.ts';
import { createRelayManager } from '../server/relay-manager.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 8) => { for (let i = 0; i < n; i += 1) await tick(); };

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
    setRaw(state) { current = state; [...listeners].forEach((fn) => fn(current)); },
  };
}

// Same faithful shape as tests/reporter.test.mjs: the subscription double records the observer and
// never replays a snapshot on its own; fullList pages are served from the mutable `agents` list.
function harness(initialAgents, options = {}) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const logs = [];
  const timers = fakeTimers();
  let nowMs = Date.parse('2026-12-22T10:00:00Z');
  const fetchImpl = options.fetchImpl ?? (async () => ({ ok: true, status: 200 }));
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' });
  let listCalls = 0;
  let initialReplayFailures = options.listFailTimes ?? 0;
  const fullEntries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            const entries = fullEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            const subscriptionId = 'sub_fix140b';
            return {
              entries, pageInfo, subscriptionId,
              subscription: {
                subscriptionId,
                subscribe(o) {
                  observer = o;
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
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
    timers,
    now: () => nowMs,
    readServerId: async () => 'srv_ABC',
  });
  return {
    reporter, settings, timers, calls, logs,
    setAgents(a) { agents = a; },
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    snapshot() {
      if (initialReplayFailures > 0) {
        initialReplayFailures -= 1;
        observer.snapshot({ entries: null, pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });
      } else {
        observer.snapshot({ entries: fullEntries(), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });
      }
    },
    states() { return calls.filter((c) => c.url.includes('/api/states/')); },
    events() { return calls.filter((c) => c.url.includes('/api/events/')); },
  };
}

const running = (id) => withFullSnapshot({ id, title: id, status: 'running', labels: {}, pendingPermissions: [] });
const completed = (id) => withFullSnapshot({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, pendingPermissions: [] });
const read = (id) => withFullSnapshot({ id, title: id, status: 'idle', labels: {}, pendingPermissions: [] });

// --- RPT-R1: blind-window alert token must flush right after the first successful fullList ------

test('RPT-R1: alert consumed during the first-list blind window is delivered immediately after the first successful fullList (no 60s wait)', async () => {
  const h = harness([running('a')], { listFailTimes: 1 });
  await h.reporter.start();
  await tick();
  assert.equal(h.states().length, 0, 'startup fullList failed: nothing posted yet');
  // Blind window: the subscription update is reconcile-consumed (transition -> token) but the
  // immediate flush is gated by firstListSucceeded=false.
  h.upsert(running('a')); // boot reconcile establishes the running baseline (boot emits no transition)
  await tick();
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.states().length, 0, 'blind-window flush stays gated (no false snapshot)');
  // The first successful fullList lands (subscription snapshot triggers the resync).
  h.setAgents([completed('a')]);
  h.snapshot();
  await tick();
  await tick();
  // No debounce flush and no heartbeat fired: the unconfirmed token must already be delivered.
  assert.equal(h.states().length, 1, 'unconfirmed blind-window token flushes immediately after first list success');
  const snap = h.states()[0];
  assert.notEqual(snap.body.attributes.alert_token, '', 'the delivered snapshot carries the alert token');
  assert.equal(snap.body.state, '1');
  assert.equal(snap.body.attributes.sessions[0].state, 'completed');
  assert.equal(h.events().length, 0, 'still zero separate transition events');
  h.reporter.stop();
});

test('RPT-R1: blind-window delivery posts exactly ONE snapshot; heartbeat re-sends the confirmed token (no double vibration)', async () => {
  const h = harness([running('a')], { listFailTimes: 1 });
  await h.reporter.start();
  await tick();
  h.upsert(running('a'));
  await tick();
  h.upsert(completed('a'));
  await tick();
  h.setAgents([completed('a')]);
  h.snapshot();
  await tick();
  await tick();
  assert.equal(h.states().length, 1, 'exactly one immediate POST (no duplicate flush)');
  const token = h.states()[0].body.attributes.alert_token;
  assert.notEqual(token, '');
  assert.equal(h.timers.pendingTimeouts(), 0, 'no leftover debounce/retry after the immediate flush');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 2, 'heartbeat adds one re-send');
  assert.equal(h.states()[1].body.attributes.alert_token, token, 'heartbeat re-sends the CONFIRMED token (HA dedup-safe, no second vibration)');
  assert.equal(h.states().filter((s) => s.body.attributes.alert_token === token).length, 2, 'token appears exactly on the delivery + heartbeat, never twice before');
  h.reporter.stop();
});

test('RPT-R1: alert viewed during the blind window is never back-sent after the first successful fullList', async () => {
  const h = harness([running('a')], { listFailTimes: 1 });
  await h.reporter.start();
  await tick();
  h.upsert(running('a'));
  await tick();
  h.upsert(completed('a'));
  await tick();
  h.upsert(read('a')); // user viewed the session before the first list succeeded
  await tick();
  h.setAgents([read('a')]);
  h.snapshot();
  await tick();
  await tick();
  assert.equal(h.states().length, 0, 'a viewed alert must not produce an immediate back-send');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 1, 'heartbeat posts the true empty state');
  assert.equal(h.states()[0].body.state, '0');
  assert.ok(h.states().every((s) => s.body.attributes.alert_token === ''), 'no snapshot ever carries the rolled-back token');
  h.reporter.stop();
});

test('RPT-R1: alert recovered to running during the blind window is never back-sent after the first successful fullList', async () => {
  const h = harness([running('a')], { listFailTimes: 1 });
  await h.reporter.start();
  await tick();
  h.upsert(running('a'));
  await tick();
  h.upsert(completed('a'));
  await tick();
  h.upsert(running('a')); // session recovered before the first list succeeded
  await tick();
  h.setAgents([running('a')]);
  h.snapshot();
  await tick();
  await tick();
  assert.equal(h.states().length, 0, 'a recovered alert must not produce an immediate back-send');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 1);
  assert.equal(h.states()[0].body.attributes.sessions[0].state, 'running');
  assert.ok(h.states().every((s) => s.body.attributes.alert_token === ''), 'recovered session never gets a late unconfirmed token');
  h.reporter.stop();
});

test('RPT-R1: fullList success while a snapshot POST is in flight neither loses nor duplicates the unconfirmed token', async () => {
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
  assert.equal(h.states().length, 1, 'boot POST#1 in flight');
  // A new alert lands mid-flight: single-flight marks dirty (no concurrent POST).
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.states().length, 1, 'no concurrent POST while the first is in flight');
  const token = h.states()[0].body.attributes.alert_token;
  assert.equal(token, '', 'boot snapshot token empty');
  // A resync fullList completes while POST#1 is STILL in flight (daemon list already completed).
  h.setAgents([completed('a')]);
  h.snapshot();
  await tick();
  await tick();
  assert.equal(h.states().length, 1, 'fullList success must not start a concurrent POST');
  resolveFirst();
  await tick();
  await tick();
  assert.equal(h.states().length, 2, 'dirty re-send issued exactly once after POST#1 settled');
  const second = h.states()[1];
  assert.notEqual(second.body.attributes.alert_token, '', 'the unconfirmed token survived the in-flight fullList (not lost)');
  assert.equal(second.body.attributes.sessions[0].state, 'completed');
  assert.equal(h.states().filter((s) => s.body.attributes.alert_token === second.body.attributes.alert_token).length, 1, 'the new token is sent exactly once (not duplicated)');
  assert.equal(h.events().length, 0);
  h.reporter.stop();
});

test('RPT-R1: first fullList success while reporting is still disabled posts nothing; enabling later delivers the pending token', async () => {
  const h = harness([running('a')], { listFailTimes: 1 });
  h.settings.set({ enabled: false, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' });
  await h.reporter.start();
  await tick();
  h.upsert(running('a'));
  await tick();
  h.upsert(completed('a'));
  await tick();
  assert.equal(h.calls.length, 0, 'disabled + blind window: zero POST');
  h.setAgents([completed('a')]);
  h.snapshot();
  await tick();
  await tick();
  assert.equal(h.calls.length, 0, 'first list success while disabled must not POST');
  // Reporting is enabled later: the pending unconfirmed token rides the first enabled snapshot.
  h.settings.set({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' });
  await tick();
  assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'settings callback schedules the normal debounce');
  h.timers.flushTimeouts();
  await tick();
  assert.equal(h.states().length, 1, 'exactly one POST after enabling');
  assert.notEqual(h.states()[0].body.attributes.alert_token, '', 'the pending blind-window token is delivered once reporting is enabled');
  assert.equal(h.states()[0].body.attributes.sessions[0].state, 'completed');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states()[1].body.attributes.alert_token, h.states()[0].body.attributes.alert_token, 'heartbeat keeps the confirmed token (no second vibration)');
  h.reporter.stop();
});

// --- RPT-R2: relay-manager periodic-log episode dedup -------------------------------------------

const baseValues = { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' };

function fakeDaemon(agents) {
  return {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            return {
              entries: [], pageInfo: { hasMore: false, nextCursor: null },
              subscription: { subscribe() { return () => {}; }, release: async () => {} },
            };
          }
        return { entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    },
    close: async () => {},
  };
}

function fakeReporterFactory(events) {
  return (deps) => {
    let id = '';
    return {
      start: async () => { id = await deps.readServerId(); events.push(`start:${id}:${deps.reporterServerId}`); },
      stop: () => { events.push(`stop:${id}`); },
    };
  };
}

test('RPT-R2: settings-not-ready logs once per failure episode across 45s ticks; recovery then re-failure logs again', async () => {
  const events = [];
  const logs = [];
  const timers = fakeTimers();
  const settings = fakeSettings({ ...baseValues, relayHosts: 'srv_A=alpha' });
  settings.setRaw({ status: 'invalid', revision: 'r0', error: 'bad' });
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    timers,
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => '', // server-id absent -> O1 tick armed (double fault)
  });
  const notReady = () => logs.filter((m) => m.includes('settings not ready'));
  manager.start();
  await settle();
  assert.equal(notReady().length, 1, 'first invalid-settings reconcile logs exactly one line');
  assert.ok(timers.pendingIntervals().includes(FALLBACK_TICK_MS), 'O1 re-read tick armed while the identity is absent');
  for (let i = 0; i < 5; i += 1) {
    timers.fireInterval(FALLBACK_TICK_MS);
    await settle();
  }
  assert.equal(notReady().length, 1, 'five 45s ticks under sustained invalid settings add ZERO lines (episode dedup)');
  // Recovery: settings become ready (identity still absent -> idle, instances unchanged).
  settings.set({ ...baseValues, relayHosts: 'srv_A=alpha' });
  await settle();
  assert.equal(notReady().length, 1, 'recovery adds no line');
  // A NEW failure episode after recovery may log again — exactly one more line.
  settings.setRaw({ status: 'invalid', revision: 'r3', error: 'bad again' });
  await settle();
  assert.equal(notReady().length, 2, 're-failure after recovery logs one new line');
  timers.fireInterval(FALLBACK_TICK_MS);
  await settle();
  assert.equal(notReady().length, 2, 'the new episode is deduped as well');
  manager.stop();
});

test('RPT-R2: Relay skip local-host notice logs once per episode across repeated reconciles; remove then re-add logs again', async () => {
  const events = [];
  const logs = [];
  const settings = fakeSettings({ ...baseValues, relayHosts: 'srv_LOCAL=me,srv_A=alpha' });
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => 'srv_LOCAL',
  });
  const skipLogs = () => logs.filter((m) => m.includes('Relay skip: srv_LOCAL'));
  manager.start();
  await settle();
  assert.equal(skipLogs().length, 1, 'first reconcile logs the local-host skip once');
  assert.deepEqual(manager.list(), ['srv_A']);
  // Repeated reconciles that KEEP the local entry (label change, unrelated add) must not re-log.
  settings.set({ ...baseValues, relayHosts: 'srv_LOCAL=me,srv_A=alpha2' });
  await settle();
  settings.set({ ...baseValues, relayHosts: 'srv_LOCAL=me,srv_A=alpha2,srv_B=beta' });
  await settle();
  assert.equal(skipLogs().length, 1, 'repeated reconciles with the same local entry stay silent');
  assert.deepEqual(manager.list(), ['srv_A', 'srv_B']);
  // Removing the local entry ends the episode; re-adding it is a NEW episode and logs again.
  settings.set({ ...baseValues, relayHosts: 'srv_A=alpha2,srv_B=beta' });
  await settle();
  assert.equal(skipLogs().length, 1, 'removal adds no line');
  settings.set({ ...baseValues, relayHosts: 'srv_LOCAL=me,srv_A=alpha2,srv_B=beta' });
  await settle();
  assert.equal(skipLogs().length, 2, 're-added local entry logs once as a new episode');
  assert.deepEqual(manager.list(), ['srv_A', 'srv_B'], 'the local host is still never relayed');
  manager.stop();
});
