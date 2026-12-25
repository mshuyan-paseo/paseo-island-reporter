import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveAgentStateBucket } from '@getpaseo/protocol/agent-state-bucket';
import {
  classifyState, OFFICIAL_BUCKET_TO_ISLAND, officialStateBucket, officialStateInput,
} from '../server/classify.ts';
import { SessionTracker } from '../server/transitions.ts';
import { createReporter, DEBOUNCE_MS, FALLBACK_TICK_MS, HEARTBEAT_MS } from '../server/reporter.ts';
import { hostSlug } from '../server/slug.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const a = (over = {}) => withFullSnapshot({ id: 'm', title: 'm', status: 'idle', labels: {}, pendingPermissions: [], ...over });
const goal = (extra = {}) => ({ active: true, archivedAt: null, loop: { state: 'running' }, ...extra });
const tick = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };

test('R64-01 官方每个桶及完整优先级：classify只经 deriveAgentStateBucket 与集中映射表', () => {
  assert.deepEqual(OFFICIAL_BUCKET_TO_ISLAND, {
    needs_input: 'waiting', failed: 'error', running: 'running', waiting: 'running', attention: 'completed', done: null,
  });
  const cases = [
    ['needs_input', 'waiting', { status: 'running', pendingPermissions: [{ id: 'p' }] }],
    ['needs_input', 'waiting', { status: 'idle', requiresAttention: false, attentionReason: 'permission' }],
    ['failed', 'error', { status: 'error', requiresAttention: true, attentionReason: 'error' }],
    ['failed', 'error', { status: 'running', requiresAttention: true, attentionReason: 'error', pendingPermissions: [] }],
    ['running', 'running', { status: 'running', requiresAttention: true, attentionReason: 'finished' }],
    ['waiting', 'running', { status: 'idle', waitingOn: 2 }],
    ['waiting', 'running', { status: 'idle', backgroundWork: { count: 3, runningCount: 1 } }],
    ['attention', 'completed', { status: 'idle', requiresAttention: true, attentionReason: 'finished' }],
    ['attention', 'completed', { status: 'idle', requiresAttention: true, attentionReason: null }],
    ['done', null, { status: 'error', requiresAttention: false }],
    ['done', null, { status: 'idle', requiresAttention: false, attentionReason: null }],
    ['done', null, { status: 'initializing' }],
    ['done', null, { status: 'closed', waitingOn: 0 }],
  ];
  for (const [bucket, shown, fields] of cases) {
    const agent = a(fields);
    assert.equal(officialStateBucket(agent), bucket, JSON.stringify(fields));
    assert.equal(deriveAgentStateBucket(officialStateInput(agent)), bucket, '直接对照官方函数');
    assert.equal(classifyState(agent), shown, JSON.stringify(fields));
    assert.equal(classifyState(agent), OFFICIAL_BUCKET_TO_ISLAND[bucket]);
  }
  // 官方优先级：待审批 > 未读错误 > running > waiting > attention > done。
  assert.equal(officialStateBucket(a({ status: 'error', pendingPermissions: [{ id: 'p' }], requiresAttention: true, attentionReason: 'error' })), 'needs_input');
  assert.equal(officialStateBucket(a({ status: 'running', requiresAttention: true, attentionReason: 'error' })), 'failed');
  assert.equal(officialStateBucket(a({ status: 'running', waitingOn: 3 })), 'running');
  assert.equal(officialStateBucket(a({ status: 'idle', waitingOn: 3, requiresAttention: true, attentionReason: 'finished' })), 'waiting');
  assert.equal(officialStateBucket(a({ status: 'idle', waitingOn: 0, backgroundWork: { count: 2 }, requiresAttention: true, attentionReason: 'finished' })), 'attention');
  assert.equal(officialStateBucket(a({ status: 'closed', waitingOn: 1 })), 'waiting');
  // 缺失的旧宿主字段按官方兼容回退，不自行构造第二套等待算法。
  assert.equal(officialStateBucket(a({ waitingOn: null, backgroundWork: { count: 2 } })), 'waiting');
  assert.equal(officialStateBucket(a({ waitingOn: 0, backgroundWork: { count: 2 } })), 'done');
});

