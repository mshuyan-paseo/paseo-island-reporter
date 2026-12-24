// 跨仓契约夹具生成器：直接运行待发版 session-workbench 的真实 GoalEngine 写出的持久化文档。
// 不手写猜测新版字段；reporter 测试在运行时调用本函数，与已提交夹具/生成契约对照以防两仓字段漂移。
// R57 夹具由 SESSION_WORKBENCH_ROOT 指向的真实引擎（生产 cadence/真实定时器路径，假时钟仅用于推进时间）生成；
// provenance/source 动态记录该工作树 git HEAD 短提交，避免沿用旧提交号造成来源误标；跨仓守卫按同一真实工作树重生成，
// 比较前只归一化来源标签里的工作树路径与提交号（非契约内容），字段/取值/判定漂移仍逐项严格比对。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const R57_BASE = Date.parse('2099-01-01T00:00:00Z');
const LEGACY_BASE = Date.parse('2026-12-23T00:00:00Z');

async function loadWorkbench(swRoot) {
  const [engineMod, txMod, contractsMod, runtimeMod] = await Promise.all([
    import(pathToFileURL(join(swRoot, 'server/goal/engine.ts')).href),
    import(pathToFileURL(join(swRoot, 'server/metadata-tx.ts')).href),
    import(pathToFileURL(join(swRoot, 'shared/goal/contracts.ts')).href),
    import(pathToFileURL(join(swRoot, 'shared/goal/runtime.ts')).href),
  ]);
  return { GoalEngine: engineMod.GoalEngine, parseGoalDoc: engineMod.parseGoalDoc, MetadataTransactionManager: txMod.MetadataTransactionManager, GOAL_METADATA_KEY: contractsMod.GOAL_METADATA_KEY, contracts: contractsMod, runtime: runtimeMod };
}

const flush = async (rounds = 80) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };

async function generateScenario(sw, { id, text, guardStatus = 'idle', run, provider = 'antigravity', listUsage, failSend = false, base = R57_BASE, revision = 'unknown' }) {
  const sends = [];
  const logs = [];
  let now = base;
  let nextTimer = 1;
  const timers = new Map();
  const agent = {
    id, provider, model: 'fake-fast', status: 'idle', metadata: {}, labels: {},
    backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [],
  };
  let timeline = [];
  const clock = {
    now: () => now,
    setTimer(callback, ms) { const handle = nextTimer++; timers.set(handle, { at: now + Math.max(0, Number(ms) || 0), callback }); return handle; },
    clearTimer(handle) { timers.delete(handle); },
  };
  const api = {
    agents: {
      ref() {
        return {
          async refresh() { return { agent: { ...agent, metadata: { ...agent.metadata } } }; },
          async send(body, options) {
            if (failSend) throw new Error('connect ECONNREFUSED 127.0.0.1:65000');
            sends.push({ body, messageId: options?.messageId ?? '', at: now });
          },
          async setMetadata(patch) {
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete agent.metadata[key];
              else agent.metadata[key] = JSON.parse(JSON.stringify(value));
            }
          },
          timeline: { async refetch() { return { entries: timeline }; } },
        };
      },
      async list(options) {
        if (options?.filter?.labels) return { entries: [], pageInfo: { hasMore: false } };
        return { entries: [{ agent: { ...agent, metadata: { ...agent.metadata } } }], pageInfo: { hasMore: false } };
      },
    },
    ...(listUsage ? { providers: { async listUsage() { return listUsage; } } } : {}),
  };
  const switchGuard = {
    status: () => guardStatus,
    isBusy: () => guardStatus !== 'idle',
    lastSwitch: () => null,
    observe: () => () => {},
    dispose: () => {},
  };
  const tx = new sw.MetadataTransactionManager(api.agents);
  const engine = new sw.GoalEngine({
    tx, paseo: api, clock, nonce: () => 'n1', log: line => logs.push(line),
    continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200, switchGuard,
    random: () => 0,
  });
  const f = {
    agent, engine, tx, sends, clock, logs, get timeline() { return timeline; }, set timeline(value) { timeline = value; },
    async advance(ms) {
      now += ms;
      await flush();
      for (let guard = 0; guard < 500; guard++) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].callback();
        await flush();
      }
      await flush();
    },
  };
  try {
    await engine.control({ agentId: id, action: 'set', text, notify: false });
    await run(f);
    await flush();
    const doc = JSON.parse(JSON.stringify(agent.metadata[sw.GOAL_METADATA_KEY] ?? null));
    if (!doc) throw new Error(`session-workbench 未写出夹具 ${id}`);
    const result = { id, provenance: `paseo-session-workbench ${revision} GoalEngine 真实写入 agent.metadata["session-workbench-goal"] 的原始文档`, doc };
    if (id === 'stale-confirmed-intent' || id === 'delivery-unknown') {
      const at = id === 'stale-confirmed-intent' ? doc.continuationIntent.sentAt + sw.runtime.DEFAULT_RESUME_WINDOW_MS : doc.updatedAt;
      const decision = sw.runtime.decide({ doc, live: { status: 'idle', backgroundWork: null } }, at);
      result.decision = { at, state: decision.state, action: decision.action, reason: decision.reason, cause: decision.cause, text: decision.text };
    }
    if (doc.retryPlan && (id === 'waiting-retry-network' || id === 'waiting-retry-turn-failed' || id.startsWith('waiting-quota-'))) {
      const at = doc.retryPlan.at + sw.runtime.GOAL_RETRY_PLAN_STALE_GRACE_MS + 1;
      const decision = sw.runtime.decide({ doc, live: { status: 'idle', backgroundWork: null } }, at);
      result.stalePlanDecision = { at, state: decision.state, action: decision.action, reason: decision.reason, cause: decision.cause, text: decision.text };
    }
    return result;
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
}

