// R227 S-B9 (Paseo 0.23.0): the daemon injects server.host.{id,label} into contribute(server).
// These tests are written against the old implementation first (red baseline):
//   - reporter identity must come from the injected host id, never PASEO_HOME/server-id;
//   - a missing identity fails closed with one explicit warning and no polling;
//   - relay-manager consumes the injected local id synchronously (no read/retry timers);
//   - no production identity reader or re-read timer survives.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReporter } from '../server/reporter.ts';
import { createRelayManager } from '../server/relay-manager.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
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
    timeouts,
    intervals,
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

async function withDecoyHome(t, content) {
  const home = await mkdtemp(join(tmpdir(), 'r227-sb9-'));
  if (content !== null) await writeFile(join(home, 'server-id'), content, 'utf8');
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

function runningAgent(id) {
  return withFullSnapshot({ id, title: `title-${id}`, status: 'running', labels: {}, pendingPermissions: [] });
}

function reporterHarness(initialAgents, options = {}) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const logs = [];
  const timers = fakeTimers();
  const nowMs = Date.parse('2026-12-29T10:00:00Z');
  const values = {
    enabled: true,
    haUrl: options.haUrl ?? 'https://ha.example/',
    haToken: options.haToken ?? 'tok',
    hostLabel: options.hostLabel ?? 'settings-label',
    relayHosts: '',
  };
  const settings = fakeSettings(values);
  const entries = () => agents.map((agent) => ({ agent: withFullSnapshot(agent), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (opts) => {
          const list = entries();
          const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
          if (opts && opts.subscribe) {
            const subscriptionId = 'sub_r227_sb9';
            return {
              entries: list, pageInfo, subscriptionId,
              subscription: {
                subscriptionId,
                subscribe(o) { observer = o; o.snapshot({ entries: list, pageInfo, subscriptionId }); return () => {}; },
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
  let connectCalls = 0;
  const deps = {
    settings,
    log: (message) => logs.push(message),
    connect: async () => { connectCalls += 1; return daemon; },
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers,
    now: () => nowMs,
    serverId: options.serverId,
    ...(options.defaultHostLabel !== undefined ? { defaultHostLabel: options.defaultHostLabel } : {}),
    ...(options.reporterServerId !== undefined ? { reporterServerId: options.reporterServerId } : {}),
  };
  const reporter = createReporter(deps);
  return { reporter, timers, calls, logs, connectCalls: () => connectCalls };
}

test('S-B9 reporter uses injected server.host.id and label, never reading PASEO_HOME/server-id', async (t) => {
  await withDecoyHome(t, 'srv_DECOY_FROM_FILE\n');
  const h = reporterHarness([runningAgent('main-a')], {
    serverId: 'srv_HOST_FROM_PASEO',
    defaultHostLabel: 'label-from-server-host',
    hostLabel: '',
  });
  await h.reporter.start();
  await tick();
  h.timers.flushTimeouts();
  await tick();
  const snap = h.calls.find((call) => call.url.includes('/api/states/'));
  assert.ok(snap, 'a snapshot was posted');
  assert.ok(snap.url.endsWith('/api/states/sensor.paseo_island_srv_host_from_paseo'), `slug uses server.host.id: ${snap.url}`);
  assert.equal(snap.body.attributes.server_id, 'srv_HOST_FROM_PASEO', 'subject id is server.host.id');
  assert.equal(snap.body.attributes.reporter, 'srv_HOST_FROM_PASEO', 'local writer id is server.host.id');
  assert.equal(snap.body.attributes.host_label, 'label-from-server-host', 'blank setting falls back to server.host.label');
  assert.ok(!h.calls.some((call) => call.url.includes('decoy') || call.body?.attributes?.server_id === 'srv_DECOY_FROM_FILE'), 'decoy server-id file is never consulted');
  assert.deepEqual(h.connectCalls(), 1);
  await h.reporter.stop();
});

test('S-B9 reporter with missing server.host.id fails closed: no connect, no POST, one explicit warning', async (t) => {
  await withDecoyHome(t, 'srv_DECOY_FROM_FILE\n');
  for (const serverId of [undefined, '', '   ']) {
    const h = reporterHarness([runningAgent('main-a')], { serverId });
    await h.reporter.start();
    await tick();
    h.timers.flushTimeouts();
    await tick();
    assert.equal(h.connectCalls(), 0, `no daemon connection without an identity (${JSON.stringify(serverId)})`);
    assert.equal(h.calls.length, 0, 'no HA write without an identity');
    assert.equal(h.timers.pendingTimeouts(), 0, 'no retry/debounce timers');
    assert.deepEqual(h.timers.pendingIntervals(), [], 'no heartbeat/fallback timers');
    const warnings = h.logs.filter((line) => line.includes('missing server.host.id'));
    assert.equal(warnings.length, 1, `exactly one explicit warning, got ${JSON.stringify(h.logs)}`);
    assert.ok(warnings[0].includes('fail-closed'));
    await h.reporter.stop();
  }
});

test('S-B9 relay manager uses injected local host id for writer and local skip, and passes target ids explicitly', async (t) => {
  await withDecoyHome(t, 'srv_DECOY_FROM_FILE\n');
  const events = [];
  const logs = [];
  const settings = fakeSettings({
    enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'pc',
    relayHosts: 'srv_REMOTE=remote,srv_LOCAL_HOST=me',
  });
  const manager = createRelayManager({
    settings,
    log: (message) => logs.push(message),
    localServerId: 'srv_LOCAL_HOST',
    connectRouted: async () => ({ api: {}, close: async () => {} }),
    createReporterImpl: (deps) => ({
      start: async () => { events.push(`start:${deps.serverId}:${deps.reporterServerId}`); },
      stop: () => { events.push(`stop:${deps.serverId}`); },
    }),
  });
  manager.start();
  await settle();
  assert.deepEqual(manager.list(), ['srv_REMOTE'], 'local host identified by server.host.id is never relayed');
  assert.deepEqual(events, ['start:srv_REMOTE:srv_LOCAL_HOST'], 'target id and local writer id are passed synchronously');
  assert.ok(!logs.some((line) => line.includes('DECOY')), 'decoy file never appears');
  await manager.stop();
});

test('S-B9 relay manager without a local host id is fail-closed: one warning, zero instances, zero retry timers', async (t) => {
  await withDecoyHome(t, null);
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const created = [];
  let longTimers = 0;
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = originalSetInterval(fn, ms, ...args);
    if (ms === 45_000 || ms === 60_000) { longTimers += 1; created.push(handle); }
    return handle;
  };
  globalThis.clearInterval = (handle) => originalClearInterval(handle);
  try {
    const logs = [];
    const events = [];
    const settings = fakeSettings({
      enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'pc',
      relayHosts: 'srv_A=alpha',
    });
    const manager = createRelayManager({
      settings,
      log: (message) => logs.push(message),
      localServerId: '',
      connectRouted: async () => ({ api: {}, close: async () => {} }),
      createReporterImpl: (deps) => ({
        start: async () => { events.push(`start:${deps.serverId}:${deps.reporterServerId}`); },
        stop: () => {},
      }),
    });
    try {
      manager.start();
      await settle();
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(events, [], 'fail-closed: no reporter instance starts');
      assert.equal(longTimers, 0, 'no periodic identity re-read timer is armed');
      const idle = logs.filter((line) => line.includes('Relay idle'));
      assert.equal(idle.length, 1, `one warning only, got ${JSON.stringify(logs)}`);
      assert.ok(idle[0].includes('fail-closed'));
      settings.set({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'pc', relayHosts: 'srv_A=alpha,srv_B=beta' });
      await settle();
      assert.equal(logs.filter((line) => line.includes('Relay idle')).length, 1, 'settings reconciles cannot repeat or revive the warning');
      assert.equal(longTimers, 0);
      assert.deepEqual(events, []);
    } finally {
      await manager.stop();
    }
  } finally {
    for (const handle of created) originalClearInterval(handle);
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test('S-B9 resolveServerHostIdentity validates server.host.id and label without side effects', async () => {
  const mod = await import('../index.server.ts');
  assert.equal(typeof mod.resolveServerHostIdentity, 'function', 'entry exposes the pure host identity resolver');
  assert.deepEqual(mod.resolveServerHostIdentity({ host: { id: ' srv_HOST ', label: ' 家-pc ' } }), { id: 'srv_HOST', label: '家-pc' });
  assert.deepEqual(mod.resolveServerHostIdentity({ host: { id: 'srv_ONLY', label: '' } }), { id: 'srv_ONLY', label: '' });
  for (const bad of [
    {},
    { host: undefined },
    { host: null },
    { host: { id: '', label: 'pc' } },
    { host: { id: '   ', label: 'pc' } },
    { host: { id: 123, label: 'pc' } },
    { host: { id: ['srv_x'], label: 'pc' } },
  ]) {
    assert.equal(mod.resolveServerHostIdentity(bad), null, `invalid host shape fails closed: ${JSON.stringify(bad)}`);
  }
});

test('S-B9 contribute(server) with missing server.host.id fails closed: no settings/reporter/relay start, one sanitized warning', async () => {
  const mod = await import('../index.server.ts');
  const calls = [];
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    for (const host of [{ id: '', label: 'alice@example.com' }, { id: '   ', label: 'pc' }, null]) {
      logs.length = 0;
      calls.length = 0;
      const server = {
        host,
        registerSettings() { calls.push('registerSettings'); return { read: async () => ({ status: 'invalid', revision: 'r1', error: 'unused' }), subscribe: () => () => {} }; },
      };
      const cleanup = mod.default(server);
      assert.equal(typeof cleanup, 'function', 'still returns a valid unload cleanup');
      await cleanup();
      assert.deepEqual(calls, [], 'nothing is registered or started on the invalid-host path');
      assert.equal(logs.length, 1, `one explicit warning only, got ${JSON.stringify(logs)}`);
      assert.ok(logs[0].startsWith('[paseo-island-reporter] '), logs[0]);
      assert.ok(logs[0].includes('Missing server.host.id'), logs[0]);
      assert.ok(logs[0].includes('fail-closed'), logs[0]);
      assert.ok(!logs[0].includes('\n'), 'single-line warning');
      assert.ok(!logs[0].includes('alice') && !logs[0].includes('example.com'), 'host label private text is never logged');
    }
  } finally {
    console.log = originalLog;
  }
});

test('S-B9 source audit: entry uses server.host; no server-id file reader or re-read timers remain', async () => {
  const root = new URL('../', import.meta.url);
  const entry = await readFile(new URL('index.server.ts', root), 'utf8');
  const reporter = await readFile(new URL('server/reporter.ts', root), 'utf8');
  const relayManager = await readFile(new URL('server/relay-manager.ts', root), 'utf8');
  assert.match(entry, /server\.host/, 'entry reads the injected server.host contract');
  assert.match(entry, /serverId:\s*identity\.id|serverId:\s*host\.id/, 'entry passes server.host.id as serverId');
  assert.match(entry, /localServerId:\s*identity\.id|localServerId:\s*host\.id/, 'entry passes server.host.id to relay manager');
  for (const [name, source] of [['index.server.ts', entry], ['server/reporter.ts', reporter], ['server/relay-manager.ts', relayManager]]) {
    assert.ok(!/["'`]server-id["'`]/.test(source), `${name} must not name the host-internal server-id file`);
    assert.ok(!/\breadLocalServerId\b|\breadServerId\b|\bensureServerId\b|\breadLocalServerIdImpl\b/.test(source), `${name} must not retain identity re-read helpers`);
    assert.ok(!/\bserverIdRetryTimer\b|\barmServerIdRetry\b|\bclearServerIdRetry\b|\bserverIdRetryTimer\b/.test(source), `${name} must not retain identity retry timers`);
  }
  assert.ok(!/readFile|paseoHome/.test(reporter), 'reporter no longer imports or calls host-internal home/file readers');
  assert.ok(!/\bsetInterval\b|\btimers\b/.test(relayManager), 'relay manager owns no interval/timer dependency');
});
