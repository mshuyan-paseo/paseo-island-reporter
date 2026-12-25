import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRelayHosts } from '../server/relay.ts';
import { createRelayManager } from '../server/relay-manager.ts';
import { createReporter, FALLBACK_TICK_MS, HEARTBEAT_MS } from '../server/reporter.ts';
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
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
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

const baseValues = { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' };

function fakeDaemon(agents) {
  const fullEntries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  return {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            const entries = fullEntries();
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_relay',
              subscription: {
                subscriptionId: 'sub_relay',
                subscribe(o) { o.snapshot({ entries, pageInfo, subscriptionId: 'sub_relay' }); return () => {}; },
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
}

const running = (id) => withFullSnapshot({ id, title: id, status: 'running', labels: {}, pendingPermissions: [] });

// --- parseRelayHosts -------------------------------------------------------------------------

test('parseRelayHosts parses serverId=label entries with trimming and fallbacks', () => {
  assert.deepEqual(parseRelayHosts('srv_A=alpha, srv_B=beta'), [
    { serverId: 'srv_A', label: 'alpha' },
    { serverId: 'srv_B', label: 'beta' },
  ]);
  assert.deepEqual(parseRelayHosts('srv_A'), [{ serverId: 'srv_A', label: 'srv_A' }], 'missing label falls back to serverId');
  assert.deepEqual(parseRelayHosts('srv_A='), [{ serverId: 'srv_A', label: 'srv_A' }], 'empty label falls back to serverId');
  assert.deepEqual(parseRelayHosts('srv_A=显示名'), [{ serverId: 'srv_A', label: '显示名' }]);
  assert.deepEqual(parseRelayHosts(' srv_A = alpha '), [{ serverId: 'srv_A', label: 'alpha' }]);
  assert.deepEqual(parseRelayHosts(''), []);
  assert.deepEqual(parseRelayHosts('  , ,'), []);
  assert.deepEqual(parseRelayHosts(undefined), []);
  assert.deepEqual(parseRelayHosts(null), []);
  assert.deepEqual(parseRelayHosts(42), []);
});

test('parseRelayHosts skips invalid serverIds and deduplicates (first wins)', () => {
  assert.deepEqual(parseRelayHosts('bad/id=x,srv_OK=ok'), [{ serverId: 'srv_OK', label: 'ok' }]);
  assert.deepEqual(parseRelayHosts('bad id=x,srv_OK=ok'), [{ serverId: 'srv_OK', label: 'ok' }]);
  assert.deepEqual(parseRelayHosts('=x,srv_OK=ok'), [{ serverId: 'srv_OK', label: 'ok' }]);
  assert.deepEqual(parseRelayHosts('srv_A=first,srv_A=second'), [{ serverId: 'srv_A', label: 'first' }]);
  assert.deepEqual(parseRelayHosts('srv_q6h9fRcT5zn1=cage'), [{ serverId: 'srv_q6h9fRcT5zn1', label: 'cage' }]);
});

// --- manager add/remove/restart with a fake reporter ------------------------------------------

function fakeReporterFactory(events) {
  return (deps) => {
    let id = '';
    return {
      start: async () => { id = await deps.readServerId(); events.push(`start:${id}:${deps.reporterServerId}`); },
      stop: () => { events.push(`stop:${id}`); },
    };
  };
}

test('manager starts one instance per relay host and syncs add/remove on settings change', async () => {
  const events = [];
  const settings = fakeSettings({ ...baseValues, relayHosts: 'srv_A=alpha,srv_B=beta' });
  const manager = createRelayManager({
    settings,
    log: () => {},
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => 'srv_LOCAL',
  });
  manager.start();
  await settle();
  assert.deepEqual(manager.list(), ['srv_A', 'srv_B']);
  assert.deepEqual(events, ['start:srv_A:srv_LOCAL', 'start:srv_B:srv_LOCAL']);

  settings.set({ ...baseValues, relayHosts: 'srv_B=beta,srv_C=gamma' });
  await settle();
  assert.deepEqual(manager.list(), ['srv_B', 'srv_C']);
  assert.deepEqual(events.slice(2), ['stop:srv_A', 'start:srv_C:srv_LOCAL']);

  settings.set({ ...baseValues, relayHosts: '' });
  await settle();
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(events.slice(4), ['stop:srv_B', 'stop:srv_C']);
  manager.stop();
});

test('manager restarts an instance when its display label changes', async () => {
  const events = [];
  const settings = fakeSettings({ ...baseValues, relayHosts: 'srv_A=alpha' });
  const manager = createRelayManager({
    settings,
    log: () => {},
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => 'srv_LOCAL',
  });
  manager.start();
  await settle();
  settings.set({ ...baseValues, relayHosts: 'srv_A=ALPHA' });
  await settle();
  assert.deepEqual(events, ['start:srv_A:srv_LOCAL', 'stop:srv_A', 'start:srv_A:srv_LOCAL']);
  assert.deepEqual(manager.list(), ['srv_A']);
  manager.stop();
});

test('manager never relays the local host and stops everything on stop()', async () => {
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
  manager.start();
  await settle();
  assert.deepEqual(manager.list(), ['srv_A'], 'local serverId skipped');
  assert.ok(logs.some((m) => m.includes('Relay skip: srv_LOCAL')));
  manager.stop();
  assert.deepEqual(events.slice(1), ['stop:srv_A']);
  assert.deepEqual(manager.list(), []);
  settings.set({ ...baseValues, relayHosts: 'srv_Z=zed' });
  await settle();
  assert.deepEqual(manager.list(), [], 'no reconcile after stop');
});

test('manager keeps instances when settings read is invalid, recovers when ready', async () => {
  const events = [];
  const logs = [];
  const settings = fakeSettings({ ...baseValues, relayHosts: 'srv_A=alpha' });
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => 'srv_LOCAL',
  });
  manager.start();
  await settle();
  assert.deepEqual(manager.list(), ['srv_A']);
  settings.setRaw({ status: 'invalid', revision: 'r3', error: 'bad' });
  await settle();
  assert.deepEqual(manager.list(), ['srv_A'], 'invalid settings do not tear down instances');
  assert.ok(logs.some((m) => m.includes('settings not ready')));
  settings.set({ ...baseValues, relayHosts: 'srv_A=alpha,srv_B=beta' });
  await settle();
  assert.deepEqual(manager.list(), ['srv_A', 'srv_B']);
  manager.stop();
});

// --- manager integration with the real reporter ------------------------------------------------

function integrationHarness(relayHosts) {
  const timers = fakeTimers();
  const calls = [];
  const logs = [];
  const settings = fakeSettings({ ...baseValues, relayHosts });
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    connectRouted: async () => fakeDaemon([running('a')]),
    readLocalServerIdImpl: async () => 'srv_WRITER',
    createReporterImpl: (deps) => createReporter({
      ...deps,
      timers,
      now: () => Date.parse('2026-12-19T10:00:00Z'),
      fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    }),
  });
  return { manager, settings, timers, calls, logs };
}

