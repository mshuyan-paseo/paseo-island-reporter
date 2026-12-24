// 派单 207-A A-01（audit-205-a 必修）：真实 @getpaseo/client@0.22.4 停止清理对抗测试。
//
// 旧代码把 reporter 的 stopSignal 交给 createPaseoApi(client, { signal }) 持有 API 生命周期；
// stop() 先 abort() 触发 origin lean client.close()，随后 SDK dispose 的 routed/origin 订阅
// 释放因 DAEMON_CONNECTION_LOST 拒绝，SDK abort 回调裸 console.error("API subscription
// cleanup failed", AggregateError) 打印两份整栈。
//
// 本夹具是进程内真实 ws WebSocketServer（假守护进程），走真实 connectLocalDaemon /
// connectRoutedDaemon / createReporter / createRelayManager / SDK hosts.client 路由与真实
// owned 目录订阅；不是纯 fake。断言：正常连接态与已断连态停机时 console.error 0 次、0 份
// 异常栈、0 个 unhandledRejection、短时间有界完成、定时器/停止监听清理，且 routed API 释订
// 在 origin 仍打开时完成并先于 origin 关闭。
import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { connectLocalDaemon } from '../server/daemon.ts';
import { connectRoutedDaemon } from '../server/relay.ts';
import { createReporter } from '../server/reporter.ts';
import { createRelayManager } from '../server/relay-manager.ts';

const realSetTimeout = globalThis.setTimeout;

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

/** Tracks timers created through globals while installed; dispose() restores and clears leaks. */
function trackTimers() {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const timeouts = new Map();
  const intervals = new Map();
  globalThis.setTimeout = (fn, ms, ...args) => {
    let handle;
    handle = real.setTimeout((...cbArgs) => {
      timeouts.delete(handle);
      if (typeof fn === 'function') return fn(...cbArgs);
      return undefined;
    }, ms, ...args);
    timeouts.set(handle, ms);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    timeouts.delete(handle);
    return real.clearTimeout(handle);
  };
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = real.setInterval(fn, ms, ...args);
    intervals.set(handle, ms);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    intervals.delete(handle);
    return real.clearInterval(handle);
  };
  return {
    pending: () => ({ timeouts: [...timeouts.values()], intervals: [...intervals.values()] }),
    restore() {
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
      globalThis.setInterval = real.setInterval;
      globalThis.clearInterval = real.clearInterval;
    },
    dispose() {
      this.restore();
      for (const handle of timeouts.keys()) real.clearTimeout(handle);
      for (const handle of intervals.keys()) real.clearInterval(handle);
      timeouts.clear();
      intervals.clear();
    },
  };
}

async function withTempHome(prefix, fn) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  assert.ok(resolve(home).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()), 'test temp home must live under the system temp dir');
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    assert.ok(resolve(home).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()));
    await rm(home, { recursive: true, force: true });
  }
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

const quietSettings = { enabled: false, haUrl: '', haToken: '', hostLabel: 'a01-pc', relayHosts: '' };

