import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyState } from '../server/classify.ts';
import { createReporter, DEBOUNCE_MS, FALLBACK_TICK_MS, HEARTBEAT_MS } from '../server/reporter.ts';
import { createRelayManager } from '../server/relay-manager.ts';
import { hostSlug } from '../server/slug.ts';

// 派单 168 收尾新增用例。本文件只导入 b18abf1 已存在的公开导出，故同一份测试可直接在旧代码
// b18abf1 上留红基线，再在新分支跑到全绿；不复用 r64-official-state.test.mjs 的新导出。
const tick = async () => { for (let i = 0; i < 24; i += 1) await new Promise((r) => setImmediate(r)); };
const RETRY_DELAYS = [2000, 5000, 10000, 30000];
const T0 = '2026-12-23T08:00:00.000Z';
const T1 = '2026-12-23T08:00:10.000Z';
const T2 = '2026-12-23T08:00:20.000Z';
const T3 = '2026-12-23T08:00:30.000Z';

const slimAgent = (id, over = {}) => ({ id, title: id, status: 'running', labels: {}, updatedAt: T0, ...over });
const fullAgent = (id, over = {}) => ({ id, title: id, status: 'idle', labels: {}, pendingPermissions: [], updatedAt: T1, ...over });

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

function daemonWithRefreshControl() {
  const listed = new Map(); const full = new Map(); const refreshScripts = new Map();
  const refreshes = []; let observer = null; let subscribeCalls = 0; let releaseCalls = 0;
  const daemon = {
    api: { agents: {
      list: async (opts) => {
        if (opts?.subscribe) {
          subscribeCalls += 1;
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, subscription: { subscribe(o) { observer = o; return () => {}; }, release: async () => { releaseCalls += 1; } } };
        }
        // 真实 0.22.3 分页条目 AgentListItemPayload：精简，无 pendingPermissions/metadata。
        return { entries: [...listed.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id) => ({ async refresh() {
        refreshes.push(id);
        await new Promise((r) => setImmediate(r));
        const script = refreshScripts.get(id);
        if (Array.isArray(script) && script.length > 0) {
          const outcome = script.shift();
          if (outcome instanceof Error) throw outcome;
          return outcome;
        }
        return full.has(id) ? { agent: full.get(id) } : null;
      } }),
    } },
    close: async () => {},
  };
  return {
    daemon, listed, full, refreshScripts, refreshes,
    get observer() { return observer; },
    get subscribeCalls() { return subscribeCalls; },
    get releaseCalls() { return releaseCalls; },
  };
}

function reporterHarness(fake, options = {}) {
  const timers = timersFake(); const calls = []; const logs = [];
  let nowMs = Date.parse('2026-12-23T08:00:00Z');
  const settings = { read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: options.hostLabel ?? '公司-pc', relayHosts: '' } }), subscribe: () => () => {} };
  const reporter = createReporter({
    settings, log: (m) => logs.push(m), connect: async () => fake.daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers, now: () => nowMs, readServerId: async () => options.serverId ?? 'srv_LOCAL',
    ...(options.reporterServerId ? { reporterServerId: options.reporterServerId } : {}),
  });
  return {
    reporter, timers, calls, logs,
    states: () => calls.filter((c) => c.url.includes('/api/states/')),
    setNow: (v) => { nowMs = v; },
  };
}

const retryDelays = (h) => h.timers.pendingDelays().filter((d) => RETRY_DELAYS.includes(d));
const sessionStates = (body) => Object.fromEntries(body.attributes.sessions.map((s) => [s.id, s.state]));
const snapshotResync = (fake) => fake.observer.snapshot({ entries: [...fake.listed.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null }, subscriptionId: 's' });