test('integration: relay instance posts target slug, configured label and writer reporter attribute', async () => {
  const h = integrationHarness('srv_q6h9fRcT5zn1=cage');
  h.manager.start();
  await settle();
  h.timers.flushTimeouts();
  await settle();
  const snap = h.calls.find((c) => c.url.includes('/api/states/sensor.paseo_island_srv_q6h9frct5zn1'));
  assert.ok(snap, 'posted to the cage sensor slug');
  assert.equal(snap.body.state, '1');
  assert.equal(snap.body.attributes.server_id, 'srv_q6h9fRcT5zn1');
  assert.equal(snap.body.attributes.host_label, 'cage');
  assert.equal(snap.body.attributes.reporter, 'srv_WRITER');
  assert.ok(h.logs.some((m) => m.includes('Relay instance starting: server=srv_q6h9fRcT5zn1')));
  assert.ok(h.logs.some((m) => m.includes('[relay srv_q6h9fRcT5zn1] Reporter started') && m.includes('slug=srv_q6h9frct5zn1')));
  h.manager.stop();
});

test('integration: enabled=false gates relay POSTs; removing the entry stops the instance without any write', async () => {
  const h = integrationHarness('srv_TARGET=cage');
  h.manager.start();
  await settle();
  h.timers.flushTimeouts();
  await settle();
  const before = h.calls.length;
  assert.ok(before >= 1);

  h.settings.set({ ...baseValues, enabled: false, relayHosts: 'srv_TARGET=cage' });
  await settle();
  h.timers.flushTimeouts();
  h.timers.fireInterval(HEARTBEAT_MS);
  await settle();
  assert.equal(h.calls.length, before, 'disabled relay issues no POST (no sensor overwrite)');

  h.settings.set({ ...baseValues, enabled: true, relayHosts: '' });
  await settle();
  assert.deepEqual(h.manager.list(), []);
  const afterRemove = h.calls.length;
  h.timers.flushTimeouts();
  h.timers.fireInterval(HEARTBEAT_MS);
  await settle();
  assert.equal(h.calls.length, afterRemove, 'removed instance writes nothing on stop');
  assert.equal(h.timers.pendingTimeouts(), 0, 'no pending timers after removal');
  h.manager.stop();
});

