import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, FALLBACK_TICK_MS, HEARTBEAT_MS } from '../server/reporter.ts';
import { fullSnapshot, snapshotPage } from './helpers/full-snapshot.mjs';

// R113（240-IR-z1）：目录订阅交付首快照 ≠ 完整目录已校验提交。真实宿主会话数 >200 时首快照
// hasMore=true 需要续翻第 2 页；若第 2 页瞬时失败，旧实现已在 snapshot 回调与 await initial.task
// 之后无条件置 subHealthy=true，导致 45s 回退 tick 早退、firstListSucceeded 永远为 false
// （启动路径全部静默）或稳态重连后永不重新对账。以下回归先红后绿。
const tick = async (rounds = 80) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
};
const T1 = '2026-12-25T08:00:10.000Z';
const T2 = '2026-12-25T08:00:20.000Z';
const T3 = '2026-12-25T08:00:30.000Z';
const NOW0 = Date.parse('2026-12-25T08:00:00Z');
const PAGE_LIMIT = 200;
const CURSOR_PAGE_2 = 'r113-page-2';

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
 * 对齐真实 @getpaseo/client@0.22.4 的目录替身：
 * - list({subscribe}) 返回首快照，subscribe(observer) 同步回放同一快照；
 * - 非订阅无游标请求 = 回退 tick 的普通分页全量首拉，带 cursor 请求 = 续翻后续页；
 * - refresh 抛错并计数，任何路径都不允许退回逐会话 refresh。
 */
function directoryFake() {
  const f = {
    listAgents: [],
    handlers: { subscribe: null, list: null },
    listLog: [], subscribeCalls: 0, releaseCalls: 0, refCalls: [], closed: 0,
    observer: null, subscriptionSeq: 0,
    buildPage() { return snapshotPage(f.listAgents); },
    emitSnapshot(payload) {
      const replay = { ...(payload ?? f.buildPage()), subscriptionId: `sub_${f.subscriptionSeq}` };
      f.observer.snapshot(replay);
    },
    update(agent) { f.observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent } }); },
    remove(agentId) { f.observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
  };
  f.daemon = {
    api: { agents: {
      list: async (opts = {}) => {
        if (opts.subscribe) {
          f.subscribeCalls += 1;
          f.listLog.push({ kind: 'subscribe', limit: opts.page?.limit ?? null });
          const result = f.handlers.subscribe ? await f.handlers.subscribe(opts, f) : f.buildPage();
          const id = `sub_${++f.subscriptionSeq}`;
          let released = false;
          const sub = {
            subscriptionId: id,
            subscribe(o) {
              f.observer = o;
              // 真实 OwnedSubscription.subscribe(observer) 同步回放缓存的完整首快照。
              o.snapshot({ ...result, subscriptionId: id });
              return () => {};
            },
            async release() { if (released) return; released = true; f.releaseCalls += 1; },
          };
          return { ...result, subscriptionId: id, subscription: sub };
        }
        const cursor = opts.page?.cursor;
        f.listLog.push({ kind: cursor ? 'page' : 'list', cursor: cursor ?? null, limit: opts.page?.limit ?? null });
        if (f.handlers.list) return await f.handlers.list(opts, f);
        return f.buildPage();
      },
      ref: (id) => ({ async refresh() {
        f.refCalls.push(id);
        throw new Error('legacy per-session refresh must not be called');
      } }),
    } },
    close: async () => { f.closed += 1; },
  };
  return f;
}

function reporterHarness(fake) {
  const timers = timersFake(); const calls = []; const logs = [];
  let nowMs = NOW0;
  const settings = {
    read: async () => ({ status: 'ready', revision: 'r1', values: { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: '公司-pc', relayHosts: '' } }),
    subscribe: () => () => {},
  };
  const reporter = createReporter({
    settings, log: (m) => logs.push(m), connect: async () => fake.daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    timers, now: () => nowMs, readServerId: async () => 'srv_R113',
  });
  return {
    reporter, timers, calls, logs,
    states: () => calls.filter((c) => c.url.includes('/api/states/')),
    events: () => calls.filter((c) => c.url.includes('/api/events/')),
    setNow: (v) => { nowMs = v; },
  };
}
const sessionStates = (body) => Object.fromEntries(body.attributes.sessions.map((s) => [s.id, s.state]));
const bulk = (count, prefix = 's') => Array.from({ length: count }, (_, i) => (
  fullSnapshot(`${prefix}${String(i).padStart(3, '0')}`, { title: `S${i}`, status: 'running', updatedAt: T1 })
));
const page1Of = (agents) => snapshotPage(agents.slice(0, PAGE_LIMIT), { hasMore: true, nextCursor: CURSOR_PAGE_2, prevCursor: null, totalCount: agents.length });
const page2Of = (agents) => snapshotPage(agents.slice(PAGE_LIMIT), { hasMore: false, nextCursor: null, prevCursor: 'r113-page-1', totalCount: agents.length });