function serializeArg(arg) {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ''}`;
  if (typeof arg === 'string') return arg;
  try { return JSON.stringify(arg); } catch { return String(arg); }
}

/**
 * Captures real console.error/console.warn calls and process unhandledRejection. Console output is
 * recorded rather than printed so the red baseline assertion can carry the genuine captured text.
 */
function captureDiagnostics() {
  const originalError = console.error;
  const originalWarn = console.warn;
  const errors = [];
  const warns = [];
  const rejections = [];
  const record = (bucket) => (...args) => {
    const text = args.map(serializeArg).join(' ');
    const hasStack = args.some((arg) => arg instanceof Error && typeof arg.stack === 'string') || /\n\s+at\s/.test(text);
    bucket.push({ text, hasStack });
  };
  console.error = record(errors);
  console.warn = record(warns);
  const onRejection = (reason) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  return {
    errors,
    warns,
    rejections,
    restore() {
      console.error = originalError;
      console.warn = originalWarn;
      process.off('unhandledRejection', onRejection);
    },
  };
}

function assertCleanStop(capture, label) {
  const errorDump = capture.errors.map((entry, index) => `#${index + 1}:\n${entry.text}`).join('\n---\n');
  const rejectionDump = capture.rejections.map((reason) => serializeArg(reason)).join('\n---\n');
  const warnDump = capture.warns.map((entry, index) => `#${index + 1}: ${entry.text}`).join('\n---\n');
  assert.equal(capture.errors.length, 0, `${label}: console.error must be called 0 times, got ${capture.errors.length}\n${errorDump}`);
  assert.equal(capture.errors.filter((entry) => entry.hasStack).length, 0, `${label}: console.error carried an exception stack\n${errorDump}`);
  assert.equal(capture.warns.filter((entry) => entry.hasStack).length, 0, `${label}: console.warn carried a raw exception stack\n${warnDump}`);
  assert.equal(capture.rejections.length, 0, `${label}: unhandledRejection must be 0, got ${capture.rejections.length}\n${rejectionDump}`);
  for (const entry of capture.warns) {
    assert.ok(!/API subscription cleanup failed|Failed to release API subscriptions|AggregateError|DAEMON_CONNECTION_LOST/.test(entry.text), `${label}: SDK cleanup failure leaked to console.warn: ${entry.text}`);
    assert.ok(!entry.text.includes('\n'), `${label}: every console.warn line must be a single sanitized line: ${entry.text}`);
  }
}

/**
 * In-process real ws/HTTP fake daemon faithful to @getpaseo/client@0.22.4 owned subscriptions:
 * server_info advertises ownedSubscriptions + connectedHosts + backgroundWorkspaces; origin
 * fetch_agents_request (with/without subscribe) is answered with a snapshot/subscriptionId; the
 * routed API is opened by hosts.route.open.request and carries the SAME inner protocol inside
 * hosts.route.frame.request / hosts.route.frame envelopes. Delayed/withheld subscription.release
 * responses let tests observe teardown ordering and the bounded timeout.
 */