test('R64-07 refresh 瞬时失败：失败会话先用精简数据，其余会话照常更新为完整状态；退避补读升级完整快照', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('ok', slimAgent('ok', { status: 'running', updatedAt: T0 }));
  fake.full.set('ok', fullAgent('ok', { status: 'idle', requiresAttention: true, attentionReason: 'finished', updatedAt: T1 }));
  fake.listed.set('flaky', slimAgent('flaky', { status: 'running', updatedAt: T0 }));
  fake.full.set('flaky', fullAgent('flaky', { status: 'running', pendingPermissions: [{ id: 'perm' }], updatedAt: T1 }));
  fake.refreshScripts.set('flaky', [new Error('transient refresh failure')]);
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.deepEqual([...fake.refreshes].sort(), ['flaky', 'ok'], '两个活跃会话各读取一次完整快照');
  assert.ok(h.timers.pendingDelays().includes(DEBOUNCE_MS), '状态变化仍按既有 1s 去抖');
  assert.ok(retryDelays(h).includes(RETRY_DELAYS[0]), '瞬时失败安排 2s 退避补读');
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  let body = h.states().at(-1).body;
  let states = sessionStates(body);
  assert.equal(body.state, '2', '单个 refresh 失败不得让整机停在旧值或丢掉全部会话');
  assert.equal(states.ok, 'completed', '其他会话照常采用完整快照的已完成');
  assert.equal(states.flaky, 'running', '失败会话先用列表精简数据交给官方函数，不阻塞其余会话');
  // 补读时主机返回完整快照（含 pendingPermissions）：必须从精简 running 升级为待确认。
  h.timers.fireTimeout(RETRY_DELAYS[0]); await tick();
  body = h.states().at(-1).body;
  states = sessionStates(body);
  assert.equal(states.flaky, 'waiting', '补读拿到完整 pendingPermissions 后升级为待确认，不永久停在精简数据');
  assert.equal(states.ok, 'completed');
  assert.equal(fake.refreshes.filter((id) => id === 'ok').length, 1, '已成功会话不被补读');
  assert.equal(fake.refreshes.filter((id) => id === 'flaky').length, 2, '只补读失败会话一次');
  assert.deepEqual(retryDelays(h), [], '补读成功后无残留退避定时器');
  assert.deepEqual(h.timers.intervalDelays(), [FALLBACK_TICK_MS, HEARTBEAT_MS].sort((a, b) => a - b), '只有既有心跳与回退轮询，不新增常驻轮询');
  h.reporter.stop();
});