test('R113-01 初次启动多页首快照第2页瞬时失败：不假置健康且不绕过首拉门控，保留订阅监听；端点恢复后回退 tick 普通全量对账恢复上报，真实待审批 upsert 立即触发告警', async () => {
  const fake = directoryFake();
  fake.listAgents = bulk(201);
  let page2Down = true;
  fake.handlers.subscribe = () => page1Of(fake.listAgents);
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return page1Of(fake.listAgents);
    if (cursor === CURSOR_PAGE_2) {
      if (page2Down) throw new Error('transient page-2 failure');
      return page2Of(fake.listAgents);
    }
    throw new Error(`unexpected cursor ${cursor}`);
  };
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();

  // 首快照首页 200 条已到达但第 2 页瞬时失败：整轮 fail-closed，不提交半截 200 条。
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
  ], '启动仅消费订阅首快照并续翻一次失败的第 2 页');
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('transient page-2 failure')),
    `第 2 页瞬时失败必须显式记录 Full list failed: ${h.logs.join(' | ')}`,
  );
  assert.equal(h.states().length, 0, '首轮未完整提交，不得上报截断的 200/201 或假 0');
  assert.equal(fake.subscribeCalls, 1);
  assert.equal(fake.releaseCalls, 0, '续翻失败必须保留已建立的订阅监听，不得拆除');
  const observerBefore = fake.observer;

  // 未到回退 tick 前：心跳/去抖不得绕过 firstListSucceeded 门控发半截快照。
  h.timers.fireInterval(HEARTBEAT_MS);
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().length, 0, '心跳与去抖在首次完整提交前全部保持静默');
  assert.equal(fake.listLog.filter((e) => e.kind === 'list').length, 0, '回退 tick 之前不额外发起普通全量');

  // 端点恢复：推进 45s 回退 tick，subHealthy 仍为 false 必须执行普通分页全量对账。
  page2Down = false;
  h.setNow(NOW0 + FALLBACK_TICK_MS);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(200);
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
    { kind: 'list', cursor: null, limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
  ], '回退 tick 以普通分页全量（无 cursor 首拉 + 第 2 页续翻）完整对账，不重建订阅');
  assert.ok(h.logs.some((m) => m.includes('Full list recovered after 1 failure(s)')), `完整提交后记录恢复日志: ${h.logs.join(' | ')}`);
  assert.equal(fake.subscribeCalls, 1, '未发生重建，复用原订阅实例');
  assert.equal(fake.releaseCalls, 0, '原订阅未被释放');
  assert.equal(fake.observer, observerBefore, '监听句柄仍为原订阅实例');
  assert.deepEqual(fake.refCalls, [], '零逐会话 refresh');

  // 普通去抖后自动恢复上报完整 201 条；启动首个快照不补发历史转换。
  assert.equal(h.states().length, 0, '恢复提交后按普通去抖节奏上报，不抢跑');
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  const boot = h.states().at(-1)?.body;
  assert.equal(boot?.state, '201', '首次完整对账后上报真实 201 条（不是半截 200/假 0）');
  assert.equal(boot.attributes.sessions.length, 201);
  assert.ok(Object.values(sessionStates(boot)).every((s) => s === 'running'));
  assert.equal(boot.attributes.alert_token, '', '启动首个快照不补发历史转换');

  // 注入真实待审批 upsert（经保留的订阅监听）：立即携带非空 alert_token 原子触发告警。
  fake.update(fullSnapshot('s042', {
    title: '待审批-r113',
    status: 'running',
    pendingPermissions: [{ id: 'perm-r113', provider: 'dsh', name: 'run', kind: 'tool' }],
    updatedAt: T2,
  }));
  await tick();
  assert.equal(h.states().length, 2, '真实待审批 upsert 立即触发告警快照（无 60s 等待）');
  const alert = h.states().at(-1).body;
  assert.equal(alert.state, '201');
  assert.notEqual(alert.attributes.alert_token, '', '告警令牌非空并随快照原子送达');
  assert.equal(alert.attributes.sessions.find((s) => s.id === 's042').state, 'waiting');
  assert.equal(h.events().length, 0, '仍为单请求原子告警，无独立 transition 事件');
  assert.equal(fake.subscribeCalls, 1, '全程复用已建立订阅');
  assert.equal(fake.releaseCalls, 0);
  assert.deepEqual(fake.refCalls, []);
  await h.reporter.stop();
});