async function startFakeDaemon(options = {}) {
  const serverId = options.serverId ?? 'srv_ORIGIN_A01';
  const targetServerId = options.targetServerId ?? 'srv_TARGET_A01';
  const releaseDelayMs = { origin: 0, routed: 0, ...(options.releaseDelayMs ?? {}) };
  const withholdRelease = { origin: false, routed: false, ...(options.withholdRelease ?? {}) };
  const events = [];
  const sockets = new Set();
  let offline = false;
  let connSeq = 0;
  let routeSeq = 0;
  let subSeq = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolveReady, rejectReady) => {
    wss.once('listening', resolveReady);
    wss.once('error', rejectReady);
  });
  const port = wss.address().port;

  const serverInfo = (sid) => ({
    type: 'session',
    message: {
      type: 'status',
      payload: {
        status: 'server_info',
        serverId: sid,
        protocolVersion: 1,
        features: { ownedSubscriptions: true, connectedHosts: true, backgroundWorkspaces: true },
      },
    },
  });

  function sendJson(socket, obj) {
    if (socket.readyState !== 1) return;
    try { socket.send(JSON.stringify(obj)); } catch { /* peer closed during teardown */ }
  }

  function replyFor(socket, route, innerEnvelope) {
    if (!route) {
      sendJson(socket, innerEnvelope);
      return;
    }
    sendJson(socket, {
      type: 'session',
      message: {
        type: 'hosts.route.frame',
        payload: { subscriptionId: route.routeId, data: JSON.stringify(innerEnvelope) },
      },
    });
  }

  function handleSession(socket, origin, route, msg) {
    const reply = (type, payload) => replyFor(socket, route, { type: 'session', message: { type, payload } });
    const via = route ? 'routed' : 'origin';
    switch (msg?.type) {
      case 'fetch_agents_request': {
        if (msg.subscribe) {
          const subId = `sub_${++subSeq}`;
          events.push({ kind: 'subscribe', via, subId, originId: origin.id, at: Date.now() });
          reply('fetch_agents_response', {
            requestId: msg.requestId,
            subscriptionId: subId,
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          });
        } else {
          reply('fetch_agents_response', {
            requestId: msg.requestId,
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          });
        }
        return;
      }
      case 'subscription.release.request': {
        events.push({
          kind: 'release-request', via, subscriptionId: msg.subscriptionId, originId: origin.id,
          originIdAtReceipt: origin.id, originOpenAtReceipt: socket.readyState === 1, at: Date.now(),
        });
        if (withholdRelease[via]) return;
        const respond = () => {
          const open = socket.readyState === 1;
          events.push({ kind: 'release-response', via, subscriptionId: msg.subscriptionId, originId: origin.id, originOpen: open, at: Date.now() });
          if (open) reply('subscription.release.response', { requestId: msg.requestId, subscriptionId: msg.subscriptionId });
        };
        const waitMs = releaseDelayMs[via] ?? 0;
        if (waitMs > 0) realSetTimeout(respond, waitMs);
        else respond();
        return;
      }
      case 'hosts.route.open.request': {
        const routeId = `route_${++routeSeq}`;
        const opened = { routeId, serverId: msg.serverId, scopeId: msg.scopeId };
        origin.routes.set(routeId, opened);
        events.push({ kind: 'route-open', routeId, serverId: msg.serverId, originId: origin.id, at: Date.now() });
        reply('hosts.route.open.response', { requestId: msg.requestId, routeId });
        return;
      }
      case 'hosts.route.close.request': {
        events.push({ kind: 'route-close-request', originId: origin.id, routeId: msg.routeId, scopeId: msg.scopeId, at: Date.now() });
        if (msg.routeId) origin.routes.delete(msg.routeId);
        if (msg.scopeId) {
          for (const [routeId, opened] of origin.routes) {
            if (opened.scopeId === msg.scopeId) origin.routes.delete(routeId);
          }
        }
        return;
      }
      default: {
        events.push({ kind: 'unhandled', type: msg?.type, via, originId: origin.id });
      }
    }
  }

  wss.on('connection', (socket) => {
    if (offline) {
      events.push({ kind: 'dial-rejected-offline', at: Date.now() });
      try { socket.terminate(); } catch { /* already gone */ }
      return;
    }
    const origin = { id: ++connSeq, socket, routes: new Map() };
    sockets.add(socket);
    events.push({ kind: 'origin-open', originId: origin.id, at: Date.now() });
    socket.on('close', () => {
      sockets.delete(socket);
      events.push({ kind: 'origin-close', originId: origin.id, at: Date.now() });
    });
    socket.on('error', () => { /* test peer terminates sockets deliberately */ });
    socket.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg?.type === 'hello') {
        events.push({ kind: 'hello', originId: origin.id, at: Date.now() });
        sendJson(socket, serverInfo(serverId));
        return;
      }
      if (msg?.type !== 'session') return;
      const message = msg.message;
      if (message?.type === 'hosts.route.frame.request') {
        const route = origin.routes.get(message.routeId);
        if (!route) {
          events.push({ kind: 'unknown-route-frame', routeId: message.routeId, originId: origin.id });
          return;
        }
        let frame;
        try { frame = JSON.parse(message.data); } catch { return; }
        if (frame.type === 'hello') {
          events.push({ kind: 'routed-hello', routeId: route.routeId, originId: origin.id, at: Date.now() });
          replyFor(socket, route, serverInfo(route.serverId));
          return;
        }
        if (frame.type === 'session') {
          handleSession(socket, origin, route, frame.message);
          return;
        }
        events.push({ kind: 'routed-other', frameType: frame.type, originId: origin.id });
        return;
      }
      handleSession(socket, origin, null, message);
    });
  });

  return {
    port,
    serverId,
    targetServerId,
    events,
    count(kind, filter = {}) {
      return events.filter((event) => event.kind === kind && Object.entries(filter).every(([key, value]) => event[key] === value)).length;
    },
    last(kind, filter = {}) {
      const matching = events.filter((event) => event.kind === kind && Object.entries(filter).every(([key, value]) => event[key] === value));
      return matching[matching.length - 1];
    },
    setOffline(value) { offline = value; },
    forceDisconnectAll() {
      for (const socket of [...sockets]) {
        try { socket.terminate(); } catch { /* already gone */ }
      }
    },
    async close() {
      for (const socket of [...sockets]) {
        try { socket.terminate(); } catch { /* already gone */ }
      }
      await new Promise((resolveClosed) => wss.close(() => resolveClosed()));
    },
  };
}

