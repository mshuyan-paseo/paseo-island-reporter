// 派单154-B：灵动岛 × 新版会话工作台目标事实跨插件契约。
// 样例全部由真实 session-workbench GoalEngine 运行写出（见 tests/sw-goal-fixture.mjs）。
// 当前 R57 夹具由 SESSION_WORKBENCH_ROOT 指向的真实引擎及生成契约导出（provenance 记录实际 HEAD 短提交）；154-B 的 v0.3.0 无 retryPlan 夹具保留为滚动兼容基线。
// 运行期重新生成对照已提交夹具与生成契约模块，两仓字段/取值一旦漂移即变红。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyState, readActiveUnstalledGoal, RETRY_PLAN_STALE_GRACE_MS } from '../server/classify.ts';
import { SessionTracker } from '../server/transitions.ts';
import { SESSION_WORKBENCH_GOAL_CONTRACT } from '../shared/session-workbench-goal-contract.generated.ts';
import {
  buildSessionWorkbenchGoalFixture,
  renderGoalContractModule,
  resolveWorkbenchRoot,
  workbenchAvailable,
  normalizeGoalFixtureForComparison,
  normalizeGoalProvenanceText,
  R57_BASE,
} from './sw-goal-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SW_ROOT = resolveWorkbenchRoot();
const GOAL_KEY = 'session-workbench-goal';
const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures/session-workbench-goal-docs.json'), 'utf8'));
const legacyFixture = JSON.parse(readFileSync(join(HERE, 'fixtures/session-workbench-goal-docs-v030.json'), 'utf8'));
const docs = new Map(legacyFixture.scenarios.map(entry => [entry.id, entry.doc]));
const currentDocs = new Map(fixture.scenarios.map(entry => [entry.id, entry.doc]));
const T0 = Date.parse('2026-12-23T00:00:00Z');
const R57_NOW = R57_BASE + 1000;

