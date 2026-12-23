import type { AgentLike } from "./agent-fields.ts";
import type { IslandState } from "../shared/types.ts";
import {
  deriveAgentStateBucket,
  getAgentWaitingOn,
  type AgentStateBucketInput,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";

/**
 * R64：会话基础状态只调用 Paseo 0.22.3 官方 deriveAgentStateBucket。
 * 本文件不再自行实现“谁优先、什么算未读错误、什么算等待”。官方桶到灵动岛
 * 基础显示的映射集中在 OFFICIAL_BUCKET_TO_ISLAND；映射后的灵动岛特有覆盖
 * （目标模式拦截、同机子会话聚合）在 classifyState 后段，不改变官方桶本身。
 */

/** 与官方 getAgentWaitingOn 同一实现（保留导出供子会话聚合复用）。 */
export function waitingCount(agent: AgentLike): number {
  return getAgentWaitingOn({ waitingOn: agent.waitingOn, backgroundWork: normalizedBackgroundWork(agent) });
}

function normalizedBackgroundWork(agent: AgentLike): AgentStateBucketInput["backgroundWork"] {
  const bg = agent.backgroundWork;
  if (!bg) return undefined;
  const count = typeof bg.count === "number" ? bg.count : 0;
  const runningCount = typeof bg.runningCount === "number" ? bg.runningCount : undefined;
  const heartbeatCount = typeof bg.heartbeatCount === "number" ? bg.heartbeatCount : undefined;
  return { count, ...(runningCount !== undefined ? { runningCount } : {}), ...(heartbeatCount !== undefined ? { heartbeatCount } : {}) };
}

/**
 * 官方状态 → 灵动岛基础显示的唯一映射表。
 * - needs_input：主会话待审批/权限 → 岛上“待确认”（沿用既有 waiting 告警）。
 * - failed：仅未读 error（requiresAttention=true 且 reason=error）→ “出错”。
 * - running：正在运行回合 → “运行中”。
 * - waiting：等待子会话/后台工作 → 灵动岛没有单独的等待类别，沿用“运行中”占位。
 * - attention：需要查看的完成/其它注意力 → “已完成”。
 * - done：已读、关闭、初始化等非活跃 → 不上岛（目标模式活跃时由后段保留绿灯）。
 */
export const OFFICIAL_BUCKET_TO_ISLAND: Readonly<Record<WorkspaceStateBucket, IslandState | null>> = Object.freeze({
  needs_input: "waiting",
  failed: "error",
  running: "running",
  waiting: "running",
  attention: "completed",
  done: null,
});

/** 把目录快照的公开字段投影成官方函数入参；缺失的旧宿主字段按官方兼容值处理。 */
export function officialStateInput(agent: AgentLike): AgentStateBucketInput {
  const status = agent.status;
  const lifecycle = status === "running" || status === "initializing" || status === "idle" || status === "error" || status === "closed" ? status : "closed";
  return {
    status: lifecycle,
    pendingPermissionCount: Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0,
    requiresAttention: agent.requiresAttention === true,
    attentionReason: agent.attentionReason === "finished" || agent.attentionReason === "error" || agent.attentionReason === "permission" ? agent.attentionReason : null,
    backgroundWork: normalizedBackgroundWork(agent),
    waitingOn: agent.waitingOn,
  };
}

export function officialStateBucket(agent: AgentLike): WorkspaceStateBucket {
  return deriveAgentStateBucket(officialStateInput(agent));
}

/**
 * Defensive pure read of the session-workbench goal. Non-null only for a live
 * (active===true), unarchived (archivedAt==null), unstalled goal.
 *
 * 派单154-B：滚动升级期同时兼容两代持久化形状（不猜测/不抛错）：
 * - 旧版 ≤v0.2.1：只认 goal.loop；stalled → 已停(null)；running/waiting/resuming 原样返回；
 *   缺失/未知 loop 仍按旧口径返回 {loopState:null}。
 * - 新版目标只写事实字段、不写 loop（读取时可能已被工作台迁移去掉 loop）：
 *   paused===true、存在 obstruction、或 lastTurn.outcome 为 failed/canceled 且非
 *   interruptedBySwitch==true → 已停(null)，finished 提醒立即归类 completed；
 *   lastTurn=completed 且未停止 → 等同旧 waiting（尚无待确认续跑意图）/resuming（意图/切换资格已写），
 *   保持 running 并吞掉中间 finished；interruptedBySwitch 的中断回合等待切换接力 → resuming。
 *   新鲜草稿（无 lastTurn/停止事实）保持旧口径 {loopState:null}。
 * Malformed/missing metadata never throws and yields null.
 */
export interface ActiveUnstalledGoal {
  loopState: "running" | "waiting" | "resuming" | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function readActiveUnstalledGoal(agent: AgentLike): ActiveUnstalledGoal | null {
  const metadata = agent.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const goal = metadata["session-workbench-goal"];
  if (!isRecord(goal)) return null;
  const g = goal as Record<string, unknown>;
  if (g.active !== true || g.archivedAt != null) return null;
  // R64：显式暂停/受阻/停摆是目标胶囊的停止事实，优先于可能尚未清理的旧 loop 影子字段。
  if (g.paused === true) return null;
  if (g.obstruction != null) return null;
  const loop = g.loop;
  const legacyLoopState = isRecord(loop) && (loop.state === "running" || loop.state === "waiting" || loop.state === "resuming") ? loop.state : null;
  if (isRecord(loop) && loop.state === "stalled") return null;
  // 新版（派单143-B 起；154-B 起不再写 loop）：停止事实优先于上一回合结果。
  const lastTurn = g.lastTurn;
  if (isRecord(lastTurn)) {
    const outcome = lastTurn.outcome;
    const interruptedBySwitch = lastTurn.interruptedBySwitch === true;
    if (outcome === "failed" || outcome === "canceled") return interruptedBySwitch ? { loopState: "resuming" } : null;
    if (outcome === "completed") {
      const continuationPending = interruptedBySwitch || g.continuationIntent != null || g.switchRelay != null;
      return { loopState: continuationPending ? "resuming" : "waiting" };
    }
  }
  return { loopState: legacyLoopState };
}

export interface ClassifyContext {
  hasActiveChild?: boolean;
  hasWaitingChild?: boolean;
  suppressStaleFinished?: boolean;
}

export function classifyState(agent: AgentLike, context?: ClassifyContext): IslandState | null {
  const bucket = officialStateBucket(agent);
  const base = OFFICIAL_BUCKET_TO_ISLAND[bucket];
  // 1) 官方最高的两类（待审批、未读错误）以及无活跃基础态直接决定；
  //    目标胶囊/子会话聚合不得把待审批或未读错误压成其它状态。
  if (bucket === "needs_input" || bucket === "failed") return base;
  // 2) 本机非后台子会话的既有聚合仍是灵动岛特有层：等待审批优先于父自身运行/完成，
  //    但不高于父自身 needs_input/failed（上面已返回）。
  if (context?.hasWaitingChild === true) return "waiting";
  if (bucket === "running" || bucket === "waiting") return "running";
  if (context?.hasActiveChild === true) return "running";
  if (bucket === "attention") {
    // 3) 目标胶囊活跃未停时，中间 finished 提醒转为持续运行；暂停/停止/受阻释放 completed。
    if (agent.status === "idle") {
      const activeGoal = readActiveUnstalledGoal(agent);
      if (activeGoal) return "running";
    }
    if (context?.suppressStaleFinished === true) return null;
    return "completed";
  }
  // 4) 官方 done：普通已读/已关闭/initializing 不上岛；唯一例外是活跃目标循环的绿灯占位。
  //    已读 error 的 status=error 不复活；仅 idle 历史目标才沿用旧的 running 胶囊。
  if (bucket === "done" && agent.status === "idle") {
    const activeGoal = readActiveUnstalledGoal(agent);
    if (activeGoal?.loopState) return "running";
  }
  return null;
}
