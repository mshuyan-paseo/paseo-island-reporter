import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, DEBOUNCE_MS, FALLBACK_TICK_MS, HEARTBEAT_MS } from '../server/reporter.ts';
import { fullSnapshot, snapshotPage } from './helpers/full-snapshot.mjs';

// 240-N-r2 / R107：收紧完整快照结构校验、强制 {agent} 包装、分页 fail-closed 与真实订阅语义。
const tick = async (rounds = 60) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
};
const T1 = '2026-12-25T08:00:10.000Z';
const T2 = '2026-12-25T08:00:20.000Z';
const T3 = '2026-12-25T08:00:30.000Z';
const NOW0 = Date.parse('2026-12-25T08:00:00Z');
const MAX_PAGES = 50;
const PAGE_LIMIT = 200;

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
 * - list({subscribe}) 返回完整首快照，subscribe(observer) 同步回放同一快照（同 OwnedSubscriptions）；
 * - 非订阅游标请求用于续翻后续页；
 * - 默认 refresh 抛错，暴露旧实现逐会话 refresh 的退化路径（新实现不应调用）。
 */
function directoryFake(options = {}) {
  const f = {
    listAgents: [],
    handlers: { subscribe: null, list: null },
    listLog: [], subscribeCalls: 0, releaseCalls: 0, refCalls: [], closed: 0,
    observer: null, subscriptionSeq: 0,
    refreshImpl: options.refreshImpl ?? (() => { throw new Error('legacy per-session refresh must not be called'); }),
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
              // 真实 SDK：subscribe(observer) 立即同步回放缓冲的首快照。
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
        return f.refreshImpl(id, f);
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
    timers, now: () => nowMs, readServerId: async () => 'srv_R107_R2',
  });
  return {
    reporter, timers, calls, logs,
    states: () => calls.filter((c) => c.url.includes('/api/states/')),
    setNow: (v) => { nowMs = v; },
  };
}
const sessionStates = (body) => Object.fromEntries(body.attributes.sessions.map((s) => [s.id, s.state]));
const waitingGood = () => fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [{ id: 'perm-old' }], updatedAt: T1 });

async function startWaitingSteady(fake) {
  fake.listAgents = [waitingGood()];
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.equal(h.states().at(-1)?.body.attributes.sessions[0].state, 'waiting', '前置稳态：待审批正常上报');
  return h;
}

// --- 必修-1：核心必填字段、合法状态枚举与强制 {agent} 包装 ---------------------------------

async function assertFieldViolation(label, makeBad) {
  const fake = directoryFake();
  const h = await startWaitingSteady(fake);
  const postsBefore = h.states().length;
  fake.listAgents = [makeBad()];
  fake.emitSnapshot();
  await tick();
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('pendingPermissions')),
    `${label}: 必须明确记录契约错误，实际日志: ${h.logs.join(' | ')}`,
  );
  assert.deepEqual(fake.refCalls, [], '不退回逐会话 refresh');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, postsBefore + 1, '心跳继续上报');
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1');
  assert.deepEqual(sessionStates(body), { m: 'waiting' }, `${label}: 旧快照未被非法条目覆盖`);
  h.reporter.stop();
}

test('R2-01 必填结构违约（缺 status）：提交前显式 Full list failed，保留旧快照且心跳不误报不中断', async () => {
  await assertFieldViolation('缺 status', () => { const a = waitingGood(); a.status = 'running'; a.pendingPermissions = [{ id: 'p' }]; delete a.status; return a; });
});
test('R2-01 必填结构违约（非法 status 枚举值）：提交前显式 Full list failed，保留旧快照且心跳不误报不中断', async () => {
  await assertFieldViolation('非法 status 枚举值', () => fullSnapshot('m', { title: '审批中', status: 'archived', pendingPermissions: [{ id: 'p' }], updatedAt: T2 }));
});
test('R2-01 必填结构违约（缺 updatedAt）：提交前显式 Full list failed，保留旧快照且心跳不误报不中断', async () => {
  await assertFieldViolation('缺 updatedAt', () => { const a = waitingGood(); delete a.updatedAt; return a; });
});
test('R2-01 必填结构违约（空 updatedAt）：提交前显式 Full list failed，保留旧快照且心跳不误报不中断', async () => {
  await assertFieldViolation('空 updatedAt', () => fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [{ id: 'p' }], updatedAt: '' }));
});
test('R2-01 必填结构违约（空 id）：提交前显式 Full list failed，保留旧快照且心跳不误报不中断', async () => {
  await assertFieldViolation('空 id', () => fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [{ id: 'p' }], updatedAt: T2, id: '' }));
});
test('R2-01 必填结构违约（缺 pendingPermissions）：提交前显式 Full list failed，保留旧快照且心跳不误报不中断', async () => {
  await assertFieldViolation('缺 pendingPermissions', () => { const a = waitingGood(); a.status = 'running'; delete a.pendingPermissions; return a; });
});

