import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, FALLBACK_TICK_MS, HEARTBEAT_MS } from '../server/reporter.ts';
import { fullSnapshot as complete } from './helpers/full-snapshot.mjs';

// R107（240-N）: Paseo 0.22.4 的 fetch_agents_response.entries 条目是完整
// AgentSnapshotPayload（必填 pendingPermissions 等），fullList 直接采用，绝不再逐会话 refresh。
const tick = async (rounds = 40) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
};
const T0 = '2026-12-25T08:00:00.000Z';
const T1 = '2026-12-25T08:00:10.000Z';
const T2 = '2026-12-25T08:00:20.000Z';
const T3 = '2026-12-25T08:00:30.000Z';
const NOW0 = Date.parse('2026-12-25T08:00:00Z');

// 旧 AgentListItemPayload 形态：只保留精简字段，故意没有 pendingPermissions/metadata。
const slim = (id, over = {}) => ({ id, title: id, status: 'running', labels: {}, updatedAt: T0, ...over });
const goal = (extra = {}) => ({ active: true, archivedAt: null, loop: { state: 'running' }, ...extra });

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
    fireInterval(ms) { for (const i of [...iv.values()]) if (i.ms === ms) i.fn(); },
    pendingDelays: () => [...to.values()].map((t) => t.ms).sort((a, b) => a - b),
    intervalDelays: () => [...iv.values()].map((i) => i.ms).sort((a, b) => a - b),
  };
}

/**
 * 真实 0.22.4 契约的假守护进程：agents.list 分页条目为 { agent: AgentSnapshotPayload, project }，
 * 且 agents.ref()/refresh() 真实存在。refreshImpl 可显式注入陈旧/抛错结果，用于证明 fullList
 * 不再读取它；refCalls 记录每一次逐会话刷新请求。
 */
function fakeDaemon(options = {}) {
  const f = {
    listAgents: [], entriesBuilder: null, listImpl: null, refreshImpl: null,
    listCalls: 0, listRequests: [], refCalls: [], subscribeCalls: 0, releaseCalls: 0,
    observer: null, deferred: [], deferNext: false, closed: 0, subscribeSeq: 0,
    response() {
      const entries = f.entriesBuilder ? f.entriesBuilder(f) : f.listAgents.map((agent) => ({ agent, project: null }));
      return { entries, pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
    },
    update(agent) { f.observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    remove(agentId) { f.observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
    snapshot(payload) { f.observer.snapshot({ ...(payload ?? f.response()), subscriptionId: `sub_r107_${f.subscribeSeq}` }); },
    resolveDeferred(index = 0, value) {
      const pending = f.deferred[index];
      assert.ok(pending, `deferred list #${index} exists`);
      pending.resolve(value ?? pending.captured);
    },
  };
  f.daemon = {
    api: { agents: {
      list: async (opts) => {
        if (opts?.subscribe) {
          f.subscribeCalls += 1;
          // R107-r2：对齐真实 @getpaseo/client@0.22.4 OwnedSubscriptions：返回首快照并在
          // subscribe(observer) 时同步回放同一完整快照。
          const result = f.response();
          const id = `sub_r107_${++f.subscribeSeq}`;
          let released = false;
          const subscription = {
            subscriptionId: id,
            subscribe(o) { f.observer = o; o.snapshot({ ...result, subscriptionId: id }); return () => {}; },
            async release() { if (released) return; released = true; f.releaseCalls += 1; },
          };
          return { ...result, subscriptionId: id, subscription };
        }
        f.listCalls += 1;
        f.listRequests.push(opts);
        if (f.listImpl) return f.listImpl(opts);
        if (f.deferNext) {
          f.deferNext = false;
          const captured = f.response();
          return await new Promise((resolve, reject) => f.deferred.push({ resolve, reject, captured }));
        }
        return f.response();
      },
      ...(options.withRef === false ? {} : { ref: (id) => ({ async refresh() {
        f.refCalls.push(id);
        if (f.refreshImpl) return f.refreshImpl(id);
        const found = f.listAgents.find((a) => a.id === id);
        return found ? { agent: found, project: null } : null;
      } }) }),
    } },
    close: async () => { f.closed += 1; },
  };
  return f;
}

function reporterHarness(fake, options = {}) {
  const timers = timersFake(); const calls = []; const logs = [];
  let nowMs = NOW0;
  const settings = {
    read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: options.hostLabel ?? '公司-pc', relayHosts: '' } }),
    subscribe: () => () => {},
  };
  const reporter = createReporter({
    settings, log: (m) => logs.push(m), connect: async () => fake.daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers, now: () => nowMs, readServerId: async () => options.serverId ?? 'srv_R107',
    ...(options.reporterServerId ? { reporterServerId: options.reporterServerId } : {}),
  });
  return {
    reporter, timers, calls, logs,
    states: () => calls.filter((c) => c.url.includes('/api/states/')),
    setNow: (v) => { nowMs = v; },
  };
}
const sessionStates = (body) => Object.fromEntries(body.attributes.sessions.map((s) => [s.id, s.state]));