/** 读取被验证工作树的真实 HEAD 短提交；仅作 provenance/source 标注，不参与判定逻辑。 */
export function resolveWorkbenchRevision(swRoot) {
  try {
    const out = execFileSync('git', ['-C', swRoot, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 从真实工作台导出的停止原因 schema + 运行时 decide 行为推导契约，reporter 不手工抄写原因集合。 */
export function deriveGoalContract(sw, swRoot, swRevision = resolveWorkbenchRevision(swRoot)) {
  const now = R57_BASE;
  const reasons = [...sw.contracts.goalStopReasonSchema.options];
  const probeDoc = { ...sw.contracts.newGoalDoc('contract-probe', 'probe', now), revision: 1, createdAt: now, updatedAt: now };
  const states = {};
  for (const reason of reasons) {
    const doc = { ...probeDoc, obstruction: { reason, since: now } };
    const decision = sw.runtime.decide({ doc, live: { status: 'idle', backgroundWork: null } }, now);
    states[reason] = decision.state;
  }
  const retryModes = [...sw.contracts.goalRetryPlanSchema.shape.mode.options];
  const manualStopReasons = reasons.filter(reason => states[reason] === 'blocked');
  const confirmationWindowMs = sw.runtime.DEFAULT_RESUME_WINDOW_MS;
  const retryPlanStaleGraceMs = sw.runtime.GOAL_RETRY_PLAN_STALE_GRACE_MS;
  return {
    schemaVersion: 1,
    source: `paseo-session-workbench ${swRevision} shared/goal/contracts.ts goalStopReasonSchema/goalRetryPlanSchema + shared/goal/runtime.ts decide() 探针`,
    swRoot: swRoot.replaceAll('\\', '/'),
    stopReasons: reasons,
    terminalStopReasons: reasons.filter(reason => states[reason] === 'stopped'),
    retryModes,
    manualStopReasons,
    confirmationWindowMs,
    retryPlanStaleGraceMs,
    decisionByReason: states,
    generatedAt: new Date(now).toISOString(),
  };
}

export function renderGoalContractModule(contract) {
  return [
    '// AUTO-GENERATED by tests/sw-goal-fixture.mjs from the real session-workbench contract.',
    '// 唯一来源：工作台 shared/goal/contracts.ts 的 schema + shared/goal/runtime.ts decide() 真实行为；',
    '// 禁止手改本文件。运行 `node tests/sw-goal-fixture.mjs --update` 重新生成，跨仓漂移守卫逐字比对。',
    `export const SESSION_WORKBENCH_GOAL_CONTRACT = ${JSON.stringify({ source: contract.source, stopReasons: contract.stopReasons, terminalStopReasons: contract.terminalStopReasons, retryModes: contract.retryModes, manualStopReasons: contract.manualStopReasons, confirmationWindowMs: contract.confirmationWindowMs, retryPlanStaleGraceMs: contract.retryPlanStaleGraceMs }, null, 2)} as const;`,
    '',
  ].join('\n');
}

/** 每个样例都由真实引擎经由 set/onTurnBefore/onTurnAfter/pause/真实定时器写出，不可手写字段。 */
export async function buildSessionWorkbenchGoalFixture(swRoot) {
  const sw = await loadWorkbench(swRoot);
  const swRevision = resolveWorkbenchRevision(swRoot);
  const resetAt = R57_BASE + 3 * 60 * 60_000;
  const runRetryableFailure = error => async f => {
    f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'failed' } }];
    await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1', outcome: { kind: 'failed', error } });
    await flush();
  };
  const scenarios = [
    { id: 'fresh-draft', text: 'R57新版目标·仅保存草稿', run: async () => {} },
    {
      id: 'paused', text: 'R57新版目标·用户手动暂停',
      run: async f => { await f.engine.control({ agentId: f.agent.id, action: 'pause' }); await flush(); },
    },
    {
      id: 'completed-no-intent-yet', text: 'R57新版目标·上一回合完成等待续跑',
      run: async f => {
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }];
        f.agent.status = 'running';
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 'u1' });
        // 完成事件到达时宿主实时仍 running：引擎只记录 lastTurn=completed，不立即发送续跑。
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }, { turnId: 'u1', item: { type: 'assistant_message', text: '本轮正常完成' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 'u1', outcome: { kind: 'completed' } });
        await flush();
      },
    },
    {
      id: 'completed-continuation-pending', text: 'R57新版目标·完成后已发续跑等生效',
      run: async f => {
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }];
        f.agent.status = 'running';
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 'u1' });
        f.agent.status = 'idle';
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }, { turnId: 'u1', item: { type: 'assistant_message', text: '本轮正常完成' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 'u1', outcome: { kind: 'completed' } });
        await flush();
      },
    },
    {
      id: 'interrupted-by-switch-canceled', text: 'R57新版目标·切号中断暂不落阻碍', guardStatus: 'switching',
      run: async f => {
        f.agent.status = 'running';
        f.timeline = [{ turnId: 't1', item: { type: 'user_message', text: '切号前运行中' } }];
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1' });
        await flush(10);
        f.agent.status = 'idle';
        f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'canceled by switch' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1', outcome: { kind: 'canceled', reason: 'interrupted' } });
        await flush();
      },
    },
    {
      id: 'interrupted-by-switch-failed', text: 'R57新版目标·切号中断失败暂不落阻碍', guardStatus: 'switching',
      run: async f => {
        f.agent.status = 'running';
        f.timeline = [{ turnId: 't1', item: { type: 'user_message', text: '切号前运行中' } }];
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1' });
        await flush(10);
        f.agent.status = 'idle';
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1', outcome: { kind: 'failed', error: { message: 'provider crashed' } } });
        await flush();
      },
    },
    {
      id: 'stopped-user-canceled', text: 'R57新版目标·手动停止取消',
      run: async f => {
        f.agent.status = 'running';
        f.timeline = [{ turnId: 't1', item: { type: 'user_message', text: '执行中' } }];
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1' });
        await flush(10);
        f.agent.status = 'idle';
        f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'cancelled' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 't1', outcome: { kind: 'canceled', reason: 'interrupted' } });
        await flush();
      },
    },
    { id: 'waiting-retry-network', text: 'R57新版目标·断网退避等待重试', run: runRetryableFailure({ message: 'socket hang up', code: 'ECONNRESET' }) },
    { id: 'waiting-retry-turn-failed', text: 'R57新版目标·Provider回合失败退避', run: runRetryableFailure({ message: 'provider returned 500' }) },
    {
      id: 'waiting-quota-reset-known', text: 'R57新版目标·限额有官方重置时间长等待', provider: 'claude',
      listUsage: { providers: [{ providerId: 'claude', status: 'available', windows: [{ usedPct: 100, remainingPct: 0, resetsAt: new Date(resetAt).toISOString() }] }] },
      run: runRetryableFailure({ message: 'insufficient quota', code: 'insufficient_quota' }),
    },
    { id: 'waiting-quota-reset-known-text', text: 'R57新版目标·限额真实文案时区长等待', provider: 'claude', run: runRetryableFailure({ message: "You've hit your 5-hour limit · resets 3pm (America/Los_Angeles)", code: 'rate_limit' }) },
    { id: 'waiting-quota-unknown', text: 'R57新版目标·限额无重置时间长等待', run: runRetryableFailure({ message: 'insufficient quota', code: 'insufficient_quota' }) },
    {
      id: 'retry-accepted-awaiting-turn', text: 'R57新版目标·退避到点已受理续跑等待生效', run: async f => {
        await runRetryableFailure({ message: 'socket hang up', code: 'ECONNRESET' })(f);
        // 初次 failure 落阻碍后，异步补排路径在随后事务中持久化 retryPlan；确定性等待真实写入完成再读。
        for (let i = 0; i < 100 && !f.agent.metadata['session-workbench-goal']?.retryPlan; i++) {
          await new Promise(resolve => setTimeout(resolve, 5));
          await flush(20);
        }
        const due = agentPlanOf(f);
        await f.advance(due.at - f.clock.now());
      },
    },
    {
      id: 'stale-confirmed-intent', text: 'R57第三轮·已确认意图超过核对窗口仍是状态未知', base: R57_BASE - 120_000, run: async f => {
        await runRetryableFailure({ message: 'provider returned 500' })(f);
        // failed 后退避到点真实受理；基准时间早于 R57_BASE，保存的 sentAt 已过30秒核对窗口，但核对窗口只由读取时刻判定。
        for (let i = 0; i < 100 && typeof f.agent.metadata['session-workbench-goal']?.continuationIntent?.sentAt !== 'number'; i++) {
          const g = f.agent.metadata['session-workbench-goal'];
          if (g?.retryPlan) await f.advance(g.retryPlan.at - f.clock.now());
          else await flush(20);
        }
        await flush();
      },
    },
    {
      id: 'delivery-unknown', text: 'R57第三轮·待发同编号连接失败满十分钟未确认是否已发', failSend: true, run: async f => {
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }];
        f.agent.status = 'running';
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 'u1' });
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }, { turnId: 'u1', item: { type: 'assistant_message', text: '本轮正常完成' } }];
        f.agent.status = 'idle';
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: f.agent.provider }, turnId: 'u1', outcome: { kind: 'completed' } });
        await flush();
        await f.advance(10 * 60_000 + 1);
      },
    },
    { id: 'stopped-unrecoverable-login', text: 'R57新版目标·登录失效不可恢复停止', run: runRetryableFailure({ message: 'Invalid API key · Please run /login', code: 'invalid_api_key' }) },
  ];
  const docs = [];
  for (const scenario of scenarios) docs.push(await generateScenario(sw, { ...scenario, revision: swRevision }));
  // R6：旧 running@max 兼容向量交给工作台真实 parseGoalDoc/decide 处理；输入是旧版引擎曾写出的完整形状，不冒充当前引擎新写。
  const legacyRunningAtMax = {
    version: 1, agentId: 'legacy-running-at-max', active: true, status: 'active', text: '【旧版running次数用尽】目标全文保留',
    revision: 3, createdAt: R57_BASE - 10_000, updatedAt: R57_BASE - 1_000, archivedAt: null,
    lastActiveProvider: 'antigravity', lastActiveModel: 'fake-fast', nativeGoalProvider: null,
    continuationCount: 30, lastContinuedTurnId: 'legacy-turn-29', maxContinuations: 30, origin: 'user', history: [],
    loop: { state: 'running', reason: null, since: R57_BASE - 500, attempts: 0, lastTurnId: 'legacy-turn-30' },
  };
  const legacyCanonical = sw.parseGoalDoc({ [sw.GOAL_METADATA_KEY]: legacyRunningAtMax }, legacyRunningAtMax.agentId);
  const legacyDecision = sw.runtime.decide({ doc: legacyCanonical, live: { status: 'idle', backgroundWork: null } }, R57_BASE);
  const compatibility = [{
    id: 'legacy-running-at-max',
    provenance: `旧版工作台真实格式输入（与 tests/goal/fixtures/legacy-goal-docs.json running/null 同形）经当前 paseo-session-workbench ${swRevision} 真实 parseGoalDoc 规范化并 decide 判定`,
    inputDoc: legacyRunningAtMax,
    canonicalDoc: JSON.parse(JSON.stringify(legacyCanonical)),
    decision: { state: legacyDecision.state, action: legacyDecision.action, reason: legacyDecision.reason, cause: legacyDecision.cause },
  }];
  const contract = deriveGoalContract(sw, swRoot, swRevision);
  return {
    schemaVersion: 2,
    producer: `paseo-session-workbench ${swRevision} GoalEngine（R57 cadence，真实引擎写入）`,
    generatedAt: new Date(R57_BASE).toISOString(),
    contract,
    scenarios: docs,
    compatibility,
  };
}