// --- A-01-1: relay/routed reporter is connected, with a real directory subscription -------------

test('A-01 routed reporter stop: releases routed API while origin is open, then closes origin with zero SDK console cleanup noise', async () => {
  const fake = await startFakeDaemon({ releaseDelayMs: { routed: 40 } });
  try {
    await withTempHome('rpt-a01-relay-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${fake.port}` } }));
      const capture = captureDiagnostics();
      const tracker = trackTimers();
      const logs = [];
      let seenSignal = null;
      const reporter = createReporter({
        settings: fakeSettings({ ...quietSettings, relayHosts: `${fake.targetServerId}=origin-a01` }),
        log: (message) => logs.push(message),
        connect: (signal) => { seenSignal = signal; return connectRoutedDaemon(fake.targetServerId, signal); },
        fetchImpl: async () => ({ ok: true, status: 200 }),
        readServerId: async () => fake.serverId,
      });
      try {
        await reporter.start();
        await waitFor(() => fake.count('subscribe', { via: 'routed' }) >= 1, 'real routed directory subscription established', 4000);
        await waitFor(() => logs.some((line) => line.includes('Reporter started')), 'reporter started', 4000);
        assert.ok(seenSignal, 'reporter handed its stop signal to connect');
        const listenersWhileRunning = getEventListeners(seenSignal, 'abort').length;
        assert.equal(fake.count('origin-open'), 1, 'one real origin lean connection');
        assert.equal(fake.count('route-open'), 1, 'one real hosts.route.open.request');
        assert.equal(fake.count('release-request'), 0, 'no release traffic before stop');

        const startedAt = performance.now();
        const firstStop = reporter.stop();
        const secondStop = reporter.stop();
        await Promise.all([Promise.resolve(firstStop), Promise.resolve(secondStop)]);
        const elapsedMs = performance.now() - startedAt;
        await waitFor(() => fake.count('origin-close') >= 1, 'origin lean socket closed after stop', 2000);
        await delay(150); // let late cleanup rejections / console noise surface

        assertCleanStop(capture, 'routed connected stop');

        assert.equal(typeof firstStop?.then, 'function', 'stop() returns a Promise<void>');
        assert.equal(firstStop, secondStop, 'stop() is idempotent and returns the same teardown promise');
        assert.ok(elapsedMs < 3000, `clean connected stop must finish well under 3s, took ${elapsedMs.toFixed(1)}ms`);
        assert.equal(listenersWhileRunning, 0, 'after the connection is delivered, the stop signal no longer races origin/routed close');
        assert.equal(getEventListeners(seenSignal, 'abort').length, 0, 'no abort listener remains after stop');

        const releaseRequestIndex = fake.events.findIndex((event) => event.kind === 'release-request' && event.via === 'routed');
        const releaseResponseIndex = fake.events.findIndex((event) => event.kind === 'release-response' && event.via === 'routed');
        const originCloseIndex = fake.events.findIndex((event) => event.kind === 'origin-close');
        assert.ok(releaseRequestIndex >= 0, 'routed subscription.release.request reached the origin while it was open');
        assert.equal(fake.events[releaseRequestIndex].originOpenAtReceipt, true, 'origin transport was still open when routed release arrived');
        assert.ok(releaseResponseIndex >= 0, 'routed subscription.release.response was delivered');
        assert.equal(fake.events[releaseResponseIndex].originOpen, true, 'origin transport was still open when routed release was acknowledged');
        assert.ok(originCloseIndex > releaseResponseIndex, 'routed API was released BEFORE the origin lean client closed');
        assert.equal(fake.count('release-request', { via: 'routed' }), 1, 'exactly one routed network release for the directory subscription');
        assert.equal(fake.count('origin-open'), 1, 'no reconnect dial occurred during teardown');
        assert.deepEqual(tracker.pending(), { timeouts: [], intervals: [] }, 'no reporter/SDK timers survive stop');
      } finally {
        try { await Promise.resolve(reporter.stop()).catch(() => {}); } finally {
          tracker.dispose();
          capture.restore();
        }
      }
    });
  } finally {
    await fake.close();
  }
});