const withGoal = (doc, over = {}) => ({
  id: 'a', title: 'a', status: 'idle', labels: {},
  metadata: { [GOAL_KEY]: doc }, ...over,
});
const finished = (doc, id = 'a') => withGoal(doc, { id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished' });
const plainIdle = (doc, id = 'a') => withGoal(doc, { id, title: id, status: 'idle' });
const running = (doc, id = 'a') => withGoal(doc, { id, title: id, status: 'running' });
const clone = value => JSON.parse(JSON.stringify(value));

test('154-B/R57 跨仓漂移守卫：当前 session-workbench 引擎真实输出与夹具及生成契约逐字一致', async (t) => {
  // 文件换行不是契约内容：Windows checkout（core.autocrlf=true）会把已提交的生成模块写成 CRLF，
  // 而生成器输出 LF；比较前统一为 LF。
  const asLf = (text) => text.replace(/\r\n/g, '\n');
  const generatedPath = join(HERE, '../shared/session-workbench-goal-contract.generated.ts');
  const contractFields = (contract) => ({
    source: normalizeGoalProvenanceText(contract.source),
    stopReasons: contract.stopReasons,
    terminalStopReasons: contract.terminalStopReasons,
    retryModes: contract.retryModes,
    manualStopReasons: contract.manualStopReasons,
    confirmationWindowMs: contract.confirmationWindowMs,
    retryPlanStaleGraceMs: contract.retryPlanStaleGraceMs,
  });
  const importedContract = () => ({
    ...SESSION_WORKBENCH_GOAL_CONTRACT,
    source: normalizeGoalProvenanceText(SESSION_WORKBENCH_GOAL_CONTRACT.source),
  });

  if (!workbenchAvailable(SW_ROOT)) {
    // 独立克隆/打包检出没有邻仓 session-workbench 时无法现场运行真实引擎重生成：这是环境边界而非契约漂移。
    // 仍离线校验已提交夹具与生成契约互相一致，再显式 skip 真实引擎对照（不伪装成通过，也不误报红）。
    const committedModule = normalizeGoalProvenanceText(asLf(readFileSync(generatedPath, 'utf8')));
    assert.equal(committedModule, normalizeGoalProvenanceText(asLf(renderGoalContractModule(fixture.contract))), '离线守卫：已提交生成契约模块必须与已提交夹具的契约逐字一致');
    assert.deepEqual(importedContract(), contractFields(fixture.contract), '离线守卫：导入的生成契约必须与已提交夹具记录的契约一致');
    t.skip(`session-workbench 邻仓真实引擎源码不可用（${SW_ROOT}）；已保留夹具/生成契约离线一致性校验，设置 SESSION_WORKBENCH_ROOT 指向工作台工作树后启用实时跨仓漂移对照`);
    return;
  }

  const fresh = await buildSessionWorkbenchGoalFixture(SW_ROOT);
  // 仅归一化来源标签中的邻仓提交号（dev 前进但契约未变不再反复刷夹具）与 contract.swRoot 的本机工作树路径；
  // 其余 16 个引擎场景、1 个兼容向量、契约 schema/decide 推导值仍逐字段严格 deepEqual，真实漂移照旧变红。
  assert.deepEqual(normalizeGoalFixtureForComparison(fresh), normalizeGoalFixtureForComparison(fixture), '若本用例变红：工作台写出的目标事实或契约已变化，必须同步更新 reporter 契约与夹具，不可只改 JSON 凑绿（仅来源提交号与工作树路径归一化）');
  assert.equal(
    normalizeGoalProvenanceText(asLf(readFileSync(generatedPath, 'utf8'))),
    normalizeGoalProvenanceText(asLf(renderGoalContractModule(fresh.contract))),
    '生成契约必须与真实引擎 schema/decide 推导结果逐字一致（仅来源提交号归一化），禁止手抄原因集合',
  );
  assert.deepEqual(importedContract(), contractFields(fresh.contract), '导入的生成契约必须与真实引擎推导结果一致（来源提交号归一化，其余字段严格相等）');
  assert.ok(currentDocs.size >= 14);
  for (const [id, doc] of currentDocs) {
    assert.equal(Object.prototype.hasOwnProperty.call(doc, 'loop'), false, `${id}: 新版工作台不再写旧 loop`);
    assert.equal(doc.active, true, `${id}: 样例为可见目标`);
  }
  assert.equal(currentDocs.get('paused').paused, true);
  assert.equal(currentDocs.get('stopped-user-canceled').obstruction.reason, 'user_stopped');
  assert.equal(currentDocs.get('stopped-unrecoverable-login').obstruction.reason, 'unrecoverable');
  assert.equal(currentDocs.get('waiting-retry-network').retryPlan.mode, 'transient');
  assert.equal(currentDocs.get('waiting-quota-unknown').retryPlan.mode, 'quota_unknown');
  assert.equal(currentDocs.get('retry-accepted-awaiting-turn').continuationIntent.sentAt >= R57_BASE, true);
  assert.equal(currentDocs.get('completed-continuation-pending').lastTurn.outcome, 'completed');
  assert.ok(currentDocs.get('completed-continuation-pending').continuationIntent);
  assert.equal(currentDocs.get('fresh-draft').lastTurn, undefined);
  assert.deepEqual(fresh.contract.terminalStopReasons, ['user_stopped', 'no_progress', 'unrecoverable', 'too_frequent', 'retry_exhausted']);
  assert.equal(fresh.contract.stopReasons.includes('max_continuations'), true, '旧字段只读兼容仍在枚举内');
  assert.equal(fresh.contract.decisionByReason.max_continuations, 'unknown', 'R57-07：旧总次数上限不再推导为已停，灵动岛不得据它释放活跃目标');
  assert.equal(fresh.contract.stopReasons.length, 17, 'R57第三轮停止原因新增 delivery_unknown；总次数上限仍只读兼容');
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
  // R57第三轮：旧夹具已超过30秒确认窗口；滚动兼容只在窗口内仍视为续跑中，超窗按 R6 状态未知释放（见下方R6用例）。
  const inWindow = resumingDoc.continuationIntent.sentAt + 1000;
  assert.deepEqual(readActiveUnstalledGoal(finished(resumingDoc), inWindow), { loopState: 'resuming' });
  assert.equal(classifyState(finished(resumingDoc), undefined, inWindow), 'running');
  assert.equal(classifyState(plainIdle(resumingDoc), undefined, inWindow), 'running');
  assert.equal(readActiveUnstalledGoal(finished(resumingDoc), inWindow + SESSION_WORKBENCH_GOAL_CONTRACT.confirmationWindowMs), null);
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
      if (id === 'completed-continuation-pending' && dt >= SESSION_WORKBENCH_GOAL_CONTRACT.confirmationWindowMs) {
        assert.equal(r.sessions[0].state, 'completed', `${id} dt=${dt}: 已超过确认窗口按状态未知释放`);
        assert.deepEqual(r.transitions.map(x => `${x.from}->${x.to}`), ['running->completed']);
      } else {
        assert.equal(r.sessions[0].state, 'running', `${id} dt=${dt}`);
        assert.deepEqual(r.transitions, [], `${id} dt=${dt}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// R57（工作台生成契约）：有界节奏重试与灵动岛事实契约。
// 下列 docs 均来自 tests/fixtures/session-workbench-goal-docs.json（真实 GoalEngine 写出）；
// 变异用例只在真实文档上替换/删除单一事实以隔离边界，不手写整份夹具。
// ---------------------------------------------------------------------------
const WAITING_RETRY_IDS = [
  'waiting-retry-network',
  'waiting-retry-turn-failed',
  'waiting-quota-reset-known',
  'waiting-quota-reset-known-text',
  'waiting-quota-unknown',
];
const docOf = id => {
  const doc = currentDocs.get(id);
  assert.ok(doc, `missing engine-generated R57 fixture ${id}`);
  return doc;
};

test('R57 等待重试（临时各档）不显示已停、不误报完成；真正 idle+finished 仍归 running', () => {
  for (const id of ['waiting-retry-network', 'waiting-retry-turn-failed']) {
    const doc = docOf(id);
    assert.equal(doc.lastTurn.outcome, 'failed', `${id}: 真实引擎保留 failed 上一回合`);
    assert.equal(typeof doc.obstruction?.reason, 'string');
    assert.ok(doc.retryPlan?.at > R57_NOW);
    assert.deepEqual(readActiveUnstalledGoal(finished(doc), R57_NOW), { loopState: 'waiting' }, `${id}: 等待重试是活跃等待，不是已停`);
    assert.equal(classifyState(finished(doc), undefined, R57_NOW), 'running', `${id}: 中间 finished 提醒不得报完成`);
    assert.equal(classifyState(plainIdle(doc), undefined, R57_NOW), 'running', `${id}: 持久计划仍在，空闲也等待下次续跑`);
    // 真实 idle+finished 若是 waited-on finished，仍由 classifyState 优先 running；只有计划失效才释放。
    const t = new SessionTracker();
    assert.equal(t.reconcile([running(doc)], R57_NOW).sessions[0].state, 'running');
    const r = t.reconcile([finished(doc)], R57_NOW + 1000);
    assert.equal(r.sessions[0].state, 'running');
    assert.deepEqual(r.transitions, []);
  }
});

test('R57 限额长等待：有真实重置（usage/时区文案）与未知限额三种持久计划在到期前后都保持运行中', () => {
  const knownUsage = docOf('waiting-quota-reset-known');
  const knownText = docOf('waiting-quota-reset-known-text');
  const unknown = docOf('waiting-quota-unknown');
  assert.equal(knownUsage.retryPlan.mode, 'quota_reset');
  assert.equal(knownUsage.retryPlan.reason, 'quota_wait');
  assert.ok(knownUsage.retryPlan.at - R57_BASE >= 3 * 60 * 60_000, 'usage 重置在未来数小时，长等待不是已停');
  assert.equal(knownText.retryPlan.mode, 'quota_reset');
  assert.notEqual(knownText.retryPlan.at, knownUsage.retryPlan.at, '真实文案时区解析独立于 usage 第二来源');
  assert.ok(knownText.retryPlan.at - R57_BASE >= 12 * 60 * 60_000, '真实文案可产生超长等待');
  assert.equal(unknown.retryPlan.mode, 'quota_unknown');
  assert.equal(unknown.retryPlan.at - R57_BASE, 30 * 60_000, '未知限额生产间隔30分钟');
  for (const doc of [knownUsage, knownText, unknown]) {
    const at = doc.retryPlan.at;
    for (const now of [R57_NOW, at - 1, at, at + RETRY_PLAN_STALE_GRACE_MS]) {
      assert.deepEqual(readActiveUnstalledGoal(finished(doc), now), { loopState: 'waiting' }, `${doc.retryPlan.mode} now=${now}: 宽限内等待`);
      assert.equal(classifyState(finished(doc), undefined, now), 'running', `${doc.retryPlan.mode} now=${now}: 长等待不误报完成`);
    }
  }
});

test('R57 重试已发出：真实受理后的 failed+continuationIntent 视为续跑中（含未落定 sentAt），坏意图不掩盖已停', () => {
  const doc = docOf('retry-accepted-awaiting-turn');
  assert.equal(doc.retryPlan, undefined);
  assert.equal(doc.obstruction, undefined);
  assert.equal(doc.lastTurn.outcome, 'failed');
  assert.equal(doc.awaitingAutoTurn, true);
  assert.equal(typeof doc.continuationIntent.sentAt, 'number');
  assert.ok(doc.continuationIntent.messageId.startsWith('session-workbench:goal-continue:'));
  const now = doc.continuationIntent.sentAt + 1000;
  assert.deepEqual(readActiveUnstalledGoal(finished(doc), now), { loopState: 'resuming' });
  assert.equal(classifyState(finished(doc), undefined, now), 'running', '已发出的重试不能被上一回合 failed 当成已停');
  assert.equal(classifyState(plainIdle(doc), undefined, now), 'running');
  // R57第四轮 E/T5：从已受理记录仅去掉 sentAt 得到真实 d472 无正文崩溃形状；统一迁为 delivery_unknown，岛释放活跃占位。
  const pending = clone(doc);
  delete pending.continuationIntent.sentAt;
  assert.equal(pending.continuationIntent.messageId.length > 0, true);
  assert.equal(pending.continuationIntent.text, undefined);
  assert.equal(pending.continuationIntent.action, undefined);
  assert.equal(readActiveUnstalledGoal(finished(pending), now), null);
  assert.equal(classifyState(finished(pending), undefined, now), 'completed');
  // 畸形/空意图没有续跑资格：failed 且无有效意图仍是已停，释放 finished。
  for (const breakIntent of [
    intent => { delete intent.key; },
    intent => { intent.key = ''; },
    intent => { intent.at = 'not-a-time'; },
    intent => { intent.at = -1; },
    intent => { intent.turnId = 42; },
    intent => { intent.sentAt = 'yesterday'; },
    intent => { intent.messageId = ''; },
  ]) {
    const bad = clone(doc);
    breakIntent(bad.continuationIntent);
    assert.equal(readActiveUnstalledGoal(finished(bad), now), null, `invalid intent ${JSON.stringify(bad.continuationIntent)}`);
    assert.equal(classifyState(finished(bad), undefined, now), 'completed');
  }
  const t = new SessionTracker();
  assert.equal(t.reconcile([running(doc)], now).sessions[0].state, 'running');
  const r = t.reconcile([finished(doc)], now + 1000);
  assert.equal(r.sessions[0].state, 'running');
  assert.deepEqual(r.transitions, []);
});

test('R57 已停/已暂停仍立即释放完成提醒：paused、手动停止、登录失效不可恢复均零延迟 completed', () => {
  for (const id of ['paused', 'stopped-user-canceled', 'stopped-unrecoverable-login']) {
    const doc = docOf(id);
    assert.equal(readActiveUnstalledGoal(finished(doc), R57_NOW), null, `${id}: 立即释放活跃占位`);
    assert.equal(classifyState(finished(doc), undefined, R57_NOW), 'completed', `${id}: 不延迟完成提醒`);
    assert.equal(classifyState(plainIdle(doc), undefined, R57_NOW), null);
    const t = new SessionTracker();
    assert.equal(t.reconcile([running(doc)], R57_NOW).sessions[0].state, 'running');
    const r = t.reconcile([finished(doc)], R57_NOW + 1000);
    assert.equal(r.sessions[0].state, 'completed');
    assert.deepEqual(r.transitions.map(x => `${x.from}->${x.to}`), ['running->completed']);
  }
  // 终止集合来自工作台决定行为、生成到 shared/...generated.ts；逐项验证终止优先级高于脏 retryPlan。
  for (const reason of SESSION_WORKBENCH_GOAL_CONTRACT.terminalStopReasons) {
    const dirty = clone(docOf('waiting-retry-network'));
    dirty.obstruction = { reason, since: R57_BASE };
    assert.equal(readActiveUnstalledGoal(finished(dirty), R57_NOW), null, `terminal ${reason} 必须先于 retryPlan 判停`);
    assert.equal(classifyState(finished(dirty), undefined, R57_NOW), 'completed');
    // 即使还残留一个已受理意图，终止原因仍优先。
    dirty.continuationIntent = clone(docOf('retry-accepted-awaiting-turn').continuationIntent);
    dirty.lastTurn = clone(docOf('retry-accepted-awaiting-turn').lastTurn);
    assert.equal(readActiveUnstalledGoal(finished(dirty), R57_NOW), null, `terminal ${reason} 优先于残留意图`);
  }
  // paused 优先于持久计划/残留意图。
  for (const id of ['waiting-quota-unknown', 'retry-accepted-awaiting-turn']) {
    const paused = clone(docOf(id));
    paused.paused = true;
    assert.equal(readActiveUnstalledGoal(finished(paused), R57_NOW), null);
    assert.equal(classifyState(finished(paused), undefined, R57_NOW), 'completed');
  }
});

test('R57 v0.3.x 无 retryPlan 旧事实保持现有行为；格式无效的 retryPlan 不占岛', () => {
  for (const id of ['blocked-turn-failed', 'blocked-quota-wait']) {
    const old = docs.get(id);
    assert.equal(old.retryPlan, undefined, 'v0.3.0 真实旧引擎不写 retryPlan');
    assert.equal(readActiveUnstalledGoal(finished(old), T0), null, `${id}: 旧受阻无计划仍按已停释放`);
    assert.equal(classifyState(finished(old), undefined, T0), 'completed');
  }
  // 同一 v0.3.0 真实文档即便被 R57 插件读到（墙钟未来），结果也不因新墙钟改变。
  assert.equal(readActiveUnstalledGoal(finished(docs.get('blocked-quota-wait')), 2099_000_000_000), null);
  for (const breakPlan of [
    plan => { plan.id = ''; },
    plan => { delete plan.id; },
    plan => { plan.at = '2099-01-01'; },
    plan => { plan.at = Number.NaN; },
    plan => { plan.at = Number.POSITIVE_INFINITY; },
    plan => { plan.at = -1; },
    plan => { plan.at = R57_BASE + 0.5; },
    plan => { plan.mode = 'cron'; },
    plan => { plan.reason = 'made_up'; },
    plan => { plan.failures = 0; },
    plan => { plan.failures = 1.5; },
    plan => { plan.firstFailureAt = -1; },
    plan => { delete plan.firstFailureAt; },
  ]) {
    const bad = clone(docOf('waiting-retry-network'));
    breakPlan(bad.retryPlan);
    assert.equal(readActiveUnstalledGoal(finished(bad), R57_NOW), null, `invalid retryPlan ${JSON.stringify(bad.retryPlan)} 不得占岛`);
    assert.equal(classifyState(finished(bad), undefined, R57_NOW), 'completed', `malformed never throws/never hides completion: ${JSON.stringify(bad.retryPlan)}`);
    assert.equal(classifyState(plainIdle(bad), undefined, R57_NOW), null);
  }
});

test('R57 过期很久的 retryPlan 有界宽限：at+1小时仍等待，超过1毫秒即释放，插件停用不永远显示运行中', () => {
  assert.equal(RETRY_PLAN_STALE_GRACE_MS, 60 * 60_000, '宽限上界=工作台引擎最长1小时唤醒分片/大于30分钟稳态重试间隔');
  for (const id of WAITING_RETRY_IDS) {
    const doc = docOf(id);
    const at = doc.retryPlan.at;
    assert.deepEqual(readActiveUnstalledGoal(finished(doc), at + RETRY_PLAN_STALE_GRACE_MS), { loopState: 'waiting' }, `${id}: 宽限含边界`);
    assert.equal(classifyState(finished(doc), undefined, at + RETRY_PLAN_STALE_GRACE_MS), 'running');
    const staleAt = at + RETRY_PLAN_STALE_GRACE_MS + 1;
    assert.equal(readActiveUnstalledGoal(finished(doc), staleAt), null, `${id}: 超过宽限期不得永远占活跃目标`);
    assert.equal(classifyState(finished(doc), undefined, staleAt), 'completed', `${id}: 工作台插件停用很久后释放完成提醒`);
    assert.equal(classifyState(plainIdle(doc), undefined, staleAt), null);
    // 宽限仍有效时 default now 由真实 Date.now 决定：夹具在2099年，当前真实墙钟 < at，不依赖测试当前日期。
    assert.deepEqual(readActiveUnstalledGoal(finished(doc)), { loopState: 'waiting' });
  }
});


// ---------------------------------------------------------------------------
// R57 第三轮 R6：同一文档同一时刻两端一致。工作台真实 decide/夹具决定语义，
// 岛不手抄窗口/宽限；状态映射：自动活跃态→岛 running；unknown/blocked(delivery_unknown)/过期计划→释放活跃占位，
// 空闲+finished 提醒显示 completed，提醒用户处理而不是假装自动继续。
// ---------------------------------------------------------------------------
test('R57第三轮 R6 过期意图：窗口内仍续跑中，达到确认窗口即与工作台 unknown 一致释放；delivery_unknown立即释放', () => {
  const staleEntry = fixture.scenarios.find(entry => entry.id === 'stale-confirmed-intent');
  const stale = docOf('stale-confirmed-intent');
  assert.equal(staleEntry.decision.state, 'unknown');
  assert.equal(staleEntry.decision.cause, 'turn_unknown');
  assert.equal(staleEntry.decision.action, 'none');
  const sentAt = stale.continuationIntent.sentAt;
  const W = SESSION_WORKBENCH_GOAL_CONTRACT.confirmationWindowMs;
  assert.equal(W, 30_000);
  const before = sentAt + W - 1;
  assert.deepEqual(readActiveUnstalledGoal(finished(stale), before), { loopState: 'resuming' }, '窗口内仍视为已确认续跑中');
  assert.equal(classifyState(finished(stale), undefined, before), 'running');
  for (const now of [sentAt + W, staleEntry.decision.at, R57_BASE + 60_000]) {
    assert.equal(readActiveUnstalledGoal(finished(stale), now), null, `过期意图 now=${now}: 不再永久显示续跑中`);
    assert.equal(classifyState(finished(stale), undefined, now), 'completed', '释放活跃占位后呈现完成提醒供用户决定是否点继续');
    assert.equal(classifyState(plainIdle(stale), undefined, now), null);
  }
  const deliveryEntry = fixture.scenarios.find(entry => entry.id === 'delivery-unknown');
  const delivery = docOf('delivery-unknown');
  assert.equal(deliveryEntry.decision.state, 'blocked');
  assert.equal(deliveryEntry.decision.reason, 'delivery_unknown');
  assert.equal(deliveryEntry.decision.action, 'none');
  assert.equal(delivery.obstruction.reason, 'delivery_unknown');
  assert.equal(delivery.continuationIntent.sentAt, undefined);
  assert.ok(delivery.continuationIntent.text.length > 0, '待发原文仍在，人工继续才新编号');
  assert.equal(readActiveUnstalledGoal(finished(delivery), deliveryEntry.decision.at), null);
  assert.equal(classifyState(finished(delivery), undefined, deliveryEntry.decision.at), 'completed');
  assert.equal(classifyState(plainIdle(delivery), undefined, deliveryEntry.decision.at), null);
});

test('R57第三轮 R6 超期重试计划：工作台 unknown(turn_unknown) 与岛同一小时宽限边界释放', () => {
  const grace = SESSION_WORKBENCH_GOAL_CONTRACT.retryPlanStaleGraceMs;
  assert.equal(grace, RETRY_PLAN_STALE_GRACE_MS);
  assert.equal(grace, 3_600_000);
  for (const id of WAITING_RETRY_IDS) {
    const doc = docOf(id);
    const at = doc.retryPlan.at;
    assert.deepEqual(readActiveUnstalledGoal(finished(doc), at + grace), { loopState: 'waiting' }, `${id}: 边界仍在宽限`);
    const staleAt = at + grace + 1;
    assert.equal(readActiveUnstalledGoal(finished(doc), staleAt), null, `${id}: 超期释放`);
    assert.equal(classifyState(finished(doc), undefined, staleAt), 'completed');
    const entry = fixture.scenarios.find(item => item.id === id);
    assert.equal(entry.stalePlanDecision.at, staleAt);
    assert.equal(entry.stalePlanDecision.state, 'unknown', `${id}: 工作台同一时刻也判状态未知`);
    assert.equal(entry.stalePlanDecision.cause, 'turn_unknown');
    assert.equal(entry.stalePlanDecision.action, 'none', '超期孤儿计划绝不自动续跑');
  }
});

test('R57第三轮 R6 旧 running@max：工作台真实解析为 unknown/不续跑，岛释放而不是永久 running', () => {
  assert.equal(fixture.compatibility.length, 1);
  const compat = fixture.compatibility[0];
  assert.equal(compat.id, 'legacy-running-at-max');
  assert.equal(compat.inputDoc.loop.state, 'running');
  assert.equal(compat.inputDoc.continuationCount, compat.inputDoc.maxContinuations);
  assert.equal(compat.canonicalDoc.loop, undefined, '工作台唯一读取入口已移除旧 loop');
  assert.equal(compat.canonicalDoc.obstruction, undefined, '退休总次数上限不再落 max_continuations 阻碍');
  assert.equal(compat.decision.state, 'unknown');
  assert.equal(compat.decision.action, 'none');
  assert.equal(compat.decision.reason, null);
  const legacyAgent = withGoal(compat.inputDoc, { requiresAttention: true, attentionReason: 'finished' });
  assert.equal(readActiveUnstalledGoal(legacyAgent, R57_BASE), null, '岛不再把旧 running@max 当自动推进');
  assert.equal(classifyState(legacyAgent, undefined, R57_BASE), 'completed');
  // 未达旧 max 的历史 running 文档仍按既有滚动兼容口径保持 running（仅退休 max 这一终点）。
  const below = clone(compat.inputDoc); below.continuationCount = below.maxContinuations - 1;
  assert.deepEqual(readActiveUnstalledGoal(withGoal(below, { requiresAttention: true, attentionReason: 'finished' }), R57_BASE), { loopState: 'running' });
});

// ---------------------------------------------------------------------------
// R64 官方桶（v0.1.19）× R57 目标事实：合并后的优先级与旧 loop 影子边界（手工移植核对）。
// 官方 needs_input/failed 仍压过目标层；R64 的 paused/obstruction/lastTurn 停止事实优先于残留
// loop 影子，而 R57 的有效 retryPlan/failed+有效 continuationIntent 可把“等待/续跑中”判为活跃。
// ---------------------------------------------------------------------------
test('R57×R64 官方桶优先：未读 error/待审批压过目标层，已读 error 不因 retryPlan 复活；paused/终止/非终止阻碍压过旧 loop 影子', () => {
  const retryDoc = docOf('waiting-retry-network'); // R57_NOW 时有效 retryPlan 的活跃目标
  // 官方 failed（未读 error）仍高于目标层：即使存在有效 retryPlan 也显示“出错”。
  const unreadError = { ...finished(retryDoc), status: 'running', requiresAttention: true, attentionReason: 'error' };
  assert.equal(classifyState(unreadError, undefined, R57_NOW), 'error');
  // 官方 needs_input 高于 failed 与目标层：待审批会话显示“待确认”。
  const pending = { ...plainIdle(retryDoc), pendingPermissions: [{ id: 'perm' }], requiresAttention: true, attentionReason: 'error' };
  assert.equal(classifyState(pending, undefined, R57_NOW), 'waiting');
  // 已读 error（requiresAttention=false）属官方 done；R64 仅 idle 活跃目标占位，不在 error 生命周期复活。
  const readError = { ...plainIdle(retryDoc), status: 'error', requiresAttention: false, attentionReason: null };
  assert.equal(classifyState(readError, undefined, R57_NOW), null);
  // paused + 旧 loop 影子 + 有效 retryPlan：paused 最高优先释放 completed。
  const pausedWithLoop = clone(retryDoc); pausedWithLoop.loop = { state: 'running' }; pausedWithLoop.paused = true;
  assert.equal(readActiveUnstalledGoal(finished(pausedWithLoop), R57_NOW), null);
  assert.equal(classifyState(finished(pausedWithLoop), undefined, R57_NOW), 'completed');
  // 终止阻碍（unrecoverable）优先于旧 loop 影子与残留 retryPlan。
  const terminalWithLoop = clone(retryDoc); terminalWithLoop.loop = { state: 'running' }; terminalWithLoop.obstruction = { reason: 'unrecoverable', since: R57_BASE };
  assert.equal(readActiveUnstalledGoal(finished(terminalWithLoop), R57_NOW), null);
  assert.equal(classifyState(finished(terminalWithLoop), undefined, R57_NOW), 'completed');
  // R64：非终止阻碍同样压过残留旧 loop 影子（不能因 loop.state=running 一直显示运行中）。
  const shadowStopped = { active: true, archivedAt: null, loop: { state: 'running' }, obstruction: { reason: 'quota_wait', since: R57_BASE } };
  assert.equal(readActiveUnstalledGoal(finished(shadowStopped), R57_NOW), null);
  assert.equal(classifyState(finished(shadowStopped), undefined, R57_NOW), 'completed');
  // R57：同一非终止阻碍 + 有效 retryPlan 时，等待重试覆盖阻碍并压过旧 loop 影子（不提前被阻碍吞掉）。
  const shadowWaiting = clone(retryDoc); shadowWaiting.loop = { state: 'running' };
  assert.equal(shadowWaiting.obstruction.reason === 'unrecoverable' || shadowWaiting.obstruction.reason === 'user_stopped', false);
  assert.deepEqual(readActiveUnstalledGoal(finished(shadowWaiting), R57_NOW), { loopState: 'waiting' });
  assert.equal(classifyState(finished(shadowWaiting), undefined, R57_NOW), 'running');
});

test('R57×R64 清零重试与旧 loop：failed+有效意图优先为 resuming，过期意图/普通停止仍释放，SessionTracker 同源传 nowMs', () => {
  // 已受理重试（lastTurn=failed + 有效 continuationIntent）覆盖残留旧 loop 影子，显示续跑中。
  const accepted = clone(docOf('retry-accepted-awaiting-turn'));
  const acceptedAt = accepted.continuationIntent.sentAt + 1000;
  const acceptedWithLoop = clone(accepted); acceptedWithLoop.loop = { state: 'running' };
  assert.deepEqual(readActiveUnstalledGoal(finished(acceptedWithLoop), acceptedAt), { loopState: 'resuming' });
  assert.equal(classifyState(finished(acceptedWithLoop), undefined, acceptedAt), 'running');
  // 同一条旧 loop 影子若 lastTurn failed 且无有效意图/计划，R64 的已停事实仍优先于 loop，释放 completed。
  const failedShadow = { active: true, archivedAt: null, loop: { state: 'running' }, lastTurn: { outcome: 'failed' } };
  assert.equal(readActiveUnstalledGoal(finished(failedShadow), acceptedAt), null);
  assert.equal(classifyState(finished(failedShadow), undefined, acceptedAt), 'completed');
  // 有效 retryPlan 同样覆盖残留旧 loop 影子；到达 at+宽限边界仍 waiting，超过 1ms 释放。
  const planShadow = clone(docOf('waiting-quota-unknown')); planShadow.loop = { state: 'running' };
  const at = planShadow.retryPlan.at;
  assert.deepEqual(readActiveUnstalledGoal(finished(planShadow), at + RETRY_PLAN_STALE_GRACE_MS), { loopState: 'waiting' });
  assert.equal(classifyState(finished(planShadow), undefined, at + RETRY_PLAN_STALE_GRACE_MS), 'running');
  assert.equal(classifyState(finished(planShadow), undefined, at + RETRY_PLAN_STALE_GRACE_MS + 1), 'completed');
  // 已确认意图过期 + 残留旧 loop：到达 30s 确认窗口两端同源释放；SessionTracker 第三参 nowMs 驱动同一结论。
  const staleEntry = fixture.scenarios.find(entry => entry.id === 'stale-confirmed-intent');
  const stale = clone(docOf('stale-confirmed-intent')); stale.loop = { state: 'running' };
  const sentAt = stale.continuationIntent.sentAt;
  const W = SESSION_WORKBENCH_GOAL_CONTRACT.confirmationWindowMs;
  assert.equal(classifyState(finished(stale), undefined, sentAt + W - 1), 'running');
  assert.equal(classifyState(finished(stale), undefined, sentAt + W), 'completed');
  const t = new SessionTracker();
  assert.equal(t.reconcile([running(stale)], sentAt + W - 1).sessions[0].state, 'running');
  const r = t.reconcile([finished(stale)], staleEntry.decision.at);
  assert.equal(r.sessions[0].state, 'completed');
  assert.deepEqual(r.transitions.map(x => `${x.from}->${x.to}`), ['running->completed']);
  // R57 时钟贯通到官方 done(idle) 分支：单纯 idle 且计划过期后不占岛（若误用墙钟 Date.now 会在2099夹具误判 waiting）。
  assert.equal(classifyState(plainIdle(planShadow), undefined, at + RETRY_PLAN_STALE_GRACE_MS + 1), null);
  assert.equal(classifyState(plainIdle(planShadow), undefined, at + RETRY_PLAN_STALE_GRACE_MS), 'running');
});