test('R113-02 稳态静默重连多页第2页续翻失败：不假置健康且不提交半截快照，回退 tick 普通全量对账恢复最新 202 条并触发待审批告警，恢复后 tick 不再重复全量', async () => {
  const fake = directoryFake();
  let page2Down = false;
  fake.handlers.subscribe = () => page1Of(fake.listAgents);
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return page1Of(fake.listAgents);
    if (cursor === CURSOR_PAGE_2) {
      if (page2Down) throw new Error('transient page-2 failure');
      return page2Of(fake.listAgents);
    }
    throw new Error(`unexpected cursor ${cursor}`);
  };
  fake.listAgents = bulk(201);
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  const boot = h.states().at(-1)?.body;
  assert.equal(boot?.state, '201', '前置稳态：两页首快照完整提交并上报 201 条');
  assert.deepEqual(sessionStates(boot), Object.fromEntries(bulk(201).map((a) => [a.id, 'running'])));
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
  ], '前置稳态仅订阅首快照 + 1 次续翻，无普通全量');
  const observerBefore = fake.observer;
  const postsBefore = h.states().length;

  // 静默重连：宿主目录增长为 202 条且 s000 进入待审批；SDK 静默重放首页（hasMore=true）。
  fake.listAgents = [
    fullSnapshot('s000', {
      title: '审批中-r113',
      status: 'running',
      pendingPermissions: [{ id: 'perm-silent-reconnect', provider: 'dsh', name: 'run', kind: 'tool' }],
      updatedAt: T2,
    }),
    ...bulk(202, 's').slice(1).map((agent, index) => ({ ...agent, id: `s${String(index + 1).padStart(3, '0')}`, title: `S${index + 1}`, updatedAt: T2 })),
  ];
  assert.equal(fake.listAgents.length, 202);
  page2Down = true;
  fake.emitSnapshot(page1Of(fake.listAgents));
  await tick(120);

  // 第 2 页续翻失败：整轮不提交；不得提前置健康，也不得把半截/旧状态当成新快照上报。
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('transient page-2 failure')),
    `稳态重连续翻失败必须显式记录 Full list failed: ${h.logs.join(' | ')}`,
  );
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
  ], '重放首页只续翻失败的 1 次第 2 页，无额外普通全量');
  assert.equal(h.states().length, postsBefore, '失败回放不提交半截快照、不误发通知');
  assert.equal(fake.releaseCalls, 0, '续翻失败保留原订阅监听');

  // 端点恢复：45s 回退 tick 必须执行普通分页全量对账（旧实现 subHealthy 被假置 true 会早退）。
  page2Down = false;
  h.setNow(NOW0 + FALLBACK_TICK_MS);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(220);
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
    { kind: 'list', cursor: null, limit: PAGE_LIMIT },
    { kind: 'page', cursor: CURSOR_PAGE_2, limit: PAGE_LIMIT },
  ], '回退 tick 以普通分页全量完整对账 202 条（不重建订阅）');
  assert.ok(h.logs.some((m) => m.includes('Full list recovered after 1 failure(s)')), `完整提交后记录恢复日志: ${h.logs.join(' | ')}`);
  assert.equal(fake.subscribeCalls, 1, '稳态重连失败不需要重建订阅');
  assert.equal(fake.releaseCalls, 0);
  assert.equal(fake.observer, observerBefore, '保留的订阅实例继续接收增量');
  assert.deepEqual(fake.refCalls, [], '零逐会话 refresh');

  // 完整提交后状态立即推进：202 条、s000 待审批触发真实告警（alert_token 非空），其余为运行中。
  assert.equal(h.states().length, postsBefore + 1, '恢复对账立即触发真实待审批告警一次');
  const recovered = h.states().at(-1).body;
  assert.equal(recovered.state, '202', '恢复后上报最新完整 202 条，不停留在旧 201 条');
  const statesById = sessionStates(recovered);
  assert.equal(statesById.s000, 'waiting', '真实待审批状态生效');
  assert.equal(statesById.s201, 'running', '第 2 页新增会话计入');
  assert.equal(Object.keys(statesById).length, 202);
  assert.notEqual(recovered.attributes.alert_token, '', '真实待审批转换携带非空告警令牌');
  assert.equal(h.events().length, 0, '仍为单请求原子告警');

  // 恢复健康后的下一轮 45s tick 早退：不再重复普通全量，订阅仍为同一实例。
  h.setNow(NOW0 + 2 * FALLBACK_TICK_MS);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(160);
  assert.equal(fake.listLog.filter((e) => e.kind === 'list').length, 1, '健康恢复后回退 tick 不再重复普通分页全量');
  assert.equal(fake.subscribeCalls, 1);
  assert.equal(fake.releaseCalls, 0);
  assert.equal(h.states().length, postsBefore + 1, '无新变化不额外上报');

  // 保留的订阅继续驱动实时更新：审批解除后回到 running。
  fake.update(fullSnapshot('s000', { title: '审批已解除', status: 'running', pendingPermissions: [], updatedAt: T3 }));
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1).body.attributes.sessions.find((s) => s.id === 's000').state, 'running', '恢复后订阅继续驱动实时状态');
  assert.equal(fake.subscribeCalls, 1);
  assert.deepEqual(fake.refCalls, []);
  await h.reporter.stop();
});