// --- A-01-2: direct local reporter is connected, with a real directory subscription --------------

test('A-01 local origin reporter stop: awaits origin API release while connected, then closes the lean client', async () => {
  const fake = await startFakeDaemon({ releaseDelayMs: { origin: 30 } });
  try {
    await withTempHome('rpt-a01-local-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${fake.port}` } }));
      const capture = captureDiagnostics();
      const tracker = trackTimers();
      const logs = [];
      let seenSignal = null;
      const reporter = createReporter({
        settings: fakeSettings(quietSettings),
        log: (message) => logs.push(message),
        connect: (signal) => { seenSignal = signal; return connectLocalDaemon(signal); },
        fetchImpl: async () => ({ ok: true, status: 200 }),
        readServerId: async () => fake.serverId,
      });
      try {
        await reporter.start();
        await waitFor(() => fake.count('subscribe', { via: 'origin' }) >= 1, 'real origin directory subscription established', 4000);
        await waitFor(() => logs.some((line) => line.includes('Reporter started')), 'reporter started', 4000);
        assert.ok(seenSignal);
        const listenersWhileRunning = getEventListeners(seenSignal, 'abort').length;
        assert.equal(fake.count('origin-open'), 1);

        const startedAt = performance.now();
        const firstStop = reporter.stop();
        await Promise.resolve(firstStop);
        const elapsedMs = performance.now() - startedAt;
        await waitFor(() => fake.count('origin-close') >= 1, 'origin lean socket closed after stop', 2000);
        await delay(150);

        assertCleanStop(capture, 'origin connected stop');

        assert.equal(typeof firstStop?.then, 'function', 'stop() returns a Promise<void>');
        assert.ok(elapsedMs < 3000, `clean local stop must finish well under 3s, took ${elapsedMs.toFixed(1)}ms`);
        const releaseRequestIndex = fake.events.findIndex((event) => event.kind === 'release-request' && event.via === 'origin');
        const releaseResponseIndex = fake.events.findIndex((event) => event.kind === 'release-response' && event.via === 'origin');
        const originCloseIndex = fake.events.findIndex((event) => event.kind === 'origin-close');
        assert.ok(releaseRequestIndex >= 0, 'origin directory subscription.release.request was sent');
        assert.equal(fake.events[releaseRequestIndex].originOpenAtReceipt, true);
        assert.ok(releaseResponseIndex >= 0, 'origin subscription.release.response was awaited');
        assert.equal(fake.events[releaseResponseIndex].originOpen, true, 'origin transport stayed open for the release handshake');
        assert.ok(originCloseIndex > releaseResponseIndex, 'origin API release completed before the lean client closed');
        assert.equal(fake.count('release-request', { via: 'origin' }), 1, 'exactly one origin network release for the directory subscription');
        assert.equal(listenersWhileRunning, 0, 'delivered origin connection is no longer raced by the stop signal');
        assert.equal(getEventListeners(seenSignal, 'abort').length, 0, 'no abort listener remains after stop');
        assert.deepEqual(tracker.pending(), { timeouts: [], intervals: [] }, 'no reporter/SDK timers survive stop');
      } finally {
        try { await Promise.resolve(reporter.stop()).catch(() => {}); } finally {
          tracker.dispose();
          capture.restore();
        }
      }
    });
  } finally {
    await fake.close();
  }
});

// --- A-01-3: routed reporter stop after the transport has already disconnected -------------------