test('R107-01 全量同步请求次数不随会话数增长：1/20/200 个完整条目均仅 1 次目录首快照 RPC、0 次逐会话 refresh', async () => {
  const observed = [];
  for (const n of [1, 20, 200]) {
    const fake = fakeDaemon();
    fake.listAgents = Array.from({ length: n }, (_, i) => complete(`s${String(i).padStart(3, '0')}`, { status: 'running' }));
    const h = reporterHarness(fake);
    await h.reporter.start();
    await tick();
    const directoryRequests = fake.subscribeCalls + fake.listCalls;
    observed.push({ sessions: n, directoryRequests, refreshCalls: fake.refCalls.length, totalSyncRequests: directoryRequests + fake.refCalls.length });
    h.timers.fireTimeout(DEBOUNCE_MS);
    await tick();
    assert.equal(h.states().at(-1)?.body.state, String(n), `${n} 个会话全部计入`);
    h.reporter.stop();
    await tick(4);
  }
  assert.deepEqual(
    observed,
    [1, 20, 200].map((n) => ({ sessions: n, directoryRequests: 1, refreshCalls: 0, totalSyncRequests: 1 })),
    '全量同步 RPC 数与会话数无关（旧实现会按会话数发起逐会话 refresh）',
  );
});

test('R107-02 完整列表条目直接采用：待审批、目标、运行、等待的上报结果与原完整快照口径一致', async () => {
  const fake = fakeDaemon();
  fake.listAgents = [
    complete('approval', { title: '待审批', status: 'running', pendingPermissions: [{ id: 'perm-1', name: 'run' }], updatedAt: T1 }),
    complete('goal-active', { title: '目标运行', status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { 'session-workbench-goal': goal() }, updatedAt: T1 }),
    complete('goal-paused', { title: '目标暂停', status: 'idle', requiresAttention: true, attentionReason: 'finished', metadata: { 'session-workbench-goal': goal({ paused: true }) }, updatedAt: T1 }),
    complete('running', { title: '运行中', status: 'running', updatedAt: T1 }),
    complete('waiting-on', { title: '等待子任务', status: 'idle', waitingOn: 2, updatedAt: T1 }),
    complete('background', { title: '等待后台', status: 'idle', backgroundWork: { count: 2, runningCount: 1 }, updatedAt: T1 }),
  ];
  // 故意让旧逐会话 refresh 返回陈旧 running：用旧实现会覆盖列表里的完整新快照并误报。
  fake.refreshImpl = (id) => ({ agent: complete(id, { status: 'running', updatedAt: T0 }), project: null });
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  assert.deepEqual(fake.refCalls, [], '完整条目直接采用，不调用 refresh');
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '6');
  assert.deepEqual(sessionStates(body), {
    approval: 'waiting',
    'goal-active': 'running',
    'goal-paused': 'completed',
    running: 'running',
    'waiting-on': 'running',
    background: 'running',
  }, '待审批/目标状态/运行/等待结果与完整快照口径一致');
  h.reporter.stop();
});

test('R107-03 列表与实时更新交错：在途较旧列表不得覆盖刚收到的较新待审批 upsert', async () => {
  const fake = fakeDaemon();
  fake.listAgents = [complete('m', { title: 'm', status: 'running', updatedAt: T1 })];
  fake.refreshImpl = () => ({ agent: complete('m', { title: 'm', status: 'running', updatedAt: T1 }), project: null });
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running');
  // 订阅回放的首快照含下一页游标：首页已同步处理，后续游标页请求在途且捕获较旧 running 快照。
  const staleFirst = {
    entries: [{ agent: complete('m', { title: 'm', status: 'running', updatedAt: T1 }), project: null }],
    pageInfo: { hasMore: true, nextCursor: 'cursor-interleave', prevCursor: null },
  };
  fake.deferNext = true;
  fake.snapshot(staleFirst);
  await tick(8);
  assert.equal(fake.deferred.length, 1, '分页续翻请求在途');
  // 在途期间订阅推送较新的待审批完整 upsert：应立即上报 waiting。
  fake.update(complete('m', { title: 'm', status: 'running', pendingPermissions: [{ id: 'perm-new' }], updatedAt: T2 }));
  await tick(12);
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '实时更新先到达并上报');
  // 较旧的后续页随后落地：必须被实时增量覆盖，不能回退成 running。
  fake.resolveDeferred();
  await tick();
  assert.deepEqual(fake.refCalls, [], '列表与更新交错期间同样零 refresh');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '较旧列表不得覆盖较新实时更新');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '后续心跳仍保持最新状态');
  h.reporter.stop();
});

