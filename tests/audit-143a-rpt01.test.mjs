// 派单 143-A RPT01（audit-142-z1 §3.4 必修）：真实 @getpaseo/client 0.22.2 的 connect() 在内建
// 重连开启时永不 reject；必须在创建 client 后、connect() 之前把 stop 信号接到 client.close()，
// 本机连接与 relay 代报（hosts.client 路由）两条路径都取消并移除监听。
// 断言真实 SDK 定时器（setTimeout/clearTimeout 包装追踪）+ 真实回环 TCP 拨号计数。
import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { connectLocalDaemon } from '../server/daemon.ts';
import { connectRoutedDaemon } from '../server/relay.ts';
import { createReporter } from '../server/reporter.ts';

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

/** Tracks timers created through the globals the real SDK uses; dispose() restores globals and cancels leaks for failure cleanup. */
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

/** A loopback TCP endpoint that accepts then drops every connection: the real SDK keeps its reconnect timer armed. */
async function startDroppingEndpoint() {
  const sockets = new Set();
  let dials = 0;
  const server = net.createServer((socket) => {
    dials += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.destroy();
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  return {
    port: server.address().port,
    dials: () => dials,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((res) => server.close(() => res(undefined)));
    },
  };
}

test('RPT01: 真实 0.22.2 SDK 本机目标不可达时 abort —— connect 有界拒绝、定时器清空、随后零拨号、监听移除', async () => {
  await withTempHome('rpt-143a-local-', async (home) => {
    const endpoint = await startDroppingEndpoint();
    await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${endpoint.port}` } }));
    const tracker = trackTimers();
    const controller = new AbortController();
    let daemon = null;
    let outcome = null;
    try {
      const pending = connectLocalDaemon(controller.signal).then(
        (value) => { daemon = value; return { kind: 'resolved' }; },
        (error) => ({ kind: 'rejected', error }),
      );
      await waitFor(() => endpoint.dials() >= 1, 'first real SDK dial');
      await waitFor(() => tracker.pending().timeouts.length >= 1, 'SDK retry/connect timer armed');
      const dialsAtStop = endpoint.dials();
      controller.abort();
      outcome = await Promise.race([pending, delay(1800).then(() => ({ kind: 'still-pending' }))]);
      assert.equal(outcome.kind, 'rejected', `stop while connect pending must reject promptly, got ${outcome.kind}`);
      assert.equal(daemon, null, 'pending connect must not hand out a daemon');
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listener removed after cancelled connect');
      await waitFor(() => tracker.pending().timeouts.length === 0, 'SDK timers cleared after close', 1000);
      const dialsAfterStop = endpoint.dials();
      await delay(2600);
      assert.equal(endpoint.dials(), dialsAfterStop, 'no further real dials after stop');
      assert.equal(endpoint.dials(), dialsAtStop, 'stop occurred during the first failed attempt with zero late dials');
      assert.equal(tracker.pending().timeouts.length, 0, 'no residual SDK reconnect/handshake timers');
      assert.equal(tracker.pending().intervals.length, 0, 'no residual SDK intervals');
    } finally {
      tracker.dispose();
      if (daemon) await daemon.close().catch(() => {});
      await endpoint.close();
    }
  });
});

test('RPT01: 已 abort 的 signal 创建 client 后立即 close 并拒绝，零拨号、零监听、零定时器', async () => {
  await withTempHome('rpt-143a-prealready-', async (home) => {
    const endpoint = await startDroppingEndpoint();
    await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${endpoint.port}` } }));
    const tracker = trackTimers();
    const controller = new AbortController();
    controller.abort();
    try {
      const outcome = await Promise.race([
        connectLocalDaemon(controller.signal).then(() => ({ kind: 'resolved' }), (error) => ({ kind: 'rejected', error })),
        delay(1500).then(() => ({ kind: 'still-pending' })),
      ]);
      assert.equal(outcome.kind, 'rejected');
      assert.equal(endpoint.dials(), 0, 'pre-aborted signal never dials');
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(tracker.pending().timeouts.length, 0);
      assert.equal(tracker.pending().intervals.length, 0);
    } finally {
      tracker.dispose();
      await endpoint.close();
    }
  });
});