test('A-01 routed reporter stop when transport is already disconnected: silent local release, bounded, zero console noise', async () => {
  const fake = await startFakeDaemon();
  try {
    await withTempHome('rpt-a01-disconnected-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${fake.port}` } }));
      const capture = captureDiagnostics();
      const tracker = trackTimers();
      const logs = [];
      let seenSignal = null;
      const reporter = createReporter({
        settings: fakeSettings({ ...quietSettings, relayHosts: `${fake.targetServerId}=origin-a01` }),
        log: (message) => logs.push(message),
        connect: (signal) => { seenSignal = signal; return connectRoutedDaemon(fake.targetServerId, signal); },
        fetchImpl: async () => ({ ok: true, status: 200 }),
        readServerId: async () => fake.serverId,
      });
      try {
        await reporter.start();
        await waitFor(() => fake.count('subscribe', { via: 'routed' }) >= 1, 'real routed directory subscription established', 4000);
        await waitFor(() => logs.some((line) => line.includes('Reporter started')), 'reporter started', 4000);
        assert.ok(seenSignal);

        // Drop the real transport from the daemon side; keep the listener rejecting reconnects so the
        // origin/routed connections stay disconnected when stop() runs.
        fake.setOffline(true);
        fake.forceDisconnectAll();
        await waitFor(() => fake.count('origin-close') >= 1, 'origin transport actually disconnected', 2000);
        await waitFor(() => fake.count('dial-rejected-offline') >= 1, 'real SDK reconnect attempt against the offline daemon', 3000);
        await delay(80);
        const dialsBeforeStop = fake.count('dial-rejected-offline');
        assert.ok(dialsBeforeStop >= 1, 'real SDK reconnect loop attempted against the offline daemon');
        const releaseRequestsBeforeStop = fake.count('release-request');

        const startedAt = performance.now();
        const stopPromise = reporter.stop();
        await Promise.resolve(stopPromise);
        const elapsedMs = performance.now() - startedAt;
        await delay(320); // let reconnect timers/rejections settle or surface
        const dialsAfterStop = fake.count('dial-rejected-offline');

        assertCleanStop(capture, 'routed disconnected stop');

        assert.equal(typeof stopPromise?.then, 'function', 'stop() returns a Promise<void>');
        assert.ok(elapsedMs < 3000, `disconnected stop must complete quickly, took ${elapsedMs.toFixed(1)}ms`);
        assert.equal(releaseRequestsBeforeStop, 0, 'no release request existed before stop on a dead transport');
        assert.equal(fake.count('release-request'), 0, 'no meaningless network release was attempted after the transport was already down');
        assert.equal(dialsAfterStop, dialsBeforeStop, 'stop() clears SDK reconnect timers: no further dials after stop');
        assert.equal(tracker.pending().timeouts.length, 0, 'no residual SDK/reporter timeout after disconnected stop');
        assert.equal(tracker.pending().intervals.length, 0, 'no residual SDK/reporter interval after disconnected stop');
        assert.equal(getEventListeners(seenSignal, 'abort').length, 0, 'no abort listener remains after stop');
      } finally {
        try { await Promise.resolve(reporter.stop()).catch(() => {}); } finally {
          tracker.dispose();
          capture.restore();
        }
      }
    });
  } finally {
    await fake.close();
  }
});

// --- A-01-4: routed release hangs; timeout still closes origin with zero SDK naked console.error --