test('R2-02 强制 {agent} 包装：无包装的顶层完整快照被拒绝且不误报，恢复包装后正常上报', async () => {
  const fake = directoryFake();
  const raw = waitingGood();
  const rawPage = () => ({ entries: [raw], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } });
  fake.handlers.subscribe = () => rawPage();
  fake.handlers.list = () => rawPage();
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && /agent/i.test(m)),
    `无 .agent 包装必须显式失败: ${h.logs.join(' | ')}`,
  );
  h.timers.fireTimeout(DEBOUNCE_MS);
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, 0, '不得采纳无包装条目，也不得发假 0');
  // 宿主恢复真实 {agent, project} 包装后，同一实例下一次快照投递即可恢复。
  delete fake.handlers.subscribe;
  delete fake.handlers.list;
  fake.listAgents = [waitingGood()];
  fake.emitSnapshot();
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list recovered after 1 failure(s)')), '恢复日志');
  assert.equal(h.states().at(-1).body.attributes.sessions[0].state, 'waiting');
  h.reporter.stop();
});

// --- 必修-2：分页完整性 fail-closed 与 MAX_PAGES 上限 -------------------------------------

test('R2-03 201 条跨两页：订阅首快照 + 单次游标续翻按序完整收集 201 条，无重复全量拉取', async () => {
  const fake = directoryFake();
  const all = Array.from({ length: 201 }, (_, i) => fullSnapshot(`s${String(i).padStart(3, '0')}`, { title: `S${i}`, status: 'running', updatedAt: T1 }));
  const firstPage = { entries: all.slice(0, PAGE_LIMIT).map((agent) => ({ agent, project: null })), pageInfo: { hasMore: true, nextCursor: 'cursor-page-2', prevCursor: null, totalCount: 201 } };
  const secondPage = { entries: all.slice(PAGE_LIMIT).map((agent) => ({ agent, project: null })), pageInfo: { hasMore: false, nextCursor: null, prevCursor: 'cursor-page-1', totalCount: 201 } };
  fake.handlers.subscribe = () => firstPage;
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return firstPage;
    if (cursor === 'cursor-page-2') return secondPage;
    throw new Error(`unexpected cursor ${cursor}`);
  };
  const h = reporterHarness(fake);
  await h.reporter.start();
  await tick();
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: 'cursor-page-2', limit: PAGE_LIMIT },
  ], '启动仅消费订阅首快照并续翻一次，不重复拉首轮');
  assert.deepEqual(fake.refCalls, [], '零逐会话 refresh');
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '201');
  assert.deepEqual(body.attributes.sessions.map((s) => s.id), all.map((a) => a.id), '两页 201 条按顺序完整落库，不截断为首页');
  h.reporter.stop();
});

test('R2-04 第二页抛错：整轮 fail-closed，保留旧快照（不提交首页半成品），后续心跳仍上报旧值', async () => {
  const fake = directoryFake();
  const h = await startWaitingSteady(fake);
  const postsBefore = h.states().length;
  const changed = fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [], updatedAt: T2 });
  const partialNew = fullSnapshot('partial-new', { title: '半成品', status: 'running', updatedAt: T2 });
  const firstPage = snapshotPage([changed, partialNew], { hasMore: true, nextCursor: 'cursor-boom' });
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return firstPage;
    if (cursor === 'cursor-boom') throw new Error('page two exploded');
    throw new Error(`unexpected cursor ${cursor}`);
  };
  fake.emitSnapshot(firstPage);
  await tick();
  assert.ok(h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('page two exploded')), `明确 Full list failed: ${h.logs.join(' | ')}`);
  assert.deepEqual(fake.listLog, [
    { kind: 'subscribe', limit: PAGE_LIMIT },
    { kind: 'page', cursor: 'cursor-boom', limit: PAGE_LIMIT },
  ], '只发起订阅首快照与失败的第二页，不重复首轮');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, postsBefore + 1);
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1', '首页半成品不得落库');
  assert.deepEqual(sessionStates(body), { m: 'waiting' });
  h.reporter.stop();
});

test('R2-05 hasMore=true 但 nextCursor 为空/null：显式拒绝截断结果，保留旧快照', async () => {
  const fake = directoryFake();
  const h = await startWaitingSteady(fake);
  const changed = fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [], updatedAt: T2 });
  const brokenPage = snapshotPage([changed], { hasMore: true, nextCursor: null });
  fake.handlers.list = () => brokenPage;
  fake.emitSnapshot(brokenPage);
  await tick();
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('nextCursor')),
    `必须记录分页契约错误: ${h.logs.join(' | ')}`,
  );
  assert.deepEqual(fake.refCalls, []);
  h.timers.fireTimeout(DEBOUNCE_MS);
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1');
  assert.deepEqual(sessionStates(body), { m: 'waiting' }, 'hasMore=true 无后继游标不得把截断页当完整结果提交');
  h.reporter.stop();
});