function agentPlanOf(f) {
  const doc = f.agent.metadata['session-workbench-goal'];
  if (!doc?.retryPlan) throw new Error(`fixture expect retryPlan before advancing to accepted continuation: ${JSON.stringify({ now: f.clock.now(), logs: f.logs, doc })}`);
  return doc.retryPlan;
}

export function resolveWorkbenchRoot(swRoot) {
  if (swRoot) return swRoot;
  if (process.env.SESSION_WORKBENCH_ROOT) return process.env.SESSION_WORKBENCH_ROOT;
  return resolve(HERE, HERE.includes('/.work/') || HERE.includes('\\.work\\') ? '../../../../session-workbench' : '../../session-workbench');
}

const WORKBENCH_SOURCES = [
  'server/goal/engine.ts',
  'server/metadata-tx.ts',
  'shared/goal/contracts.ts',
  'shared/goal/runtime.ts',
];

/** True when swRoot contains the real session-workbench sources the fixture generator imports. */
export function workbenchAvailable(swRoot) {
  try {
    return WORKBENCH_SOURCES.every((rel) => existsSync(join(swRoot, rel)));
  } catch {
    return false;
  }
}

/**
 * Provenance labels record the sibling worktree path and its current HEAD commit for traceability.
 * Neither is part of the cross-repo contract: a clone may live at another path, and the neighbor's
 * dev branch can advance without changing any goal fact. Normalize only those two metadata pieces
 * before comparing generated artifacts; every schema field, scenario document, decision and
 * timestamp stays strictly compared, so any real contract drift still turns the guard red.
 */