test('R64-08 refresh 返回空=确认已删除：只跳过该会话并清除旧快照，其余照常更新，不为它安排补读', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('keep', slimAgent('keep', { status: 'running', updatedAt: T0 }));
  fake.listed.set('gone', slimAgent('gone', { status: 'running', updatedAt: T0 }));
  fake.full.set('keep', fullAgent('keep', { status: 'idle', requiresAttention: true, attentionReason: 'finished', updatedAt: T1 }));
  fake.full.set('gone', fullAgent('gone', { status: 'running', updatedAt: T1 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.state, '2');
  // 列表仍带着 gone 的精简条目，但主机在读取前已删除它：公开 refresh 返回 null。
  fake.full.delete('gone');
  snapshotResync(fake); await tick();
  assert.equal(fake.refreshes.filter((id) => id === 'gone').length, 2, '第二轮仍尝试读取 gone 并得到空');
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1', '确认不存在的会话被跳过，其余会话照常上报');
  assert.deepEqual(body.attributes.sessions.map((s) => [s.id, s.state]), [['keep', 'completed']]);
  assert.deepEqual(retryDelays(h), [], '确认不存在不安排补读');
  h.reporter.stop();
});

test('R64-09a refresh 失败时保留已有更新完整快照：较旧精简 running 不覆盖较新完整待审批 waiting；补读恢复最新', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('m', slimAgent('m', { status: 'running', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'running', pendingPermissions: [{ id: 'perm' }], updatedAt: T1 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting');
  // 后续对账：列表精简项更旧(T0)+running，已有完整快照较新(T1)+pendingPermissions，refresh 瞬时失败。
  fake.listed.set('m', slimAgent('m', { status: 'running', updatedAt: T0 }));
  fake.refreshScripts.set('m', [new Error('transient refresh failure')]);
  snapshotResync(fake); await tick();
  assert.ok(retryDelays(h).includes(RETRY_DELAYS[0]), '失败后安排补读');
  h.timers.fireInterval(HEARTBEAT_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '保留已有较新完整快照，不被较旧精简 running 覆盖');
  // 主机权限解除：补读拿到更新的完整快照 T2 running、无 pending。
  fake.full.set('m', fullAgent('m', { status: 'running', pendingPermissions: [], updatedAt: T2 }));
  h.timers.fireTimeout(RETRY_DELAYS[0]); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '补读成功后采用最新完整快照');
  assert.deepEqual(retryDelays(h), []);
  h.reporter.stop();
});

test('R64-09b refresh 失败但列表精简项更新：取较新的精简状态，不被已有较旧完整快照拖回', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('m', slimAgent('m', { status: 'running', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'running', pendingPermissions: [{ id: 'perm' }], updatedAt: T0 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting');
  // 列表精简项已更新到 T2（权限已解除、无 pending 字段），已有完整快照较旧(T0)，refresh 瞬时失败。
  fake.listed.set('m', slimAgent('m', { status: 'running', updatedAt: T2 }));
  fake.refreshScripts.set('m', [new Error('transient refresh failure')]);
  snapshotResync(fake); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '较新精简 running 胜过较旧完整 waiting');
  assert.ok(retryDelays(h).includes(RETRY_DELAYS[0]), '降级为精简数据后仍须补读升级');
  h.reporter.stop();
});

test('R64-10 补读退避 2s→5s→10s→30s 封顶并自动恢复；成功后停表，不新增常驻轮询', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('flaky', slimAgent('flaky', { status: 'running', updatedAt: T0 }));
  fake.full.set('flaky', fullAgent('flaky', { status: 'running', pendingPermissions: [{ id: 'perm' }], updatedAt: T1 }));
  fake.refreshScripts.set('flaky', [new Error('e1'), new Error('e2'), new Error('e3'), new Error('e4'), new Error('e5')]);
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.equal(fake.refreshes.length, 1, '首次 fullList 读取一次');
  assert.deepEqual(retryDelays(h), [RETRY_DELAYS[0]], '首次失败后 2s 补读');
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '降级快照先按精简数据上报');
  let expectedCalls = 1;
  const sequence = [2000, 5000, 10000, 30000, 30000];
  for (let i = 0; i < sequence.length; i += 1) {
    const delay = sequence[i];
    assert.deepEqual(retryDelays(h), [delay], `第 ${i + 1} 次补读等待 ${delay}ms（指数退避、30s 封顶）`);
    h.timers.fireTimeout(delay); await tick();
    expectedCalls += 1;
    assert.equal(fake.refreshes.length, expectedCalls, `第 ${i + 1} 次补读实际发生`);
    if (i < sequence.length - 1) {
      assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '连续失败期间保持可用降级状态，不丢会话');
    }
  }
  assert.equal(fake.refreshes.length, 6, '首次失败 + 5 次重试后第 6 次成功');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '补读成功立即升级为完整待审批并告警');
  assert.deepEqual(retryDelays(h), [], '成功后不再安排补读');
  assert.deepEqual(h.timers.intervalDelays(), [FALLBACK_TICK_MS, HEARTBEAT_MS].sort((a, b) => a - b), '无新增常驻轮询间隔');
  h.reporter.stop();
});

test('R64-11 stop() 取消待补读退避并清空全部定时器，停止后不再 refresh 或上报', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('flaky', slimAgent('flaky', { status: 'running', updatedAt: T0 }));
  fake.full.set('flaky', fullAgent('flaky', { status: 'running', pendingPermissions: [{ id: 'perm' }], updatedAt: T1 }));
  fake.refreshScripts.set('flaky', [new Error('transient')]);
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.equal(fake.refreshes.length, 1);
  assert.deepEqual(retryDelays(h), [RETRY_DELAYS[0]]);
  h.reporter.stop();
  assert.deepEqual(h.timers.pendingDelays(), [], 'stop 清除去抖/补读等全部 timeout');
  assert.deepEqual(h.timers.intervalDelays(), [], 'stop 清除心跳与回退 interval');
  h.timers.fireTimeout(RETRY_DELAYS[0]); await tick();
  assert.equal(fake.refreshes.length, 1, 'stop 后即使旧定时器到点也不再补读');
  assert.equal(h.states().length, 0, 'stop 后零迟到上报');
});