test('A-01 routed reporter stop with hung remote release: bounded timeout still closes origin, no unhandled rejection, no SDK console.error', async () => {
  const fake = await startFakeDaemon({ withholdRelease: { routed: true } });
  try {
    await withTempHome('rpt-a01-hung-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${fake.port}` } }));
      const capture = captureDiagnostics();
      const tracker = trackTimers();
      const logs = [];
      const reporter = createReporter({
        settings: fakeSettings({ ...quietSettings, relayHosts: `${fake.targetServerId}=origin-a01` }),
        log: (message) => logs.push(message),
        connect: (signal) => connectRoutedDaemon(fake.targetServerId, signal),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        readServerId: async () => fake.serverId,
      });
      try {
        await reporter.start();
        await waitFor(() => fake.count('subscribe', { via: 'routed' }) >= 1, 'real routed directory subscription established', 4000);
        await waitFor(() => logs.some((line) => line.includes('Reporter started')), 'reporter started', 4000);
        assert.equal(fake.count('release-request'), 0);

        const startedAt = performance.now();
        const stopPromise = reporter.stop();
        await Promise.resolve(stopPromise);
        const elapsedMs = performance.now() - startedAt;
        await waitFor(() => fake.count('origin-close') >= 1, 'origin lean socket closed despite hung routed release', 2000);
        await delay(350); // let the in-flight dispose settle/reject late; any leak surfaces here

        assertCleanStop(capture, 'hung routed release stop');

        assert.equal(typeof stopPromise?.then, 'function', 'stop() returns a Promise<void>');
        assert.ok(fake.count('release-request', { via: 'routed' }) >= 1, 'the withheld routed release request was genuinely in flight');
        assert.equal(fake.count('release-response'), 0, 'the fake daemon never answered the release');
        assert.equal(fake.count('origin-close') >= 1, true, 'origin lean client was still closed after the bounded timeout');
        assert.ok(elapsedMs < 6000, `hung remote release stop must stay bounded (got ${elapsedMs.toFixed(1)}ms)`);
        await waitFor(() => {
          const pending = tracker.pending();
          return pending.timeouts.length === 0 && pending.intervals.length === 0;
        }, 'SDK/reporter timers cleared after bounded teardown', 1500);
        assert.deepEqual(tracker.pending(), { timeouts: [], intervals: [] }, 'no timers leak after hung release teardown');
      } finally {
        try { await Promise.resolve(reporter.stop()).catch(() => {}); } finally {
          tracker.dispose();
          capture.restore();
        }
      }
    });
  } finally {
    await fake.close();
  }
});

// --- A-01-5: relay-manager stop waits for every real relay instance's ordered teardown ----------

test('A-01 relay-manager stop: every real relay instance releases its routed API before closing its origin, zero console noise', async () => {
  const fake = await startFakeDaemon({ releaseDelayMs: { routed: 35 } });
  try {
    await withTempHome('rpt-a01-manager-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${fake.port}` } }));
      const capture = captureDiagnostics();
      const tracker = trackTimers();
      const logs = [];
      const settings = fakeSettings({ ...quietSettings, relayHosts: 'srv_TARGET_A=cage-a,srv_TARGET_B=cage-b' });
      const manager = createRelayManager({
        settings,
        log: (message) => logs.push(message),
        readLocalServerIdImpl: async () => fake.serverId,
      });
      try {
        manager.start();
        await waitFor(() => fake.count('subscribe', { via: 'routed' }) >= 2, 'both real relay instances established routed subscriptions', 5000);
        await waitFor(() => manager.list().length === 2, 'manager lists both relay instances', 3000);
        assert.equal(fake.count('origin-open'), 2, 'each relay instance owns its own real origin connection');
        assert.equal(fake.count('route-open'), 2, 'each relay instance opened a real host route');

        const startedAt = performance.now();
        const firstStop = manager.stop();
        const secondStop = manager.stop();
        await Promise.all([Promise.resolve(firstStop), Promise.resolve(secondStop)]);
        const elapsedMs = performance.now() - startedAt;
        await waitFor(() => fake.count('origin-close') >= 2, 'both origin sockets closed', 2500);
        await delay(200);

        assertCleanStop(capture, 'relay-manager stop');

        assert.equal(typeof firstStop?.then, 'function', 'relay-manager.stop() returns a Promise<void>');
        assert.equal(firstStop, secondStop, 'relay-manager.stop() is idempotent');
        assert.ok(elapsedMs < 3000, `relay-manager stop must stay bounded and quick, took ${elapsedMs.toFixed(1)}ms`);
        const routeOpens = fake.events.filter((event) => event.kind === 'route-open');
        assert.equal(routeOpens.length, 2);
        for (const opened of routeOpens) {
          const originId = opened.originId;
          const releaseRequestIndex = fake.events.findIndex((event) => event.kind === 'release-request' && event.via === 'routed' && event.originId === originId);
          const releaseResponseIndex = fake.events.findIndex((event) => event.kind === 'release-response' && event.via === 'routed' && event.originId === originId);
          const originCloseIndex = fake.events.findIndex((event) => event.kind === 'origin-close' && event.originId === originId);
          assert.ok(releaseRequestIndex >= 0, `instance ${opened.serverId} sent routed release`);
          assert.ok(releaseResponseIndex >= 0, `instance ${opened.serverId} awaited routed release response`);
          assert.ok(originCloseIndex > releaseResponseIndex, `instance ${opened.serverId} released routed API before closing origin`);
          assert.equal(fake.events[releaseResponseIndex].originOpen, true);
        }
        assert.deepEqual(tracker.pending(), { timeouts: [], intervals: [] }, 'no timers leak after relay-manager stop');
      } finally {
        try { await Promise.resolve(manager.stop()).catch(() => {}); } finally {
          tracker.dispose();
          capture.restore();
        }
      }
    });
  } finally {
    await fake.close();
  }
});