test('R2-06 游标回环（hasMore 指向已见游标）：显式拒绝，保留旧快照', async () => {
  const fake = directoryFake();
  const h = await startWaitingSteady(fake);
  const changed = fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [], updatedAt: T2 });
  const p1 = snapshotPage([changed], { hasMore: true, nextCursor: 'loop-cursor' });
  const p2 = snapshotPage([changed], { hasMore: true, nextCursor: 'loop-cursor' });
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return p1;
    if (cursor === 'loop-cursor') return p2;
    throw new Error(`unexpected cursor ${cursor}`);
  };
  fake.emitSnapshot(p1);
  await tick();
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && /cursor|游标/i.test(m)),
    `必须记录游标回环错误: ${h.logs.join(' | ')}`,
  );
  h.timers.fireTimeout(DEBOUNCE_MS);
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1');
  assert.deepEqual(sessionStates(body), { m: 'waiting' }, '游标回环不得提交两页拼出的截断结果');
  h.reporter.stop();
});

test('R2-07 已达 MAX_PAGES=50 仍 hasMore=true：显式拒绝，绝不清空提交截断的 50 页结果', async () => {
  const fake = directoryFake();
  const h = await startWaitingSteady(fake);
  const changed = fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [], updatedAt: T2 });
  const firstPage = snapshotPage([changed], { hasMore: true, nextCursor: 'c1' });
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return firstPage;
    const m = /^c(\d+)$/.exec(cursor);
    if (!m) throw new Error(`unexpected cursor ${cursor}`);
    const n = Number(m[1]);
    return snapshotPage([fullSnapshot(`bulk-${n}`, { status: 'running', updatedAt: T2 })], { hasMore: true, nextCursor: `c${n + 1}` });
  };
  fake.emitSnapshot(firstPage);
  await tick(240);
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('MAX_PAGES')),
    `达到上限仍 hasMore 必须报错: ${h.logs.join(' | ')}`,
  );
  assert.deepEqual(fake.refCalls, []);
  const pageCalls = fake.listLog.filter((e) => e.kind === 'page').map((e) => e.cursor);
  assert.equal(pageCalls.length, MAX_PAGES - 1, '最多请求 MAX_PAGES-1 个后续游标页，检测到上限仍 hasMore 即拒绝');
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1', '旧快照保留，不得提交 50 页截断结果');
  assert.deepEqual(sessionStates(body), { m: 'waiting' });
  h.reporter.stop();
});

// --- 240-N-r3：r2 重构引入的两处必修缺陷回归 ------------------------------------------------

