// 240-N-r2 / 建议-1：真实 @getpaseo/client@0.22.4 + 进程内假 WS 守护进程集成计数测试。
// 验证真实 SDK 的 owned subscription 在 subscribe(observer) 时同步回放首快照，启动只应发一次
// 订阅型 fetch_agents_request，不得先跑一轮非订阅全量再被回放触发第二轮全量。
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { createPaseoClient } from '@getpaseo/client';
import { createReporter, DEBOUNCE_MS } from '../server/reporter.ts';
import { fullSnapshot } from './helpers/full-snapshot.mjs';

function timersFake() {
  const to = new Map(); const iv = new Map(); let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; to.set(h, { fn, ms }); return h; },
    clearTimeout(h) { to.delete(h); },
    setInterval(fn, ms) { const h = ++id; iv.set(h, { fn, ms }); return h; },
    clearInterval(h) { iv.delete(h); },
    fireTimeout(ms) {
      const fns = [];
      for (const [h, t] of [...to]) if (t.ms === ms) { to.delete(h); fns.push(t.fn); }
      for (const fn of fns) fn();
    },
  };
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

async function startFakeWsDirectory(agents) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolveReady, rejectReady) => {
    wss.once('listening', resolveReady);
    wss.once('error', rejectReady);
  });
  const port = wss.address().port;
  const events = [];
  const sockets = new Set();
  let subSeq = 0;
  let listedAgents = agents;
  const sendJson = (socket, obj) => {
    if (socket.readyState === 1) socket.send(JSON.stringify(obj));
  };
  wss.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg?.type === 'hello') {
        events.push({ kind: 'hello' });
        sendJson(socket, {
          type: 'session',
          message: {
            type: 'status',
            payload: {
              status: 'server_info',
              serverId: 'srv_R2_SDK_FAKE',
              protocolVersion: 1,
              features: { ownedSubscriptions: true, connectedHosts: true, backgroundWorkspaces: true },
            },
          },
        });
        return;
      }
      if (msg?.type !== 'session') return;
      const message = msg.message;
      if (message?.type === 'fetch_agents_request') {
        const subscribe = Boolean(message.subscribe);
        events.push({ kind: 'fetch_agents', subscribe, page: message.page ?? null, filter: message.filter ?? null, at: Date.now() });
        const entries = listedAgents.map((agent) => ({ agent, project: null }));
        const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null, totalCount: entries.length };
        if (subscribe) {
          const subscriptionId = `sub_sdk_${++subSeq}`;
          sendJson(socket, {
            type: 'session',
            message: { type: 'fetch_agents_response', payload: { requestId: message.requestId, subscriptionId, entries, pageInfo } },
          });
        } else {
          sendJson(socket, {
            type: 'session',
            message: { type: 'fetch_agents_response', payload: { requestId: message.requestId, entries, pageInfo } },
          });
        }
        return;
      }
      if (message?.type === 'subscription.release.request') {
        events.push({ kind: 'release-request', subscriptionId: message.subscriptionId });
        sendJson(socket, {
          type: 'session',
          message: { type: 'subscription.release.response', payload: { requestId: message.requestId, subscriptionId: message.subscriptionId } },
        });
        return;
      }
      events.push({ kind: 'other', type: message?.type });
    });
  });
  return {
    port, events,
    fetches: () => events.filter((e) => e.kind === 'fetch_agents'),
    setAgents(next) { listedAgents = next; },
    async close() {
      for (const socket of [...sockets]) {
        try { socket.terminate(); } catch { /* already gone */ }
      }
      await new Promise((resolveClosed) => wss.close(() => resolveClosed()));
    },
  };
}

test('R2-SDK 真实 @getpaseo/client@0.22.4 订阅首快照回放：启动仅 1 次订阅请求、0 次重复非订阅全量，状态正常上报', async () => {
  const fake = await startFakeWsDirectory([
    fullSnapshot('sdk-wait', {
      title: 'SDK待审批',
      status: 'running',
      pendingPermissions: [{ id: 'perm-sdk', provider: 'dsh', name: 'run', kind: 'tool' }],
      updatedAt: '2026-12-25T08:00:10.000Z',
    }),
  ]);
  const timers = timersFake();
  const calls = []; const logs = [];
  let client = null;
  const settings = {
    read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' } }),
    subscribe: () => () => {},
  };
  const reporter = createReporter({
    settings,
    log: (m) => logs.push(m),
    connect: async () => {
      client = createPaseoClient({ url: `ws://127.0.0.1:${fake.port}/ws`, clientId: 'r107-r2-sdk-test' });
      await client.connect();
      return { api: client, close: async () => { await client.close(); } };
    },
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers,
    now: () => Date.parse('2026-12-25T08:00:00Z'),
    readServerId: async () => 'srv_R107_R2_SDK',
  });
  try {
    await reporter.start();
    // 旧实现被订阅回放触发的第二轮 fullList 是 fire-and-forget；留出充分事件循环/网络时间。
    await delay(120);
    const fetches = fake.fetches();
    const subscribeRequests = fetches.filter((e) => e.subscribe);
    const nonSubscribeRequests = fetches.filter((e) => !e.subscribe);
    assert.equal(subscribeRequests.length, 1, '真实启动只发 1 次订阅型 fetch_agents_request');
    assert.equal(nonSubscribeRequests.length, 0, '真实 SDK 同步回放首快照不得再触发重复非订阅全量');
    assert.equal(fetches.length, 1, '启动全量请求单轮总计 1 次');
    assert.equal(subscribeRequests[0].page?.limit, 200, '订阅首快照显式请求每页 200 条');
    timers.fireTimeout(DEBOUNCE_MS);
    await waitFor(() => calls.some((c) => c.url.includes('/api/states/')), 'HA snapshot POST');
    const states = calls.filter((c) => c.url.includes('/api/states/'));
    assert.equal(states.at(-1).body.state, '1');
    assert.equal(states.at(-1).body.attributes.sessions[0].id, 'sdk-wait');
    assert.equal(states.at(-1).body.attributes.sessions[0].state, 'waiting', '真实 SDK 完整快照待审批状态正确上报');
    assert.ok(!logs.some((m) => m.includes('Full list failed')), `真实启动无契约错误: ${logs.join(' | ')}`);
  } finally {
    await reporter.stop();
    await fake.close();
  }
});