test('integration: label change restarts the instance and posts the new label', async () => {
  const h = integrationHarness('srv_TARGET=old-name');
  h.manager.start();
  await settle();
  h.timers.flushTimeouts();
  await settle();
  assert.equal(h.calls[0].body.attributes.host_label, 'old-name');
  h.settings.set({ ...baseValues, relayHosts: 'srv_TARGET=new-name' });
  await settle();
  h.timers.flushTimeouts();
  await settle();
  const last = h.calls[h.calls.length - 1];
  assert.equal(last.body.attributes.host_label, 'new-name');
  assert.equal(last.body.attributes.reporter, 'srv_WRITER');
  assert.deepEqual(h.manager.list(), ['srv_TARGET']);
  h.manager.stop();
});

// --- O1 (dispatch 137-D, audit-136-z1 §O1): late local server-id periodic re-read ---------------
// reconcile() read the local server-id only when it was still empty, and only start() / a settings
// change ever triggered a reconcile. A server-id that appeared later WITHOUT any settings change
// therefore left relay reporting permanently deaf. The local reporter already re-reads on its
// G2-9 fallback tick (reporter.ts ensureServerId); the relay manager must be symmetric.

function lateServerIdHarness({ relayHosts = 'srv_A=alpha,srv_LOCAL=me', initial = '' } = {}) {
  const events = [];
  const logs = [];
  const timers = fakeTimers();
  let serverId = initial;
  let reads = 0;
  const settings = fakeSettings({ ...baseValues, relayHosts });
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    timers,
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => { reads += 1; return serverId; },
  });
  return {
    manager, settings, timers, events, logs,
    reads: () => reads,
    appear(id) { serverId = id; },
    idleLogs: () => logs.filter((m) => m.includes('Relay idle: local serverId unavailable')),
    retryArmed: () => timers.pendingIntervals().includes(FALLBACK_TICK_MS),
  };
}

test('O1: a late local server-id is re-read periodically and un-deafens relay reporting', async () => {
  const h = lateServerIdHarness();
  h.manager.start();
  await settle();
  assert.deepEqual(h.manager.list(), [], 'no relay instance while the local serverId is unknown');
  assert.equal(h.idleLogs().length, 1);
  assert.ok(h.retryArmed(), 'a periodic re-read must be armed while the server-id is absent');
  const readsAfterBoot = h.reads();

  // The server-id appears later. NO settings change happens — only the periodic tick.
  h.appear('srv_LOCAL');
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await settle();
  assert.ok(h.reads() > readsAfterBoot, 'the tick re-reads the local server-id');
  assert.deepEqual(h.manager.list(), ['srv_A'], 'the late identity un-deafens relay reporting');
  assert.deepEqual(h.events, ['start:srv_A:srv_LOCAL'], 'the writer is the local machine, not the relayed host');
  assert.ok(!h.retryArmed(), 'the re-read timer is cleared once the identity is known');
  h.manager.stop();
});