test('R3-01 多页首快照在途 error：不得被写回 subHealthy=true；退避前回退 tick 仍普通全量，到点重建订阅并恢复实时更新', async () => {
  const fake = directoryFake();
  const runningA = fullSnapshot('a', { title: 'a', status: 'running', updatedAt: T1 });
  fake.listAgents = [runningA];
  let resolvePage2;
  const page2Pending = new Promise((resolve) => { resolvePage2 = resolve; });
  fake.handlers.subscribe = () => {
    if (fake.subscribeCalls === 1) {
      return {
        entries: [{ agent: runningA, project: null }],
        pageInfo: { hasMore: true, nextCursor: 'r3-page-2', prevCursor: null },
      };
    }
    return snapshotPage(fake.listAgents);
  };
  fake.handlers.list = (opts) => {
    const cursor = opts.page?.cursor;
    if (!cursor) return snapshotPage(fake.listAgents);
    if (cursor === 'r3-page-2') return page2Pending;
    throw new Error(`unexpected cursor ${cursor}`);
  };
  const h = reporterHarness(fake);
  const plainFullListCalls = () => fake.listLog.filter((e) => e.kind === 'list').length;
  const continuationPageCalls = () => fake.listLog.filter((e) => e.kind === 'page').length;
  const starting = h.reporter.start();
  await tick(20);
  assert.equal(fake.subscribeCalls, 1);
  assert.equal(continuationPageCalls(), 1, '首快照 hasMore=true，第二页请求在途');
  assert.equal(plainFullListCalls(), 0, '多页首快照在途期间无额外普通全量首拉');
  const oldObserver = fake.observer;
  oldObserver.error(new Error('subscription error while initial multi-page sync pending'));
  await tick();
  assert.equal(fake.releaseCalls, 1, 'error 回调释放当前订阅');
  // 主机状态在错误后已变化：a 进入待审批。恢复在途第二页（空末页）后完成启动。
  fake.listAgents = [fullSnapshot('a', { title: 'a', status: 'running', pendingPermissions: [{ id: 'perm-r3' }], updatedAt: T2 })];
  resolvePage2(snapshotPage([]));
  await starting;
  await tick();
  // error 已清空 subscription，attemptConnect 收尾可立即以普通分页全量兜底一次；关键是之后仍保持不健康。
  assert.equal(plainFullListCalls(), 1, '启动收尾仅一次普通全量兜底（因订阅已在途丢失）');
  assert.equal(continuationPageCalls(), 1, '首轮仅一次游标续翻');

  // r3 缺陷：此时 subHealthy 被错误写回 true，下一 tick 在顶部静默短路；修复后应走普通全量对账。
  h.setNow(NOW0 + 1000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(80);
  assert.equal(plainFullListCalls(), 2, 'error 后 subHealthy=false，退避前回退 tick 必须再次普通分页全量对账');
  assert.equal(fake.subscribeCalls, 1, '未到重订阅退避时刻不得提前重建');
  assert.equal(fake.refCalls.length, 0, '零逐会话 refresh');
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { a: 'waiting' }, '回退普通全量恢复主机待审批新状态');

  // 到重订阅退避时刻（error 时 nextResubAt=NOW0+5000）：自动重建订阅并恢复实时更新。
  h.setNow(NOW0 + 6000);
  h.timers.fireInterval(FALLBACK_TICK_MS);
  await tick(80);
  assert.equal(fake.subscribeCalls, 2, '退避到点自动重建目录订阅');
  assert.equal(plainFullListCalls(), 2, '重建仅消费同步回放首快照，不再叠加普通全量');
  assert.equal(continuationPageCalls(), 1, '重建首快照单页完成，无多余续翻');
  assert.notEqual(fake.observer, oldObserver, '新订阅 observer 已生效');
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { a: 'waiting' }, '重建后状态保持一致');
  fake.update(fullSnapshot('a', { title: 'a', status: 'running', pendingPermissions: [], updatedAt: T3 }));
  await tick();
  h.timers.fireTimeout(DEBOUNCE_MS);
  await tick();
  assert.deepEqual(sessionStates(h.states().at(-1).body), { a: 'running' }, '重建后的订阅继续驱动实时更新');
  h.reporter.stop();
});

async function assertMalformedPageInfo(label, pageInfo, includePageInfo = true) {
  const fake = directoryFake();
  const h = await startWaitingSteady(fake);
  const postsBefore = h.states().length;
  const changed = fullSnapshot('m', { title: '审批中', status: 'running', pendingPermissions: [], updatedAt: T2 });
  const badPage = { entries: [{ agent: changed, project: null }] };
  if (includePageInfo) badPage.pageInfo = pageInfo;
  fake.emitSnapshot(badPage);
  await tick();
  assert.ok(
    h.logs.some((m) => m.includes('Full list failed (x1)') && m.includes('pageInfo')),
    `${label}: 必须记录 pageInfo 契约错误并走 Full list failed，实际日志: ${h.logs.join(' | ')}`,
  );
  assert.deepEqual(fake.refCalls, [], '不退回逐会话 refresh');
  h.timers.fireTimeout(DEBOUNCE_MS);
  h.timers.fireInterval(HEARTBEAT_MS);
  await tick();
  assert.equal(h.states().length, postsBefore + 1, '心跳继续上报一次');
  const body = h.states().at(-1).body;
  assert.equal(body.state, '1', `${label}: 不得清空提交半截列表或发假计数`);
  assert.deepEqual(sessionStates(body), { m: 'waiting' }, `${label}: 旧快照保留`);
  h.reporter.stop();
}

test('R3-02 pageInfo 缺失：显式 Full list failed，保留旧快照不发假计数', async () => {
  await assertMalformedPageInfo('pageInfo 缺失', undefined, false);
});
test('R3-02 pageInfo 为 null：显式 Full list failed，保留旧快照不发假计数', async () => {
  await assertMalformedPageInfo('pageInfo null', null);
});
test('R3-02 pageInfo.hasMore 缺失：显式 Full list failed，保留旧快照不发假计数', async () => {
  await assertMalformedPageInfo('hasMore 缺失', {});
});
test('R3-02 pageInfo.hasMore 为 null：显式 Full list failed，保留旧快照不发假计数', async () => {
  await assertMalformedPageInfo('hasMore null', { hasMore: null, nextCursor: null });
});
test('R3-02 pageInfo.hasMore 为非布尔字符串：显式 Full list failed，保留旧快照不发假计数', async () => {
  await assertMalformedPageInfo('hasMore 字符串', { hasMore: 'false', nextCursor: null });
});
test('R3-02 pageInfo.hasMore 为非布尔数字：显式 Full list failed，保留旧快照不发假计数', async () => {
  await assertMalformedPageInfo('hasMore 数字', { hasMore: 0, nextCursor: null });
});