test('RPT01: relay 代报真实 origin 握手后 hosts.client 目标路由无响应时 abort —— connectRoutedDaemon 有界拒绝、零残留定时器/拨号', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((res) => wss.once('listening', res));
  const port = wss.address().port;
  let connections = 0;
  const originSockets = new Set();
  let sawRouteOpen = false;
  wss.on('connection', (socket) => {
    connections += 1;
    originSockets.add(socket);
    socket.on('close', () => originSockets.delete(socket));
    socket.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg?.type === 'hello') {
        socket.send(JSON.stringify({
          type: 'session',
          message: {
            type: 'status',
            payload: { status: 'server_info', serverId: 'srv_ORIGIN143A', protocolVersion: 1, features: { connectedHosts: true } },
          },
        }));
      } else if ((msg?.type === 'session' ? msg.message?.type : msg?.type) === 'hosts.route.open.request') {
        // 目标主机不可达：origin 已连接，但路由打开请求永不回应，真实 SDK 保持 pending。
        sawRouteOpen = true;
      }
    });
  });
  try {
    await withTempHome('rpt-143a-relay-', async (home) => {
      await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${port}` } }));
      const tracker = trackTimers();
      const controller = new AbortController();
      let outcome = null;
      try {
        const pending = connectRoutedDaemon('remote-unreachable-host', controller.signal).then(
          () => ({ kind: 'resolved' }),
          (error) => ({ kind: 'rejected', error }),
        );
        await waitFor(() => connections >= 1, 'real SDK origin connected');
        await waitFor(() => sawRouteOpen, 'hosts.route.open.request observed at origin', 4000);
        assert.ok(tracker.pending().timeouts.length >= 1, 'SDK has at least the route-open deadline timer pending while routed connect awaits');
        controller.abort();
        outcome = await Promise.race([pending, delay(1800).then(() => ({ kind: 'still-pending' }))]);
        assert.equal(outcome.kind, 'rejected', `relay routed connect must reject promptly on stop, got ${outcome.kind}`);
        assert.equal(outcome.error?.name, 'AbortError');
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'relay routed abort listener removed');
        await waitFor(() => tracker.pending().timeouts.length === 0, 'relay SDK timers cleared after abort', 1500);
        const connectionsAfterStop = connections;
        await delay(2600);
        assert.equal(connections, connectionsAfterStop, 'no further dials to origin after relay stop');
        assert.equal(connections, 1, 'the origin connected exactly once');
        assert.equal(tracker.pending().timeouts.length, 0, 'no residual relay SDK timers');
        assert.equal(tracker.pending().intervals.length, 0);
      } finally {
        tracker.dispose();
        for (const socket of originSockets) socket.terminate();
      }
    });
  } finally {
    for (const socket of originSockets) socket.terminate();
    await new Promise((res) => wss.close(() => res(undefined)));
  }
});

function fakeSettings(values) {
  const listeners = new Set();
  const current = { status: 'ready', revision: 'r1', values };
  return {
    read: async () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

test('RPT01: reporter 在真实 SDK connect pending 时 stop —— start 收尾、无自有 connectRetryTimer、无失败日志噪声、之后零拨号', async () => {
  await withTempHome('rpt-143a-reporter-', async (home) => {
    const endpoint = await startDroppingEndpoint();
    await writeFile(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${endpoint.port}` } }));
    const tracker = trackTimers();
    const logs = [];
    const reporter = createReporter({
      settings: fakeSettings({ enabled: false, haUrl: '', haToken: '', hostLabel: 'pc', relayHosts: '' }),
      log: (m) => logs.push(m),
      connect: (signal) => connectLocalDaemon(signal),
      fetchImpl: async () => ({ ok: true, status: 200 }),
      readServerId: async () => 'srv_REPORTER143A',
    });
    try {
      const starting = reporter.start().then(() => ({ kind: 'resolved' }), (error) => ({ kind: 'rejected', error }));
      await waitFor(() => endpoint.dials() >= 1, 'reporter real SDK dial');
      await waitFor(() => tracker.pending().timeouts.length >= 1, 'reporter SDK timer armed');
      const dialsAtStop = endpoint.dials();
      reporter.stop();
      const outcome = await Promise.race([starting, delay(1800).then(() => ({ kind: 'still-pending' }))]);
      assert.equal(outcome.kind, 'resolved', `stopped reporter.start() must settle, got ${outcome.kind}`);
      assert.equal(logs.some((line) => line.includes('Daemon connect failed')), false, 'cancelled connect is not logged as a failure');
      await waitFor(() => tracker.pending().timeouts.length === 0, 'reporter SDK timers cleared after stop', 1000);
      await delay(2600);
      assert.equal(endpoint.dials(), dialsAtStop, 'stopped reporter leaves no background redials');
      assert.equal(endpoint.dials(), 1);
      assert.equal(tracker.pending().timeouts.length, 0, 'no residual SDK reconnect timers');
    } finally {
      reporter.stop();
      tracker.dispose();
      await endpoint.close();
    }
  });
});
