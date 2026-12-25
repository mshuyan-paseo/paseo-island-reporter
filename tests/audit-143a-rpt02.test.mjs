// 派单 143-A RPT02（audit-142-z1 §3.4，RPT-R1 补发引入的重试预算反复重置）回归。
// 旧代码：每次稳态 fullList 成功只要还有未确认告警令牌就 flushImmediately → 清零 snapshotRetryAttempt，
// 订阅不健康时的每个 45s fallback tick 都重新打一轮 3s/8s/15s。新契约：仅首次由失败转成功补发一次。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, HEARTBEAT_MS, FALLBACK_TICK_MS, SNAPSHOT_RETRY_DELAYS_MS } from '../server/reporter.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (n = 12) => { for (let i = 0; i < n; i += 1) await tick(); };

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
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'pc', relayHosts: '' });
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            const entries = agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
            const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
            return {
              entries, pageInfo, subscriptionId: 'sub_audit',
              subscription: {
                subscriptionId: 'sub_audit',
                subscribe(o) {
                  observer = o;
                  o.snapshot({ entries, pageInfo, subscriptionId: 'sub_audit' });
                  return () => {};
                },
                release: async () => {},
              },
            };
          }
          return { entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    },
    close: async () => {},
  };
  const reporter = createReporter({
    settings,
    log: (m) => logs.push(m),
    connect: async () => daemon,
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return options.fetchImpl ? options.fetchImpl(url, init) : { ok: true, status: 200 };
    },
    timers,
    now: () => options.now ?? Date.parse('2026-12-23T10:00:00Z'),
    readServerId: async () => 'srv_ABC',
  });
  return {
    reporter, timers, calls, logs,
    setAgents(a) { agents = a; },
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    snapshot() { observer.snapshot({ entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' }); },
    error() { observer.error(new Error('transport lost')); },
    states() { return calls.filter((c) => c.url.includes('/api/states/')); },
  };
}

const running = (id) => withFullSnapshot({ id, title: id, status: 'running', labels: {}, pendingPermissions: [] });
const completed = (id) => withFullSnapshot({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, pendingPermissions: [] });

test('RPT02: 订阅不健康 + 告警未确认 + HA 持续失败时，多轮 45s fullList 成功不补发、不重置 3s/8s/15s 预算', async () => {
  let haOk = true;
  const h = harness([running('a')], { fetchImpl: async () => ({ ok: haOk, status: haOk ? 200 : 503 }) });
  try {
    await h.reporter.start();
    await settle();
    h.timers.flushTimeouts();
    await settle();
    assert.equal(h.timers.pendingTimeouts(), 0, 'boot snapshot settled without pending timer');
    assert.equal(h.states().length, 1, 'one successful boot snapshot');
    assert.deepEqual(h.timers.pendingIntervals().sort((a, b) => a - b), [FALLBACK_TICK_MS, HEARTBEAT_MS]);

    haOk = false;
    h.upsert(completed('a'));
    h.setAgents([completed('a')]);
    await settle();
    const afterAlert = h.states().length;
    assert.equal(afterAlert, 2, 'alert transition flushes immediately once');
    assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'failure arms the first bounded retry slot');

    // 订阅错误 → subHealthy=false，45s fallback tick 将周期性 fullList 成功。
    h.error();
    await settle();
    for (let round = 1; round <= 3; round += 1) {
      h.timers.fireInterval(FALLBACK_TICK_MS);
      await settle();
      assert.equal(h.states().length, afterAlert, `tick round ${round}: steady fullList success must not POST again`);
      assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], `tick round ${round}: retry budget not reset or rescheduled`);
    }

    // 真正按预算走完 fast retry 3s → 8s → 15s，每档恰好一次。
    let expected = afterAlert;
    for (const delayMs of SNAPSHOT_RETRY_DELAYS_MS) {
      assert.deepEqual(h.timers.pendingDelays(), [delayMs], `next slot ${delayMs}ms`);
      h.timers.fireTimeout(delayMs);
      await settle();
      expected += 1;
      assert.equal(h.states().length, expected, `retry after ${delayMs}ms posts exactly once`);
    }
    assert.deepEqual(h.timers.pendingDelays(), [], 'budget exhausted: no fast retry timer remains');

    // 预算耗尽后继续多轮 fallback tick：旧代码会每轮重置预算重新突发；新代码应完全静默。
    for (let round = 1; round <= 3; round += 1) {
      h.timers.fireInterval(FALLBACK_TICK_MS);
      await settle();
      assert.equal(h.states().length, expected, `exhausted tick round ${round}: no new burst`);
      assert.deepEqual(h.timers.pendingDelays(), [], `exhausted tick round ${round}: still no retry timer`);
    }

    // 60s 心跳兜底仍工作一次；已耗尽预算的失败不重新开启快闪重试。
    h.timers.fireInterval(HEARTBEAT_MS);
    await settle();
    expected += 1;
    assert.equal(h.states().length, expected, 'heartbeat re-sends once after budget exhaustion');
    assert.deepEqual(h.timers.pendingDelays(), [], 'heartbeat failure after exhaustion does not restart fast retries');
    assert.ok(h.logs.some((line) => line.includes('HA POST')), 'failure logging still active');
  } finally {
    h.reporter.stop();
  }
});

