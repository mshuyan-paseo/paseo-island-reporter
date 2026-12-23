// 跨仓契约夹具生成器：直接运行待发版 session-workbench 的真实 GoalEngine 写出的持久化文档。
// 不手写猜测新版字段；reporter 测试在运行时调用本函数，与已提交 JSON 对照以防两仓字段漂移。
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = Date.parse('2026-12-23T00:00:00Z');

async function loadWorkbench(swRoot) {
  const [engineMod, txMod, contractsMod] = await Promise.all([
    import(pathToFileURL(join(swRoot, 'server/goal/engine.ts')).href),
    import(pathToFileURL(join(swRoot, 'server/metadata-tx.ts')).href),
    import(pathToFileURL(join(swRoot, 'shared/goal/contracts.ts')).href),
  ]);
  return { GoalEngine: engineMod.GoalEngine, MetadataTransactionManager: txMod.MetadataTransactionManager, GOAL_METADATA_KEY: contractsMod.GOAL_METADATA_KEY };
}

async function generateScenario(sw, { id, text, guardStatus = 'idle', run }) {
  const sends = [];
  const logs = [];
  const agent = {
    id, provider: 'antigravity', model: 'fake-fast', status: 'idle', metadata: {}, labels: {},
    backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [],
  };
  let timeline = [];
  const clock = {
    now: () => BASE,
    setTimer: () => 1,
    clearTimer: () => {},
  };
  const api = {
    agents: {
      ref() {
        return {
          async refresh() { return { agent: { ...agent, metadata: { ...agent.metadata } } }; },
          async send(body, options) { sends.push({ body, messageId: options?.messageId ?? '' }); },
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
  });
  const f = { agent, engine, tx, sends, get timeline() { return timeline; }, set timeline(value) { timeline = value; } };
  try {
    await engine.control({ agentId: id, action: 'set', text, notify: false });
    await run(f);
    const doc = JSON.parse(JSON.stringify(agent.metadata[sw.GOAL_METADATA_KEY] ?? null));
    if (!doc) throw new Error(`session-workbench 未写出夹具 ${id}`);
    return { id, provenance: 'paseo-session-workbench dev 待发版 GoalEngine 真实写入 agent.metadata["session-workbench-goal"] 的原始文档', doc };
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
}

const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };

/** 每个样例都由真实引擎经由 set/onTurnBefore/onTurnAfter/pause 写出，不可手写字段。 */
export async function buildSessionWorkbenchGoalFixture(swRoot) {
  const sw = await loadWorkbench(swRoot);
  const scenarios = [
    { id: 'fresh-draft', text: '新版目标·仅保存草稿', run: async () => {} },
    {
      id: 'completed-no-intent-yet', text: '新版目标·上一回合完成等待续跑',
      run: async f => {
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }];
        f.agent.status = 'running';
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 'u1' });
        // 完成事件到达时宿主实时仍 running：引擎只记录 lastTurn=completed，不立即发送续跑。
        f.timeline = [
          { turnId: 'u1', item: { type: 'user_message', text: '开始执行' } },
          { turnId: 'u1', item: { type: 'assistant_message', text: '本轮正常完成' } },
        ];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 'u1', outcome: { kind: 'completed' } });
        await flush();
      },
    },
    {
      id: 'completed-continuation-pending', text: '新版目标·完成后已发续跑等生效',
      run: async f => {
        f.timeline = [{ turnId: 'u1', item: { type: 'user_message', text: '开始执行' } }];
        f.agent.status = 'running';
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 'u1' });
        f.agent.status = 'idle';
        f.timeline = [
          { turnId: 'u1', item: { type: 'user_message', text: '开始执行' } },
          { turnId: 'u1', item: { type: 'assistant_message', text: '本轮正常完成' } },
        ];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 'u1', outcome: { kind: 'completed' } });
        await flush();
      },
    },
    {
      id: 'paused', text: '新版目标·用户手动暂停',
      run: async f => { await f.engine.control({ agentId: f.agent.id, action: 'pause' }); await flush(); },
    },
    {
      id: 'stopped-user-canceled', text: '新版目标·手动停止取消',
      run: async f => {
        f.agent.status = 'running';
        f.timeline = [{ turnId: 't1', item: { type: 'user_message', text: '执行中' } }];
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1' });
        await flush(10);
        f.agent.status = 'idle';
        f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'cancelled' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1', outcome: { kind: 'canceled', reason: 'interrupted' } });
        await flush();
      },
    },
    {
      id: 'blocked-turn-failed', text: '新版目标·普通回合失败受阻',
      run: async f => {
        f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'failed' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1', outcome: { kind: 'failed', error: { message: 'provider returned 500' } } });
        await flush();
      },
    },
    {
      id: 'blocked-quota-wait', text: '新版目标·额度耗尽受阻',
      run: async f => {
        f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'quota' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1', outcome: { kind: 'failed', error: { message: 'insufficient quota', code: 'insufficient_quota' } } });
        await flush();
      },
    },
    {
      id: 'interrupted-by-switch-canceled', text: '新版目标·切号中断暂不落阻碍', guardStatus: 'switching',
      run: async f => {
        f.agent.status = 'running';
        f.timeline = [{ turnId: 't1', item: { type: 'user_message', text: '切号前运行中' } }];
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1' });
        await flush(10);
        f.agent.status = 'idle';
        f.timeline = [{ turnId: 't1', item: { type: 'assistant_message', text: 'canceled by switch' } }];
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1', outcome: { kind: 'canceled', reason: 'interrupted' } });
        await flush();
      },
    },
    {
      id: 'interrupted-by-switch-failed', text: '新版目标·切号中断失败暂不落阻碍', guardStatus: 'switching',
      run: async f => {
        f.agent.status = 'running';
        f.timeline = [{ turnId: 't1', item: { type: 'user_message', text: '切号前运行中' } }];
        await f.engine.onTurnBefore({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1' });
        await flush(10);
        f.agent.status = 'idle';
        await f.engine.onTurnAfter({ agent: { id: f.agent.id, provider: 'antigravity' }, turnId: 't1', outcome: { kind: 'failed', error: { message: 'provider crashed' } } });
        await flush();
      },
    },
  ];
  const docs = [];
  for (const scenario of scenarios) docs.push(await generateScenario(sw, scenario));
  return {
    schemaVersion: 1,
    producer: 'paseo-session-workbench 待发版 GoalEngine（154-B 修复后）',
    generatedAt: '2026-12-23T00:00:00.000Z',
    scenarios: docs,
  };
}