test('R64-12 订阅完整 upsert 取消该会话待补读并立即采用新完整快照', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('flaky', slimAgent('flaky', { status: 'running', updatedAt: T0 }));
  fake.full.set('flaky', fullAgent('flaky', { status: 'running', pendingPermissions: [{ id: 'perm' }], updatedAt: T1 }));
  fake.refreshScripts.set('flaky', [new Error('transient')]);
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.deepEqual(retryDelays(h), [RETRY_DELAYS[0]]);
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running');
  // 订阅推送完整 upsert（含 pendingPermissions）比降级快照更新：取消补读，直接判定。
  fake.observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: fullAgent('flaky', { status: 'running', pendingPermissions: [{ id: 'perm-2' }], updatedAt: T2 }) } });
  await tick();
  assert.deepEqual(retryDelays(h), [], '订阅完整快照到达后取消待补读');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '完整 upsert 直接进入待确认');
  h.timers.fireTimeout(RETRY_DELAYS[0]); await tick();
  assert.equal(fake.refreshes.length, 1, '取消后不再发起补读');
  h.reporter.stop();
});

test('R64-13 已归档与已关闭会话不逐个 refresh：仅活跃会话取完整快照并计入', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('live', slimAgent('live', { status: 'running', updatedAt: T0 }));
  fake.listed.set('arch', slimAgent('arch', { status: 'running', archivedAt: T0, updatedAt: T0 }));
  fake.listed.set('closed', slimAgent('closed', { status: 'closed', updatedAt: T0 }));
  fake.full.set('live', fullAgent('live', { status: 'running', pendingPermissions: [{ id: 'p' }], updatedAt: T1 }));
  fake.full.set('arch', fullAgent('arch', { status: 'running', pendingPermissions: [{ id: 'p' }], updatedAt: T1 }));
  fake.full.set('closed', fullAgent('closed', { status: 'running', pendingPermissions: [{ id: 'p' }], updatedAt: T1 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.deepEqual(fake.refreshes, ['live'], '已归档/已关闭条目跳过逐会话读取');
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1');
  assert.deepEqual(body.attributes.sessions.map((s) => [s.id, s.state]), [['live', 'waiting']]);
  assert.deepEqual(retryDelays(h), []);
  h.reporter.stop();
});

test('R64-14 订阅断开而主机仍在线：回退对账先恢复完整状态，到退避时刻自动重建订阅并继续接收推送', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('m', slimAgent('m', { status: 'running', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'running', pendingPermissions: [], updatedAt: T1 }));
  const h = reporterHarness(fake);
  const t0 = Date.parse('2026-12-23T08:00:00Z'); h.setNow(t0);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running');
  assert.equal(fake.subscribeCalls, 1);
  const oldObserver = fake.observer;
  // 主机仍在线，旧目录订阅流断开；断开期间官方完整状态已转为待审批。
  fake.full.set('m', fullAgent('m', { status: 'running', pendingPermissions: [{ id: 'perm-disconnect' }], updatedAt: T2 }));
  oldObserver.error(new Error('subscription stream closed while host alive')); await tick();
  assert.equal(fake.releaseCalls, 1, '断开的旧订阅被释放');
  const refreshesBefore = fake.refreshes.length;
  // 未到重订阅退避时刻：回退 tick 仍用完整快照对账恢复状态，但暂不重建。
  h.setNow(t0 + 1000);
  h.timers.fireInterval(FALLBACK_TICK_MS); await tick();
  assert.equal(fake.refreshes.length, refreshesBefore + 1, '回退对账重新读取完整快照');
  assert.equal(fake.subscribeCalls, 1, '退避未到不提前重订阅');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '主机在线时旧 running 不滞留');
  // 到重订阅退避时刻：下一次回退 tick 自动重建，新订阅继续驱动变化。
  h.setNow(t0 + 6000);
  h.timers.fireInterval(FALLBACK_TICK_MS); await tick();
  assert.equal(fake.subscribeCalls, 2, '主机在线时自动重建目录订阅，无需人工或重启');
  assert.notEqual(fake.observer, oldObserver, '新订阅已生效');
  fake.observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: fullAgent('m', { status: 'running', pendingPermissions: [], updatedAt: T3 }) } });
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '重建后的订阅继续接收推送并恢复运行中');
  h.reporter.stop();
});