// --- A-01-6: reconcile removal tears down the removed real instance in order --------------------

test('A-01 relay-manager reconcile removal: removed real relay instance releases routed API before origin close while the kept instance stays up', async () => {
  const fake = await startFakeDaemon({ releaseDelayMs: { routed: 35 } });
  try {
    await withTempHome('rpt-a01-reconcile-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${fake.port}` } }));
      const capture = captureDiagnostics();
      const tracker = trackTimers();
      const logs = [];
      const settings = fakeSettings({ ...quietSettings, relayHosts: 'srv_TARGET_REMOVE=removed,srv_TARGET_KEEP=kept' });
      const manager = createRelayManager({
        settings,
        log: (message) => logs.push(message),
        readLocalServerIdImpl: async () => fake.serverId,
      });
      try {
        manager.start();
        await waitFor(() => fake.count('subscribe', { via: 'routed' }) >= 2, 'both real relay instances established routed subscriptions', 5000);
        await waitFor(() => manager.list().length === 2, 'manager lists both relay instances', 3000);
        const removedRoute = fake.events.find((event) => event.kind === 'route-open' && event.serverId === 'srv_TARGET_REMOVE');
        const keptRoute = fake.events.find((event) => event.kind === 'route-open' && event.serverId === 'srv_TARGET_KEEP');
        assert.ok(removedRoute && keptRoute, 'both real routes were opened');

        // Reconcile removal: only the removed instance must tear down, in order.
        settings.set({ ...quietSettings, relayHosts: 'srv_TARGET_KEEP=kept' });
        await waitFor(() => !manager.list().includes('srv_TARGET_REMOVE'), 'removed instance leaves manager list', 3000);
        await waitFor(() => fake.count('origin-close', { originId: removedRoute.originId }) >= 1, 'removed instance origin closed', 3000);
        await delay(180);

        assertCleanStop(capture, 'relay-manager reconcile removal');

        const releaseResponseIndex = fake.events.findIndex((event) => event.kind === 'release-response' && event.via === 'routed' && event.originId === removedRoute.originId);
        const originCloseIndex = fake.events.findIndex((event) => event.kind === 'origin-close' && event.originId === removedRoute.originId);
        assert.ok(releaseResponseIndex >= 0, 'removed instance routed release was acknowledged');
        assert.ok(originCloseIndex > releaseResponseIndex, 'removed instance released routed API before closing origin');
        assert.equal(fake.count('origin-close', { originId: keptRoute.originId }), 0, 'kept instance origin stays connected during reconcile removal');

        const finalStop = manager.stop();
        await Promise.resolve(finalStop);
        await waitFor(() => fake.count('origin-close') >= 2, 'kept instance origin closed on manager stop', 2500);
        await delay(180);
        assertCleanStop(capture, 'relay-manager keep-instance stop');
        assert.ok(fake.events.findIndex((event) => event.kind === 'origin-close' && event.originId === keptRoute.originId) > fake.events.findIndex((event) => event.kind === 'release-response' && event.via === 'routed' && event.originId === keptRoute.originId), 'kept instance also released routed API before its origin closed');
        assert.deepEqual(tracker.pending(), { timeouts: [], intervals: [] }, 'no timers leak after reconcile removal + stop');
      } finally {
        try { await Promise.resolve(manager.stop()).catch(() => {}); } finally {
          tracker.dispose();
          capture.restore();
        }
      }
    });
  } finally {
    await fake.close();
  }
});
