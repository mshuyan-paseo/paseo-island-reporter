import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyState } from '../server/classify.ts';
import { createReporter, DEBOUNCE_MS, HEARTBEAT_MS } from '../server/reporter.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

// R64 展示回归（R64-16..20）。R107 起 fullList 直接采用真实完整列表条目，旧的逐会话 refresh
// 降级/退避补读用例（原 r64-refresh-resilience.test.mjs R64-07..15）随实现一并退役；
// 全量契约、列表/实时交错、重连与归档/删除覆盖见 tests/r107-full-list-snapshot.test.mjs。
const tick = async () => { for (let i = 0; i < 24; i += 1) await new Promise((r) => setImmediate(r)); };
const fullAgent = (id, over = {}) => withFullSnapshot({ id, title: id, status: 'idle', labels: {}, pendingPermissions: [], ...over });

function timersFake() {
  const to = new Map(); const iv = new Map(); let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; to.set(h, { fn, ms }); return h; },
    clearTimeout(h) { to.delete(h); },
    setInterval(fn, ms) { const h = ++id; iv.set(h, { fn, ms }); return h; },
    clearInterval(h) { iv.delete(h); },
    fireTimeout(ms) {
      const fs = [];
      for (const [h, t] of [...to]) if (t.ms === ms) { to.delete(h); fs.push(t.fn); }
      fs.forEach((fn) => fn());
    },
    fireInterval(ms) { [...iv.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingDelays: () => [...to.values()].map((t) => t.ms).sort((a, b) => a - b),
    intervalDelays: () => [...iv.values()].map((i) => i.ms).sort((a, b) => a - b),
  };
}

function fullListDaemon() {
  const listed = new Map(); const refreshes = []; let observer = null;
  const daemon = {
    api: { agents: {
      list: async (opts) => {
        if (opts?.subscribe) {
          const entries = [...listed.values()].map((agent) => ({ agent: withFullSnapshot(agent), project: null }));
          const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
          return {
            entries, pageInfo, subscriptionId: 'sub_r64d',
            subscription: {
              subscriptionId: 'sub_r64d',
              subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId: 'sub_r64d' }); return () => {}; },
              release: async () => {},
            },
          };
        }
        return { entries: [...listed.values()].map((agent) => ({ agent: withFullSnapshot(agent), project: null })), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({ async refresh() { refreshes.push(id); return listed.has(id) ? { agent: listed.get(id), project: null } : null; } }),
    } },
    close: async () => {},
  };
  return { daemon, listed, refreshes, get observer() { return observer; } };
}

function reporterHarness(fake) {
  const timers = timersFake(); const calls = []; const logs = [];
  let nowMs = Date.parse('2026-12-23T08:00:00Z');
  const settings = { read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' } }), subscribe: () => () => {} };
  const reporter = createReporter({
    settings, log: (m) => logs.push(m), connect: async () => fake.daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers, now: () => nowMs, readServerId: async () => 'srv_LOCAL',
  });
  return { reporter, timers, calls, logs, states: () => calls.filter((c) => c.url.includes('/api/states/')) };
}

test('R64-16 用户可见修正：已读错误不再显示“出错”，灵动岛为空且不发告警', async () => {
  const fake = fullListDaemon();
  fake.listed.set('m', fullAgent('m', { status: 'error', requiresAttention: false, attentionReason: null }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.deepEqual(fake.refreshes, [], 'R107：完整列表条目直接采用，零逐会话 refresh');
  assert.equal(h.states().length, 0, '已读 error 直接不上岛，无完成/出错告警');
  h.timers.fireInterval(HEARTBEAT_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '0');
  assert.deepEqual(body.attributes.sessions, [], '灵动岛无该会话，不显示“出错”');
  h.reporter.stop();
});

test('R64-17 用户可见修正：initializing 初始化中不上岛（不再自行当作运行中）', async () => {
  const fake = fullListDaemon();
  fake.listed.set('m', fullAgent('m', { status: 'initializing' }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.equal(h.states().length, 0, 'initializing 属官方 done，不占岛');
  h.timers.fireInterval(HEARTBEAT_MS); await tick();
  assert.equal(h.states().at(-1).body.state, '0');
  assert.deepEqual(h.states().at(-1).body.attributes.sessions, []);
  h.reporter.stop();
});

test('R64-18 显示核对：等待子会话（官方 waiting 桶）显示为运行中', async () => {
  const fake = fullListDaemon();
  fake.listed.set('parent', fullAgent('parent', { status: 'idle', waitingOn: 1 }));
  fake.listed.set('child', fullAgent('child', { status: 'running', labels: { 'paseo.parent-agent-id': 'parent' } }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1', '只上报主会话，子会话不单独计数');
  assert.deepEqual(body.attributes.sessions.map((s) => [s.id, s.state]), [['parent', 'running']], '等待子会话的父会话仍显示运行中');
  h.reporter.stop();
});

test('R64-19 用户可见修正：暂停的目标优先于残留旧 loop 字段，释放已完成而不是运行中', async () => {
  const fake = fullListDaemon();
  const metadata = { 'session-workbench-goal': { active: true, archivedAt: null, paused: true, loop: { state: 'running' } } };
  fake.listed.set('m', fullAgent('m', { status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1');
  assert.equal(body.attributes.sessions[0].state, 'completed', 'paused:true 是显式停止事实，优先于旧 loop.state=running');
  h.reporter.stop();
});

test('R64-20 其余官方对齐变化：attention(null)→completed、permission 原因→waiting、已读 error 仍在等待→running', () => {
  const idle = { id: 'm', title: 'm', status: 'idle', labels: {} };
  assert.equal(classifyState({ ...idle, requiresAttention: true, attentionReason: null }), 'completed', 'requiresAttention 非 finished 原因也按官方 attention 显示已完成');
  assert.equal(classifyState({ ...idle, requiresAttention: false, attentionReason: 'permission' }), 'waiting', 'attentionReason=permission 即官方 needs_input，即使 requiresAttention=false');
  assert.equal(classifyState({ ...idle, status: 'error', requiresAttention: false, waitingOn: 1 }), 'running', '已读 error 但仍在等待后台工作时按官方 waiting 显示运行中，而非出错');
  assert.equal(classifyState({ ...idle, status: 'error', requiresAttention: true, attentionReason: 'finished' }), 'completed', 'status=error 但提醒原因是已完成的已读错误按官方 attention 显示已完成');
  assert.equal(classifyState({ ...idle, status: 'closed', waitingOn: 1 }), 'running', '分类器层 closed+waitingOn>0 映射运行中（主会话过滤器仍排除 closed，快照不上岛）');
});