export function normalizeGoalProvenanceText(text) {
  return typeof text === 'string' ? text.replace(/paseo-session-workbench [^\s]+/g, 'paseo-session-workbench <revision>') : text;
}

export function normalizeGoalFixtureForComparison(fixture) {
  const normalized = JSON.parse(JSON.stringify(fixture));
  if (typeof normalized.producer === 'string') normalized.producer = normalizeGoalProvenanceText(normalized.producer);
  if (normalized.contract && typeof normalized.contract === 'object') {
    if (typeof normalized.contract.source === 'string') normalized.contract.source = normalizeGoalProvenanceText(normalized.contract.source);
    if (typeof normalized.contract.swRoot === 'string') normalized.contract.swRoot = '<swRoot>';
  }
  for (const scenario of normalized.scenarios ?? []) {
    if (typeof scenario.provenance === 'string') scenario.provenance = normalizeGoalProvenanceText(scenario.provenance);
  }
  for (const entry of normalized.compatibility ?? []) {
    if (typeof entry.provenance === 'string') entry.provenance = normalizeGoalProvenanceText(entry.provenance);
  }
  return normalized;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const swRoot = resolveWorkbenchRoot(process.argv[2] && process.argv[2] !== '--update' ? process.argv[2] : undefined);
  const fresh = await buildSessionWorkbenchGoalFixture(swRoot);
  if (process.argv.includes('--update')) {
    const fixturePath = join(HERE, 'fixtures/session-workbench-goal-docs.json');
    const generatedPath = join(HERE, '../shared/session-workbench-goal-contract.generated.ts');
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, `${JSON.stringify(fresh, null, 2)}\n`);
    writeFileSync(generatedPath, renderGoalContractModule(fresh.contract));
    console.log(`[sw-goal-fixture] wrote ${fresh.scenarios.length} engine-generated scenarios + terminal(${fresh.contract.terminalStopReasons.join(', ')}) from ${swRoot}`);
  } else {
    const committed = JSON.parse(readFileSync(join(HERE, 'fixtures/session-workbench-goal-docs.json'), 'utf8'));
    if (JSON.stringify(normalizeGoalFixtureForComparison(fresh)) !== JSON.stringify(normalizeGoalFixtureForComparison(committed))) {
      throw new Error('engine output differs from committed fixture (contract content drift; only provenance revision and worktree path are normalized)');
    }
    console.log(`[sw-goal-fixture] OK ${fresh.scenarios.length} scenarios from ${swRoot} (provenance revision/worktree path normalized)`);
  }
}