test('R64-02 灵动岛后置层：目标胶囊暂停/停止/受阻释放完成；活跃循环保留运行；待审批/未读错误不被覆盖', () => {
  const active = { status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { 'session-workbench-goal': goal() } };
  assert.equal(classifyState(a(active)), 'running');
  for (const stopped of [
    { ...goal({ paused: true }) },
    { ...goal({ obstruction: { reason: 'quota' } }) },
    { ...goal({ lastTurn: { outcome: 'canceled' } }) },
    { ...goal({ lastTurn: { outcome: 'failed' } }) },
    { ...goal({ loop: { state: 'stalled' } }) },
  ]) {
    assert.equal(classifyState(a({ ...active, metadata: { 'session-workbench-goal': stopped } })), 'completed', JSON.stringify(stopped));
  }
  const alive = a({ status: 'idle', metadata: { 'session-workbench-goal': goal() } });
  assert.equal(classifyState(alive), 'running', '活跃循环即使已完成已读也保留绿灯占位');
  const draft = a({ status: 'idle', metadata: { 'session-workbench-goal': { active: true, archivedAt: null } } });
  assert.equal(classifyState(draft), null, '新鲜草稿不占岛');
  assert.equal(classifyState(a({ ...active, pendingPermissions: [{ id: 'p' }] })), 'waiting');
  assert.equal(classifyState(a({ ...active, requiresAttention: true, attentionReason: 'error' })), 'error');
  assert.equal(classifyState(alive, { suppressStaleFinished: true }), 'running');
});

test('R64-03 父会话与本机/其他主机子会话：官方 waitingOn 生效；仅本机非后台子会话保留灵动岛聚合', () => {
  const parent = a({ id: 'p', status: 'idle', waitingOn: 2 });
  assert.equal(classifyState(parent), 'running', '父自身官方 waiting 桶映射运行中');
  const t = new SessionTracker();
  const agents = [
    a({ id: 'p', title: 'parent', status: 'idle', requiresAttention: false, attentionReason: null }),
    a({ id: 'local-run', title: 'child', status: 'running', labels: { 'paseo.parent-agent-id': 'p' } }),
    a({ id: 'remote-parent-child', title: 'other host child', status: 'running', parentServerId: 'srv_OTHER', labels: { 'paseo.parent-agent-id': 'p', 'paseo.parent-server-id': 'srv_OTHER' } }),
    a({ id: 'other-main', title: 'other', status: 'running', parentAgentId: 'ghost', labels: { 'paseo.parent-agent-id': 'x', 'paseo.parent-server-id': 'srv_OTHER' } }),
  ];
  let result = t.reconcile(agents, Date.parse('2026-12-23T00:00:00Z'), 'srv_HOME');
  assert.deepEqual(result.sessions.map((s) => [s.id, s.state]), [['p', 'running']], '只上报用户主会话；本机 child 的 running 聚合成父 running');
  // 本机 child 待审批仅抬高父到 waiting；其他主机 child 不串入本机父。
  agents[1] = a({ id: 'local-run', title: 'child', status: 'running', pendingPermissions: [{ id: 'perm' }], labels: { 'paseo.parent-agent-id': 'p' } });
  result = t.reconcile(agents, Date.parse('2026-12-23T00:00:01Z'), 'srv_HOME');
  let states = Object.fromEntries(result.sessions.map((s) => [s.id, s.state]));
  assert.equal(states.p, 'waiting');
  assert.equal(states['remote-parent-child'], undefined, '其他主机父标签子会话不成为本机主会话');
  assert.ok(result.transitions.some((x) => x.agent_id === 'p' && x.to === 'waiting'));
  // 本机 child 已读 error/完成未读都不是活动；跨主机 child 即使 running 也不得拉起本机 idle 父。
  agents[1] = a({ id: 'local-run', status: 'error', requiresAttention: false, labels: { 'paseo.parent-agent-id': 'p' } });
  result = t.reconcile(agents, Date.parse('2026-12-23T00:00:02Z'), 'srv_HOME');
  states = Object.fromEntries(result.sessions.map((s) => [s.id, s.state]));
  assert.equal(states.p, undefined, '父自身 done 且子不活跃时不上岛');
  agents[1] = { ...agents[1], status: 'idle', labels: { 'paseo.parent-agent-id': 'p' } };
  agents[2] = a({ id: 'remote-parent-child', status: 'running', parentServerId: 'srv_OTHER', labels: { 'paseo.parent-agent-id': 'p', 'paseo.parent-server-id': 'srv_OTHER' } });
  result = t.reconcile(agents, Date.parse('2026-12-23T00:00:03Z'), 'srv_HOME');
  assert.equal(result.sessions.find((s) => s.id === 'p'), undefined, '跨主机子会话不聚合到本机父');
});