test('R107-04 列表与实时删除交错：在途列表中的已删除会话不得被旧页复活', async () => {
  const fake = fakeDaemon();
  fake.listAgents = [
    complete('a', { title: 'a', status: 'running', updatedAt: T1 }),
    complete('b', { title: 'b', status: 'running', updatedAt: T1 }),
  ];
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1).body.state, '2');
  const staleFirst = {
    entries: [
      { agent: complete('a', { title: 'a', status: 'running', updatedAt: T1 }), project: null },
      { agent: complete('b', { title: 'b', status: 'running', updatedAt: T1 }), project: null },
    ],
    pageInfo: { hasMore: true, nextCursor: 'cursor-remove', prevCursor: null },
  };
  fake.deferNext = true;
  fake.snapshot(staleFirst);
  await tick(8);
  assert.equal(fake.deferred.length, 1);
  // 实时 remove(a) 先到：当前快照立即只剩 b。
  fake.remove('a');
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { b: 'running' }, '实时删除立即生效');
  // 仍包含 a、b 的较旧列表随后落地：a 必须保持删除，不能被旧页带回。
  fake.resolveDeferred();
  await tick();
  assert.deepEqual(fake.refCalls, []);
  assert.deepEqual(sessionStates(h.states().at(-1).body), { b: 'running' }, '旧列表不得复活已实时删除的会话');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { b: 'running' });
  h.reporter.stop();
});

test('R107-05 已归档/已关闭/已删除会话：完整列表直接对账，归档与 closed 不计入、删除会清除旧快照', async () => {
  const fake = fakeDaemon();
  fake.listAgents = [
    complete('live', { title: 'live', status: 'running', updatedAt: T1 }),
    complete('closed', { title: 'closed', status: 'closed', updatedAt: T1 }),
  ];
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(fake.refCalls, [], '归档/closed 也不需要逐会话读取');
  assert.equal(h.states().at(-1).body.state, '1');
  assert.deepEqual(sessionStates(h.states().at(-1).body), { live: 'running' }, 'closed 条目返回但不计入');
  // 真实 0.22.4 agents.list 未传 includeArchived：live 归档后直接从列表消失（归档条目不会返回），
  // closed 也不再返回；列表缺省即在全量替换时清除旧快照。
  fake.listAgents = [];
  fake.snapshot();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1).body.state, '0', '归档/删除条目从列表消失后旧快照被清除');
  assert.deepEqual(h.states().at(-1).body.attributes.sessions, []);
  assert.deepEqual(fake.refCalls, []);
  // 再验证混有活跃与稍后消失的会话：列表缺省即删除，只保留仍存在的会话。
  fake.listAgents = [
    complete('keep', { title: 'keep', status: 'idle', requiresAttention: true, attentionReason: 'finished', updatedAt: T2 }),
    complete('doomed', { title: 'doomed', status: 'running', updatedAt: T2 }),
  ];
  fake.snapshot();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { keep: 'completed', doomed: 'running' });
  fake.listAgents = [
    complete('keep', { title: 'keep', status: 'running', pendingPermissions: [{ id: 'perm-keep' }], updatedAt: T3 }),
  ];
  fake.snapshot();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(fake.refCalls, []);
  assert.equal(h.states().at(-1).body.state, '1');
  assert.deepEqual(sessionStates(h.states().at(-1).body), { keep: 'waiting' }, '已删除 doomed 被移除，keep 采用新完整快照');
  h.reporter.stop();
});

test('R107-06 初始列表契约失配（无 ref 旧替身形态）：明确记录 Full list failed，不静默采纳精简项、不误报；恢复后正常上报', async () => {
  const fake = fakeDaemon({ withRef: false });
  fake.entriesBuilder = () => [{ agent: slim('m', { status: 'running' }) }];
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('pendingPermissions')), `明确报错并指出字段契约: ${h.logs.join(' | ')}`);
  h.timers.fireTimeout(DEBOUNCE_MS);
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 0, '契约失配不得静默上报错误状态，也不发假 0');
  // 宿主恢复真实完整契约：同一实例下一次全量列表即可恢复并上报正确状态。
  fake.entriesBuilder = null;
  fake.listAgents = [complete('m', { status: 'running', pendingPermissions: [{ id: 'perm-fe' }], updatedAt: T1 })];
  fake.snapshot();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list recovered after 1 failure(s)')), '恢复有日志');
  assert.equal(h.states().at(-1).body.state, '1');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '恢复后按完整 pendingPermissions 上报待审批');
  h.reporter.stop();
});