test('R113-03 被更新一代 superseded 的在途快照同步不得抢先置健康或覆盖最新提交，健康由最新完整提交决定', async () => {
  const fake = directoryFake();
  fake.listAgents = [fullSnapshot('a', { title: 'a', status: 'running', updatedAt: T1 })];
  let resolvePage2 = null;
  const page2Pending = new Promise((resolve) => { resolvePage2 = resolve; });
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return fake.buildPage();
    if (cursor === 'r113-supersede-2') return page2Pending;
    throw new Error(`unexpected cursor ${cursor}`);
  };
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1)?.body.state, '1', '前置稳态：a running 已上报');
  assert.equal(fake.listLog.filter((e) => e.kind === 'list').length, 0, '前置稳态无普通全量');
  const postsBefore = h.states().length;

  // 宿主最新状态：a 待审批 + 新会话 b。静默重连旧快照首页只含过期的 a running 且 hasMore=true，
  // 第 2 页续翻请求被挂起（在途）。旧实现已在 snapshot 回调把 subHealthy 置 true。
  fake.listAgents = [
    fullSnapshot('a', { title: 'a', status: 'running', pendingPermissions: [{ id: 'perm-supersede' }], updatedAt: T2 }),
    fullSnapshot('b', { title: 'b', status: 'running', updatedAt: T2 }),
  ];
  const staleFirst = snapshotPage([fullSnapshot('a', { title: 'a', status: 'running', updatedAt: T1 })], { hasMore: true, nextCursor: 'r113-supersede-2' });
  fake.emitSnapshot(staleFirst);
  await tick(60);
  assert.deepEqual(fake.listLog.at(-1), { kind: 'page', cursor: 'r113-supersede-2', limit: PAGE_LIMIT }, '旧快照第 2 页续翻在途');

  // 45s 回退 tick：未提交的快照同步不得让 subHealthy 假为 true，普通全量必须执行并完整提交最新状态。
  h.setNow(NOW0 + FALLBACK_TICK_MS);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(200);
  assert.equal(fake.listLog.filter((e) => e.kind === 'list').length, 1, '在途快照未提交前回退 tick 执行普通分页全量对账');
  assert.equal(h.states().length, postsBefore + 1, '最新普通全量提交后立即上报真实待审批告警');
  const newest = h.states().at(-1).body;
  assert.equal(newest.state, '2');
  assert.deepEqual(sessionStates(newest), { a: 'waiting', b: 'running' });
  assert.notEqual(newest.attributes.alert_token, '', '最新提交触发真实待审批告警');

  // 较旧在途快照的第 2 页现在才落地：已被更新一代 superseded，不得提交旧页、不得覆盖最新状态、不得改写健康。
  resolvePage2(snapshotPage([], { hasMore: false }));
  await tick(200);
  assert.equal(h.states().length, postsBefore + 1, '被 superseded 的旧同步不产生迟到快照或告警');
  const afterStale = h.states().at(-1).body;
  assert.equal(afterStale.state, '2', '旧页不得把最新 2 条覆盖回过期 1 条');
  assert.deepEqual(sessionStates(afterStale), { a: 'waiting', b: 'running' }, '旧页不得把待审批回退成 running');
  assert.equal(fake.listLog.filter((e) => e.kind === 'list').length, 1);

  // 健康已由最新完整提交恢复：下一轮 tick 早退，不再重复全量；同一订阅仍活跃。
  h.setNow(NOW0 + 2 * FALLBACK_TICK_MS);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(160);
  assert.equal(fake.listLog.filter((e) => e.kind === 'list').length, 1, '健康恢复后回退 tick 不再重复普通全量');
  assert.equal(h.states().length, postsBefore + 1);
  assert.equal(fake.subscribeCalls, 1);
  assert.equal(fake.releaseCalls, 0);
  assert.deepEqual(fake.refCalls, [], '零逐会话 refresh');
  await h.reporter.stop();
});