function timersFake() {
  const to = new Map(); const iv = new Map(); let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; to.set(h, { fn, ms }); return h; }, clearTimeout(h) { to.delete(h); },
    setInterval(fn, ms) { const h = ++id; iv.set(h, { fn, ms }); return h; }, clearInterval(h) { iv.delete(h); },
    fireTimeout(ms) { const fs = []; for (const [h, t] of [...to]) if (t.ms === ms) { to.delete(h); fs.push(t.fn); } fs.forEach((fn) => fn()); },
    fireInterval(ms) { [...iv.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingDelays: () => [...to.values()].map((t) => t.ms), intervalDelays: () => [...iv.values()].map((i) => i.ms),
  };
}

function daemonWithFullSnapshots() {
  const listed = new Map(); const refreshes = []; let observer = null; let listCalls = 0; let subscribeCalls = 0; let releaseCalls = 0;
  const daemon = {
    api: { agents: {
      list: async (opts) => {
        if (opts?.subscribe) {
          subscribeCalls += 1;
          const entries = [...listed.values()].map((agent) => ({ agent: withFullSnapshot(agent), project: null }));
          const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
          const subscriptionId = `sub_r64_${subscribeCalls}`;
          return {
            entries, pageInfo, subscriptionId,
            subscription: {
              subscriptionId,
              subscribe(o) { observer = o; o.snapshot({ entries, pageInfo, subscriptionId }); return () => {}; },
              release: async () => { releaseCalls += 1; },
            },
          };
        }
        listCalls += 1;
        // R107：真实 Paseo 0.22.4 分页条目已是完整 AgentSnapshotPayload（必填 pendingPermissions）。
        return { entries: [...listed.values()].map((agent) => ({ agent: withFullSnapshot(agent), project: null })), pageInfo: { hasMore: false, nextCursor: null } };
      },
      // 真实 API 始终有 ref()/refresh()；记录调用以证明全量同步不再使用它。
      ref: (id) => ({ async refresh() { refreshes.push(id); await new Promise((r) => setImmediate(r)); return listed.has(id) ? { agent: listed.get(id), project: null } : null; } }),
    } },
    close: async () => {},
  };
  return {
    daemon, listed, refreshes, get observer() { return observer; }, get listCalls() { return listCalls; }, get subscribeCalls() { return subscribeCalls; }, get releaseCalls() { return releaseCalls; },
  };
}

function reporterHarness(fake, options = {}) {
  const timers = timersFake(); const calls = []; const logs = []; let nowMs = Date.parse('2026-12-23T00:00:00Z');
  const settings = { read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: options.hostLabel ?? '公司-pc', relayHosts: '' } }), subscribe: () => () => {} };
  const reporter = createReporter({
    settings, log: (m) => logs.push(m), connect: async () => fake.daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers, now: () => nowMs, readServerId: async () => options.serverId ?? 'srv_LOCAL',
    ...(options.reporterServerId ? { reporterServerId: options.reporterServerId } : {}),
  });
  return { reporter, timers, calls, logs, states: () => calls.filter((c) => c.url.includes('/api/states/')), setNow: (v) => { nowMs = v; } };
}

