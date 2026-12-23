// 派单154-B：灵动岛 × 新版会话工作台目标事实跨插件契约。
// 样例全部由待发版 session-workbench GoalEngine 真实运行写出（见 tests/sw-goal-fixture.mjs），
// 并在运行期重新生成对照已提交夹具，两仓字段/取值一旦漂移即变红。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyState, readActiveUnstalledGoal } from '../server/classify.ts';
import { SessionTracker } from '../server/transitions.ts';
import { buildSessionWorkbenchGoalFixture } from './sw-goal-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SW_ROOT = resolve(HERE, '../../session-workbench');
const GOAL_KEY = 'session-workbench-goal';
const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures/session-workbench-goal-docs.json'), 'utf8'));
const docs = new Map(fixture.scenarios.map(entry => [entry.id, entry.doc]));
const T0 = Date.parse('2026-12-23T00:00:00Z');

const withGoal = (doc, over = {}) => ({
  id: 'a', title: 'a', status: 'idle', labels: {},
  metadata: { [GOAL_KEY]: doc }, ...over,
});
const finished = (doc, id = 'a') => withGoal(doc, { id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished' });
const plainIdle = (doc, id = 'a') => withGoal(doc, { id, title: id, status: 'idle' });
const running = (doc, id = 'a') => withGoal(doc, { id, title: id, status: 'running' });
const clone = value => JSON.parse(JSON.stringify(value));

test('154-B 跨仓漂移守卫：待发版 session-workbench 引擎当前真实输出与已提交夹具深度相等', async () => {
  const fresh = await buildSessionWorkbenchGoalFixture(SW_ROOT);
  assert.deepEqual(fresh, fixture, '若本用例变红：工作台写出的目标事实已变化，必须同步更新 reporter 契约与夹具，不可只改 JSON 凑绿');
  assert.ok(docs.size >= 9);
  for (const [id, doc] of docs) {
    assert.equal(Object.prototype.hasOwnProperty.call(doc, 'loop'), false, `${id}: 新版工作台不再写旧 loop`);
    assert.equal(doc.active, true, `${id}: 样例为可见目标`);
  }
  assert.deepEqual(Object.keys(docs.get('paused')).includes('paused') && docs.get('paused').paused, true);
  assert.equal(docs.get('stopped-user-canceled').obstruction.reason, 'user_stopped');
  assert.equal(docs.get('blocked-turn-failed').obstruction.reason, 'turn_failed');
  assert.equal(docs.get('completed-continuation-pending').lastTurn.outcome, 'completed');
  assert.ok(docs.get('completed-continuation-pending').continuationIntent);
  assert.equal(docs.get('fresh-draft').lastTurn, undefined);
});

test('154-B 新文档 paused/obstruction/lastTurn canceled/failed 均按已停释放 finished，不再永远显示运行中', () => {
  const stoppedIds = [
    'paused', 'stopped-user-canceled', 'blocked-turn-failed', 'blocked-quota-wait',
  ];
  for (const id of stoppedIds) {
    const doc = docs.get(id);
    assert.equal(readActiveUnstalledGoal(finished(doc)), null, `${id}: 已停不占活跃目标`);
    assert.equal(classifyState(finished(doc)), 'completed', `${id}: idle+finished 立即归类已完成`);
    assert.equal(classifyState(plainIdle(doc)), null, `${id}: 已停且无新完成提醒不计活跃`);
  }
});

test('154-B lastTurn failed/canceled 且非 interruptedBySwitch 即使阻碍字段暂缺也按已停（由引擎产出文档派生隔离验证）', () => {
  for (const id of ['stopped-user-canceled', 'blocked-turn-failed']) {
    const doc = clone(docs.get(id));
    delete doc.obstruction;
    assert.equal(doc.lastTurn.outcome === 'canceled' || doc.lastTurn.outcome === 'failed', true);
    assert.notEqual(doc.lastTurn.interruptedBySwitch, true);
    assert.equal(readActiveUnstalledGoal(finished(doc)), null, `${id}: 仅 lastTurn 事实也足以识别已停`);
    assert.equal(classifyState(finished(doc)), 'completed', `${id}: 不再永远 running`);
  }
  // paused 优先：即便残留 lastTurn completed 也不得判活跃。
  const pausedCompleted = clone(docs.get('completed-continuation-pending'));
  pausedCompleted.paused = true;
  assert.equal(readActiveUnstalledGoal(finished(pausedCompleted)), null);
  assert.equal(classifyState(finished(pausedCompleted)), 'completed');
  // obstruction 存在优先：即便 lastTurn completed。
  const obstructedCompleted = clone(docs.get('completed-continuation-pending'));
  obstructedCompleted.obstruction = { reason: 'quota_wait', since: T0 };
  assert.equal(readActiveUnstalledGoal(finished(obstructedCompleted)), null);
  assert.equal(classifyState(finished(obstructedCompleted)), 'completed');
});

test('154-B 新文档 lastTurn completed 且未停止等同旧 waiting/resuming：保持活跃并吞掉中间 finished 完成提醒', () => {
  // 实际引擎产出：实时 running 时收到 completed → 已落 lastTurn completed、尚未写 continuationIntent，等同旧 waiting。
  const waitingDoc = docs.get('completed-no-intent-yet');
  assert.equal(waitingDoc.lastTurn.outcome, 'completed');
  assert.equal(waitingDoc.continuationIntent, undefined);
  assert.deepEqual(readActiveUnstalledGoal(finished(waitingDoc)), { loopState: 'waiting' });
  assert.equal(classifyState(finished(waitingDoc)), 'running');
  assert.equal(classifyState(plainIdle(waitingDoc)), 'running', '自动续跑即将触发：空闲无已完成提醒也保持活跃');
  // 实际引擎产出：发送受理后 continuationIntent + awaitingAutoTurn=true → 等同旧 resuming。
  const resumingDoc = docs.get('completed-continuation-pending');
  assert.equal(resumingDoc.lastTurn.outcome, 'completed');
  assert.ok(resumingDoc.continuationIntent?.sentAt);
  assert.deepEqual(readActiveUnstalledGoal(finished(resumingDoc)), { loopState: 'resuming' });
  assert.equal(classifyState(finished(resumingDoc)), 'running');
  assert.equal(classifyState(plainIdle(resumingDoc)), 'running');
  // 无 lastTurn 的新鲜草稿保持派单73-B旧口径：finished 时活跃，无提醒时不占岛。
  const draft = docs.get('fresh-draft');
  assert.deepEqual(readActiveUnstalledGoal(finished(draft)), { loopState: null });
  assert.equal(classifyState(finished(draft)), 'running');
  assert.equal(classifyState(plainIdle(draft)), null);
});

test('154-B interruptedBySwitch=true 的 canceled/failed 不视为已停，切换接力期间仍活跃', () => {
  for (const id of ['interrupted-by-switch-canceled', 'interrupted-by-switch-failed']) {
    const doc = docs.get(id);
    assert.equal(doc.obstruction, undefined);
    assert.equal(doc.lastTurn.interruptedBySwitch, true);
    assert.deepEqual(readActiveUnstalledGoal(finished(doc)), { loopState: 'resuming' }, `${id}: 等切换落定接力中`);
    assert.equal(classifyState(finished(doc)), 'running');
    assert.equal(classifyState(plainIdle(doc)), 'running');
  }
});

test('154-B 旧格式 loop 规则保持不变（三台主机滚动升级期同时支持新旧文档）', () => {
  const old = loop => ({ active: true, archivedAt: null, loop });
  for (const state of ['running', 'waiting', 'resuming']) {
    const doc = old({ state });
    assert.deepEqual(readActiveUnstalledGoal(finished(doc)), { loopState: state }, `旧 loop ${state}`);
    assert.equal(classifyState(finished(doc)), 'running');
  }
  for (const reason of ['user_paused', 'user_stopped', 'max_continuations', 'turn_failed', 'quota_wait', 'relay_missed']) {
    const doc = old({ state: 'stalled', reason });
    assert.equal(readActiveUnstalledGoal(finished(doc)), null, `旧 stalled ${reason} 仍按已停释放`);
    assert.equal(classifyState(finished(doc)), 'completed');
  }
  // 旧文档无 loop/未知 loop 仍按旧口径返回 {loopState:null}。
  for (const doc of [old(undefined), old(null), old({ state: 'unknown-legacy' })]) {
    assert.deepEqual(readActiveUnstalledGoal(finished(doc)), { loopState: null });
    assert.equal(classifyState(finished(doc)), 'running');
  }
});

test('154-B 转换追踪：新文档从 running 到 paused/stopped finished 立即完成，completed+接力保持 running', () => {
  // 已暂停/已停：进入 finished 时 0 延迟释放 completed 转换。
  for (const id of ['paused', 'stopped-user-canceled', 'blocked-turn-failed', 'blocked-quota-wait']) {
    const doc = docs.get(id);
    const t = new SessionTracker();
    t.reconcile([running(doc)], T0);
    const r = t.reconcile([finished(doc)], T0 + 1000);
    assert.deepEqual(r.transitions.map(x => `${x.from}->${x.to}`), ['running->completed'], `${id}: 必须释放完成，不能永远 running`);
    assert.equal(r.sessions[0].state, 'completed');
  }
  // completed 等待续跑/接力：中间 finished 提醒不误报完成，不产生 transition。
  for (const id of ['completed-no-intent-yet', 'completed-continuation-pending', 'interrupted-by-switch-canceled', 'interrupted-by-switch-failed']) {
    const doc = docs.get(id);
    const t = new SessionTracker();
    t.reconcile([running(doc)], T0);
    for (const dt of [1000, 10000, 60000]) {
      const r = t.reconcile([finished(doc)], T0 + dt);
      assert.equal(r.sessions[0].state, 'running', `${id} dt=${dt}`);
      assert.deepEqual(r.transitions, [], `${id} dt=${dt}`);
    }
  }
});