test('RPT02: 告警重试在途期间稳态 fullList 再成功不抢占预算、立即补发或清掉待重试定时器', async () => {
  let haOk = true;
  const h = harness([running('a')], { fetchImpl: async () => ({ ok: haOk, status: haOk ? 200 : 503 }) });
  try {
    await h.reporter.start();
    await settle();
    h.timers.flushTimeouts();
    await settle();
    haOk = false;
    h.upsert(completed('a'));
    h.setAgents([completed('a')]);
    await settle();
    const afterAlert = h.states().length;
    assert.equal(afterAlert, 2);
    assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);

    // 订阅仍健康时收到 snapshot 事件 → fullList 成功（稳态重同步，不是首次盲窗恢复）。
    h.snapshot();
    await settle();
    assert.equal(h.states().length, afterAlert, 'resync fullList success must not preempt the bounded retry budget');
    assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]], 'pending retry timer preserved');

    // 再触发等价的 45s tick 成功（即便订阅随后出错），预算仍保持第一档等待真实触发。
    h.timers.fireInterval(FALLBACK_TICK_MS);
    await settle();
    assert.equal(h.states().length, afterAlert);
    assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[0]]);
    h.timers.fireTimeout(SNAPSHOT_RETRY_DELAYS_MS[0]);
    await settle();
    assert.equal(h.states().length, afterAlert + 1, 'only the scheduled retry fires');
    assert.deepEqual(h.timers.pendingDelays(), [SNAPSHOT_RETRY_DELAYS_MS[1]]);
    h.reporter.stop();
  } catch (error) {
    h.reporter.stop();
    throw error;
  }
});

test('RPT02: 首次全量列表失败→首次成功仍立即补发一次（保留 RPT-R1 正向契约）', async () => {
  let listCalls = 0;
  let observer = null;
  const posts = [];
  const timeouts = new Map();
  let id = 0;
  const timers = {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval() { return ++id; },
    clearInterval() {},
  };
  const agents = [completed('a')];
  const daemon = {
    api: { agents: { list: async (opts) => {
      if (opts?.subscribe) {
        const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
        return {
          entries: [], pageInfo, subscriptionId: 'sub_audit_first_fail',
          subscription: {
            subscriptionId: 'sub_audit_first_fail',
            subscribe(o) {
              observer = o;
              // 首次同步契约失败（不完整页）进入盲窗；后续 observer.snapshot 才是首次成功全量。
              o.snapshot({ entries: null, pageInfo, subscriptionId: 'sub_audit_first_fail' });
              return () => {};
            },
            release: async () => {},
          },
        };
      }
      listCalls += 1;
      if (listCalls === 1) throw new Error('first list fails');
        return { entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null } };
    } } },
    close: async () => {},
  };
  const reporter = createReporter({
    settings: fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'pc', relayHosts: '' }),
    log: () => {},
    connect: async () => daemon,
    fetchImpl: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers, readServerId: async () => 'srv_ABC',
  });
  try {
    await reporter.start();
    await settle();
    assert.equal(posts.length, 0, 'first list failed: nothing posted');
    observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: running('a') } });
    await settle();
    observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: completed('a') } });
    await settle();
    assert.equal(posts.length, 0, 'blind-window alert token still gated');
    observer.snapshot({ entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });
    await settle();
    assert.equal(posts.length, 1, 'first successful fullList flushes the pending blind-window token once');
    assert.notEqual(posts[0].body.attributes.alert_token, '');
    observer.snapshot({ entries: agents.map((a) => ({ agent: withFullSnapshot(a), project: null })), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });
    await settle();
    assert.equal(posts.length, 1, 'later steady fullLists never re-flush the already delivered token');
  } finally {
    reporter.stop();
  }
});