test('R64-04 完整快照：分页条目即完整 AgentSnapshotPayload，直接采用判官方桶且零逐会话 refresh；订阅推送不轮询', async () => {
  const fake = daemonWithFullSnapshots();
  // 真实完整列表条目：running + 待审批 → needs_input；若误当精简列表项会显示 running。
  fake.listed.set('m', a({ id: 'm', title: '审批中', status: 'running', pendingPermissions: [{ id: 'perm-1', name: 'run' }], metadata: { 'session-workbench-goal': goal() } }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  assert.deepEqual(fake.refreshes, [], 'R107：完整列表条目直接采用，零逐会话 refresh');
  assert.equal(fake.subscribeCalls, 1, '首次全量同步由订阅首快照一次完成');
  assert.equal(fake.listCalls, 0, '不在订阅前重复普通分页全量');
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const first = h.states().at(-1);
  assert.equal(first.body.state, '1');
  assert.equal(first.body.attributes.sessions[0].state, 'waiting', '直接采用列表条目的 pendingPermissions 判待审批');
  // 心跳、健康订阅下的回退 tick 都不应逐会话刷新，也不新增轮询；完整 upsert 自身携带实时状态并立即生效。
  h.timers.fireInterval(HEARTBEAT_MS); h.timers.fireInterval(FALLBACK_TICK_MS); await tick();
  assert.deepEqual(fake.refreshes, [], '正常心跳/健康订阅无轮询式 refresh');
  assert.equal(fake.listCalls, 0, '健康订阅期间无轮询普通 list RPC');
  assert.equal(fake.subscribeCalls, 1, '健康订阅期间无重复订阅请求');
  fake.observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: a({ id: 'm', title: '审批中', status: 'running', pendingPermissions: [] }) } });
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '审批解除的完整 upsert 立即更新为运行中');
  h.reporter.stop();
});

test('R64-05 订阅断开而主机仍在线：fallback 对账直接采用完整列表新快照自动恢复并重建订阅，不停在旧的 running', async () => {
  const fake = daemonWithFullSnapshots();
  fake.listed.set('m', a({ id: 'm', title: '长任务', status: 'running' }));
  const h = reporterHarness(fake);
  await h.reporter.start(); await tick();
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running');
  assert.equal(fake.subscribeCalls, 1);
  const oldObserver = fake.observer;
  // 主机没下线，但这条目录订阅已断开；期间官方完整状态已变成待审批。
  fake.listed.set('m', a({ id: 'm', title: '长任务', status: 'running', pendingPermissions: [{ id: 'perm-2' }] }));
  oldObserver.error(new Error('subscription stream closed while host alive')); await tick();
  h.setNow(Date.parse('2026-12-23T00:00:50Z'));
  h.timers.fireInterval(FALLBACK_TICK_MS); await tick();
  assert.equal(fake.listCalls, 0, '重建订阅直接消费首快照，无需额外普通全量');
  assert.deepEqual(fake.refreshes, [], 'R107：恢复对账零逐会话 refresh');
  assert.equal(fake.subscribeCalls, 2, '自动重建订阅，不依赖人工操作或进程重启');
  const recovered = h.states().at(-1);
  assert.equal(recovered.body.attributes.sessions[0].state, 'waiting', '有待审批的完整列表新状态必须上岛');
  // 新订阅仍有效：审批解除经 upsert 立即恢复 running。
  fake.observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: a({ id: 'm', title: '长任务', status: 'running', pendingPermissions: [] }) } });
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running');
  h.reporter.stop();
});

test('R64-06 代报主机：远端 server_id/slug 由本机插件作为 writer 上报，远端完整快照同样经官方桶判定', async () => {
  const fake = daemonWithFullSnapshots();
  const remoteId = 'srv_RELAY_REMOTE_123';
  fake.listed.set('m', a({ id: 'm', title: '远端审批', status: 'running', pendingPermissions: [{ id: 'remote-perm' }] }));
  const h = reporterHarness(fake, { serverId: remoteId, reporterServerId: 'srv_WRITER_LOCAL', hostLabel: '家-pc' });
  await h.reporter.start(); await tick();
  assert.deepEqual(fake.refreshes, [], '代报与主流程一样直接采用完整列表条目');
  h.timers.fireTimeout(DEBOUNCE_MS); await tick();
  const body = h.states().at(-1).body;
  assert.ok(h.states().at(-1).url.endsWith(`/api/states/sensor.paseo_island_${hostSlug(remoteId)}`), '代报使用被代报主机官方 slug');
  assert.equal(body.attributes.server_id, remoteId);
  assert.equal(body.attributes.reporter, 'srv_WRITER_LOCAL');
  assert.equal(body.attributes.host_label, '家-pc');
  assert.equal(body.attributes.sessions[0].state, 'waiting');
  h.reporter.stop();
});