test('R64-15 relayHosts 代报经 relay-manager 与主流程同一 createReporter：同一官方判定与同一完整快照刷新', async () => {
  const remoteId = 'srv_CAGE_REMOTE_001';
  const fake = daemonWithRefreshControl();
  fake.listed.set('m', slimAgent('m', { status: 'running', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'running', pendingPermissions: [{ id: 'remote-perm' }], updatedAt: T1 }));
  const timers = timersFake(); const calls = []; const routed = [];
  const settings = {
    read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: `${remoteId}=cage` } }),
    subscribe: () => () => {},
  };
  const manager = createRelayManager({
    settings, log: () => {},
    connectRouted: async (serverId, signal) => { routed.push(serverId); return fake.daemon; },
    readLocalServerIdImpl: async () => 'srv_COMPANY_PC',
    createReporterImpl: (deps) => createReporter({
      ...deps, timers, now: () => Date.parse('2026-12-23T08:00:00Z'),
      fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    }),
    timers,
  });
  manager.start(); await tick(); await tick();
  assert.deepEqual(routed, [remoteId], '只为配置的远端主机建立路由连接');
  assert.deepEqual(fake.refreshes, ['m'], '代报实例同样经公开 refresh 取完整快照，而非精简列表项');
  timers.fireTimeout(DEBOUNCE_MS); await tick();
  const snap = calls.filter((c) => c.url.includes('/api/states/')).at(-1);
  assert.ok(snap, '代报实例上报快照');
  assert.ok(snap.url.endsWith(`/api/states/sensor.paseo_island_${hostSlug(remoteId)}`), '仍写被代报主机 sensor slug');
  assert.equal(snap.body.state, '1');
  assert.equal(snap.body.attributes.server_id, remoteId);
  assert.equal(snap.body.attributes.reporter, 'srv_COMPANY_PC', 'writer 仍是本机 serverId');
  assert.equal(snap.body.attributes.host_label, 'cage', 'hostLabel 用 relayHosts 配置显示名');
  assert.equal(snap.body.attributes.sessions[0].state, 'waiting', '远端完整 pendingPermissions 经同一官方桶判定为待确认');
  manager.stop();
});

test('R64-16 用户可见修正：已读错误不再显示“出错”，灵动岛为空且不发告警', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('m', slimAgent('m', { status: 'error', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'error', requiresAttention: false, attentionReason: null, updatedAt: T1 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.equal(h.states().length, 0, '已读 error 直接不上岛，无完成/出错告警');
  h.timers.fireInterval(HEARTBEAT_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '0');
  assert.deepEqual(body.attributes.sessions, [], '灵动岛无该会话，不显示“出错”');
  h.reporter.stop();
});

test('R64-17 用户可见修正：initializing 初始化中不上岛（不再自行当作运行中）', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('m', slimAgent('m', { status: 'initializing', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'initializing', updatedAt: T1 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.equal(h.states().length, 0, 'initializing 属官方 done，不占岛');
  h.timers.fireInterval(HEARTBEAT_MS); await tick();
  assert.equal(h.states().at(-1).body.state, '0');
  assert.deepEqual(h.states().at(-1).body.attributes.sessions, []);
  h.reporter.stop();
});

test('R64-18 显示核对：等待子会话（官方 waiting 桶）显示为运行中', async () => {
  const fake = daemonWithRefreshControl();
  fake.listed.set('parent', slimAgent('parent', { status: 'idle', waitingOn: 1, updatedAt: T0 }));
  fake.listed.set('child', slimAgent('child', { status: 'running', labels: { 'paseo.parent-agent-id': 'parent' }, updatedAt: T0 }));
  fake.full.set('parent', fullAgent('parent', { status: 'idle', waitingOn: 1, updatedAt: T1 }));
  fake.full.set('child', fullAgent('child', { status: 'running', labels: { 'paseo.parent-agent-id': 'parent' }, updatedAt: T1 }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1', '只上报主会话，子会话不单独计数');
  assert.deepEqual(body.attributes.sessions.map((s) => [s.id, s.state]), [['parent', 'running']], '等待子会话的父会话仍显示运行中');
  h.reporter.stop();
});

test('R64-19 用户可见修正：暂停的目标优先于残留旧 loop 字段，释放已完成而不是运行中', async () => {
  const fake = daemonWithRefreshControl();
  const metadata = { 'session-workbench-goal': { active: true, archivedAt: null, paused: true, loop: { state: 'running' } } };
  fake.listed.set('m', slimAgent('m', { status: 'idle', updatedAt: T0 }));
  fake.full.set('m', fullAgent('m', { status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata, updatedAt: T1 }));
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