test('O1: the late identity still never relays the local host (single writer per sensor)', async () => {
  const h = lateServerIdHarness({ relayHosts: 'srv_LOCAL=me' });
  h.manager.start();
  await settle();
  h.appear('srv_LOCAL');
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await settle();
  assert.deepEqual(h.manager.list(), [], 'the local host is skipped even after a late re-read');
  assert.deepEqual(h.events, []);
  assert.ok(h.logs.some((m) => m.includes('Relay skip: srv_LOCAL')));
  h.manager.stop();
});

test('O1: a persistently absent server-id keeps re-reading without instances or log spam', async () => {
  const h = lateServerIdHarness();
  h.manager.start();
  await settle();
  const readsAfterBoot = h.reads();
  for (let i = 0; i < 5; i += 1) {
    h.timers.fireInterval(FALLBACK_TICK_MS);
    await settle();
  }
  assert.ok(h.reads() >= readsAfterBoot + 5, 'every tick re-reads the server-id');
  assert.deepEqual(h.manager.list(), [], 'still no instance without an identity');
  assert.deepEqual(h.events, []);
  assert.ok(h.retryArmed(), 'the re-read stays armed while the identity is absent');
  assert.equal(h.idleLogs().length, 1, 'the idle notice is logged once per episode, not once per tick');
  h.manager.stop();
});

test('O1: stop() clears the periodic re-read and never reconciles afterwards', async () => {
  const h = lateServerIdHarness();
  h.manager.start();
  await settle();
  assert.ok(h.retryArmed());
  h.manager.stop();
  assert.ok(!h.retryArmed(), 'stop() must clear the re-read interval (no leaked timer)');
  assert.deepEqual(h.timers.pendingIntervals(), [], 'no interval survives stop()');
  const readsAtStop = h.reads();
  h.appear('srv_LOCAL');
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await settle();
  assert.equal(h.reads(), readsAtStop, 'no re-read after stop');
  assert.deepEqual(h.manager.list(), []);
  assert.deepEqual(h.events, []);
});

test('O1: an identity present at boot arms no extra re-read timer', async () => {
  const h = lateServerIdHarness({ initial: 'srv_LOCAL' });
  h.manager.start();
  await settle();
  assert.deepEqual(h.manager.list(), ['srv_A']);
  assert.ok(!h.retryArmed(), 'no periodic re-read is needed once the identity is known');
  h.manager.stop();
  assert.deepEqual(h.timers.pendingIntervals(), []);
});

test('C-03/EMAIL3: relay-manager starting/diagnostic logs mask ordinary alice@example.com labels', async () => {
  const events = [];
  const logs = [];
  const settings = fakeSettings({ ...baseValues, relayHosts: 'srv_MAIL=alice@example.com' });
  const manager = createRelayManager({
    settings,
    log: (m) => logs.push(m),
    createReporterImpl: fakeReporterFactory(events),
    connectRouted: async () => fakeDaemon([]),
    readLocalServerIdImpl: async () => 'srv_LOCAL',
  });
  manager.start();
  await settle();
  const startLine = logs.find((m) => m.includes('Relay instance starting'));
  assert.ok(startLine, 'relay startup diagnostic was emitted');
  assert.ok(startLine.includes('server=srv_MAIL'), 'safe serverId stays visible for diagnostics');
  assert.ok(!startLine.includes('alice'), `ordinary email local part leaked: ${startLine}`);
  assert.ok(!startLine.includes('alice@example.com'), `ordinary email leaked: ${startLine}`);
  assert.ok(!startLine.includes('example.com'), `ordinary email domain leaked: ${startLine}`);
  assert.ok(startLine.includes('[邮箱已隐藏]'), `email must be replaced by the shared placeholder: ${startLine}`);
  await manager.stop();
});