test('R107-07 稳态契约失配：明确报错并保留上次正确状态，心跳继续上报不中断；随后恢复', async () => {
  const fake = fakeDaemon();
  fake.listAgents = [complete('m', { title: '审批中', status: 'running', pendingPermissions: [{ id: 'perm-old' }], updatedAt: T1 })];
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting');
  const postsBefore = h.states().length;
  // 下一次全量列表违约：返回旧精简 running（缺 pendingPermissions），较新 updatedAt。
  fake.listAgents = [slim('m', { status: 'running', updatedAt: T2 })];
  fake.snapshot();
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('pendingPermissions')), `明确报错: ${h.logs.join(' | ')}`);
  assert.deepEqual(fake.refCalls, [], '契约违约不退回逐会话 refresh');
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '契约失配不得静默覆盖为错误状态');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, postsBefore + 1, '心跳继续上报，不使整个上报停摆');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting', '心跳沿用最近一次正确快照');
  // 恢复完整契约：新状态生效且记录恢复。
  fake.listAgents = [complete('m', { title: '审批中', status: 'running', pendingPermissions: [], updatedAt: T3 })];
  fake.snapshot();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list recovered after 1 failure(s)')));
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'running', '恢复后采用新完整列表');
  h.reporter.stop();
});

test('R107-08 重连/订阅重建后的全量对账：直接采用完整列表新状态，零逐会话 refresh，新订阅继续驱动更新', async () => {
  const fake = fakeDaemon();
  fake.listAgents = [
    complete('m', { title: 'm', status: 'running', updatedAt: T1 }),
    complete('n', { title: 'n', status: 'running', updatedAt: T1 }),
  ];
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { m: 'running', n: 'running' });
  const oldObserver = fake.observer;
  assert.equal(fake.subscribeCalls, 1);
  assert.equal(fake.listCalls, 0, '启动仅消费订阅首快照，无额外非订阅全量');
  // 目录订阅断开；期间主机仍在线，完整状态已变化：m 待审批，n 已完成未读。
  fake.listAgents = [
    complete('m', { title: 'm', status: 'running', pendingPermissions: [{ id: 'perm-reconnect' }], updatedAt: T2 }),
    complete('n', { title: 'n', status: 'idle', requiresAttention: true, attentionReason: 'finished', updatedAt: T2 }),
  ];
  oldObserver.error(new Error('subscription stream closed while host alive'));
  await tick();
  assert.equal(fake.releaseCalls, 1, '断开的旧订阅被释放');
  // 退避 +1000ms（<5s 重订阅退避）：回退 tick 走一次普通分页全量对账恢复状态，但暂不重建订阅。
  h.setNow(NOW0 + 1000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(80);
  assert.equal(fake.listCalls, 1, '退避前回退 tick 仅新增一次普通完整列表 RPC');
  assert.equal(fake.subscribeCalls, 1, '重订阅退避未到不提前重建');
  assert.equal(fake.refCalls.length, 0, '重连对账同样零逐会话 refresh');
  assert.deepEqual(sessionStates(h.states().at(-1).body), { m: 'waiting', n: 'completed' }, '退避前回退对账立即恢复完整新状态');
  // 到重订阅退避时刻：重建订阅直接消费同步回放的完整首快照，不再叠加普通全量请求。
  h.setNow(NOW0 + 6000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(80);
  assert.equal(fake.subscribeCalls, 2, '到退避时刻自动重建目录订阅');
  assert.equal(fake.listCalls, 1, '重建订阅仅消费其首快照，不再多发普通全量');
  assert.notEqual(fake.observer, oldObserver);
  assert.deepEqual(sessionStates(h.states().at(-1).body), { m: 'waiting', n: 'completed' }, '重建后的完整快照与回退对账一致');
  // 新订阅仍有效：审批解除经完整 upsert 立即更新。
  fake.update(complete('m', { title: 'm', status: 'running', pendingPermissions: [], updatedAt: T3 }));
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(sessionStates(h.states().at(-1).body).m, 'running', '重建后的订阅继续接收实时更新');
  assert.deepEqual(fake.refCalls, []);
  h.reporter.stop();
});
