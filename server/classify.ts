import type { AgentLike } from "./agent-fields.ts";
import type { IslandState } from "../shared/types.ts";
import {
  deriveAgentStateBucket,
  getAgentWaitingOn,
  type AgentStateBucketInput,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import { SESSION_WORKBENCH_GOAL_CONTRACT } from "../shared/session-workbench-goal-contract.generated.ts";
import { readWorkbenchReview, type WorkbenchReview } from "./session-workbench-review.ts";

export {
  SESSION_WORKBENCH_CHOICES_METADATA_KEY,
  summarizePendingChoices,
  hasPendingUserChoices,
  pendingChoicesSummary,
} from "./pending-choices.ts";
export type { PendingChoicesSummary } from "./pending-choices.ts";
export {
  SESSION_WORKBENCH_QA_METADATA_KEY,
  SESSION_WORKBENCH_QA_ANSWERS_METADATA_KEY,
  readWorkbenchReview,
  hasActionableWorkbenchReview,
} from "./session-workbench-review.ts";
export type { WorkbenchReview, WorkbenchReviewSource } from "./session-workbench-review.ts";

/**
 * R64：会话基础状态只调用 Paseo 官方（锁定 SDK 0.22.4）deriveAgentStateBucket。
 * 本文件不再自行实现“谁优先、什么算未读错误、什么算等待”。官方桶到灵动岛
 * 基础显示的映射集中在 OFFICIAL_BUCKET_TO_ISLAND；映射后的灵动岛特有覆盖
 * （统一待查看 review、目标模式拦截、同机子会话聚合）在 classifyState 后段处理，
 * 不改变官方桶本身。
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
 * - needs_input：主会话待审批/权限 → 岛上“待查看”（沿用既有 waiting 告警）。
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
 *   lastTurn=completed 且未停止 → 等同旧 waiting（尚无等待用户确认的续跑意图）/resuming（意图/切换资格已写），
 *   保持 running 并吞掉中间 finished；interruptedBySwitch 的中断回合等待切换接力 → resuming。
 *   新鲜草稿（无 lastTurn/停止事实）保持旧口径 {loopState:null}。
 * - R57（工作台有界重试节奏；只读生成的工作台契约，不手抄原因集合）：
 *   paused 与工作台 decide() 判为 stopped 的终止原因是终态，优先于旧 loop 影子/计划/意图 → null；
 *   非终止 obstruction 同样压过残留旧 loop 影子，但不提前吞掉 retryPlan/有效续跑意图；
 *   上一回合 failed 且带有效 continuationIntent（重试已授权/已受理）→ resuming；
 *   有效 retryPlan（schema 形状校验）→ waiting，即使 lastTurn 仍 failed 或存在非终止 obstruction；
 *   计划过期超过 RETRY_PLAN_STALE_GRACE_MS 视为工作台插件已停用的陈旧计划 → null（不无限 running）；
 *   v0.3.x 无 retryPlan 的普通阻碍/失败保持原先 null，旧 loop 规则仅在无 obstruction 时生效。
 * Malformed/missing metadata never throws and yields null.
 */
export interface ActiveUnstalledGoal {
  loopState: "running" | "waiting" | "resuming" | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * 持久 retryPlan 的宽限上限：工作台合法在 at 当下唤醒；最慢的稳态重试/未知限额间隔为 30 分钟，
 * 引擎唤醒定时器也按最长 1 小时分片（GOAL_RETRY_TIMER_CHUNK_MS）。超过 at 一小时仍未被消费，
 * 只能是写计划的插件已停用/失联，灵动岛不得无限显示运行中。宽限内（含边界）仍视为等待重试。
 */
export const RETRY_PLAN_STALE_GRACE_MS = SESSION_WORKBENCH_GOAL_CONTRACT.retryPlanStaleGraceMs;

const TERMINAL_STOP_REASONS: ReadonlySet<string> = new Set(SESSION_WORKBENCH_GOAL_CONTRACT.terminalStopReasons);
const ALL_STOP_REASONS: ReadonlySet<string> = new Set(SESSION_WORKBENCH_GOAL_CONTRACT.stopReasons);
const RETRY_MODES: ReadonlySet<string> = new Set(SESSION_WORKBENCH_GOAL_CONTRACT.retryModes);

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;
const isBoundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

/** 与工作台 goalRetryPlanSchema 同形；只认真实引擎能写出的有效计划，畸形值继续走旧回退。 */
function isValidRetryPlan(value: unknown): value is { at: number } {
  if (!isRecord(value)) return false;
  return isBoundedText(value.id, 240)
    && isNonNegativeInteger(value.at)
    && typeof value.reason === "string" && ALL_STOP_REASONS.has(value.reason)
    && isPositiveInteger(value.failures)
    && isNonNegativeInteger(value.firstFailureAt)
    && typeof value.mode === "string" && RETRY_MODES.has(value.mode);
}

/** 与工作台 goalContinuationIntentSchema 同形；sentAt 缺省=已写意图待落定，仍是有效续跑中。 */
function isValidContinuationIntent(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isBoundedText(value.key, 300)) return false;
  if (!(value.turnId === null || typeof value.turnId === "string")) return false;
  if (!isNonNegativeInteger(value.at)) return false;
  if (value.sentAt !== undefined && !isNonNegativeInteger(value.sentAt)) return false;
  if (value.messageId !== undefined && !isBoundedText(value.messageId, 400)) return false;
  return true;
}

export function readActiveUnstalledGoal(agent: AgentLike, now: number = Date.now()): ActiveUnstalledGoal | null {
  const metadata = agent.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const goal = metadata["session-workbench-goal"];
  if (!isRecord(goal)) return null;
  const g = goal as Record<string, unknown>;
  if (g.active !== true || g.archivedAt != null) return null;
  // R64×R57：显式暂停是最高优先的停止事实，优先于旧 loop 影子/残留计划/意图。
  if (g.paused === true) return null;
  // R57：终止原因来自工作台真实 decide() 生成契约，优先于旧 loop 影子与残留 retryPlan/continuationIntent。
  const obstructionReason = isRecord(g.obstruction) && typeof g.obstruction.reason === "string" ? g.obstruction.reason : null;
  if (obstructionReason !== null && TERMINAL_STOP_REASONS.has(obstructionReason)) return null;
  // 受阻且只能人工继续的待发满10分钟 delivery_unknown 优先于残留意图/计划；岛立即释放占位，不冒充仍在自动运行。
  if (obstructionReason === "delivery_unknown") return null;
  // R64：非终止 obstruction 同样不得被残留旧 loop 影子（如 loop.state="running"）压成运行中；
  // 但这里不提前 return，后面的有效 retryPlan/续跑意图仍可把“等待重试”判为活跃（R57）。
  const hasObstruction = g.obstruction != null;
  const loop = g.loop;
  let legacyLoopState: "running" | "waiting" | "resuming" | null = null;
  if (isRecord(loop)) {
    const state = loop.state;
    // R57 第三轮 R6：旧 running 已用尽总次数不再停，但也不能冒充仍在自动推进；与工作台解析后的 unknown 一致释放活跃占位。
    if (state === "running" && isNonNegativeInteger(g.maxContinuations) && isNonNegativeInteger(g.continuationCount) && g.continuationCount >= g.maxContinuations) return null;
    if (state === "stalled") return null;
    if (state === "running" || state === "waiting" || state === "resuming") legacyLoopState = state;
  }
  // 新版（派单143-B 起；154-B 起不再写 loop）：停止事实优先于上一回合结果。
  const lastTurn = g.lastTurn;
  const outcome = isRecord(lastTurn) ? lastTurn.outcome : undefined;
  // R57 第四轮 E/T5：真实 d472 崩溃记录有 messageId 但无 text/action，工作台统一迁为 delivery_unknown；岛不得继续当 resuming。
  if (isRecord(g.continuationIntent) && g.continuationIntent.sentAt === undefined
    && typeof g.continuationIntent.messageId === "string" && g.continuationIntent.messageId.length > 0
    && (typeof g.continuationIntent.text !== "string" || g.continuationIntent.text.length === 0 || typeof g.continuationIntent.action !== "string")) return null;
  // R57 第三轮 B/R6：已确认发出的旧意图超过工作台核对窗口 → 工作台判状态未知、点继续；岛同步释放，不再永久显示续跑中。
  if (isValidContinuationIntent(g.continuationIntent) && typeof (g.continuationIntent as { sentAt?: unknown }).sentAt === "number"
    && now - (g.continuationIntent as { sentAt: number }).sentAt >= SESSION_WORKBENCH_GOAL_CONTRACT.confirmationWindowMs) return null;
  // R57：重试已发出（已受理或待落定）；上一回合的 failed 不再代表最终停下。
  if (outcome === "failed" && isValidContinuationIntent(g.continuationIntent)) return { loopState: "resuming" };
  const retryPlan = g.retryPlan;
  if (isValidRetryPlan(retryPlan)) {
    // 未来计划（含限额数小时/未知30分钟）一律等待；到期后给工作台一个最长唤醒分片的宽限。
    // 超过宽限仍未被消费=工作台插件停用/失联，释放活跃占位，不让岛永远显示运行中。
    if (now - retryPlan.at > RETRY_PLAN_STALE_GRACE_MS) return null;
    return { loopState: "waiting" };
  }
  // 其余任何非终止 obstruction（含畸形/未知原因）都释放活跃占位，不落入旧 lastTurn/loop 回退。
  if (hasObstruction) return null;
  // R64 的显式停止事实（lastTurn failed/canceled 且非切换中断）优先于残留 loop 影子；
  // R57 的有效 retryPlan/failed+有效 continuationIntent 已在上面先返回，故清零重试不会被这里误停。
  if (isRecord(lastTurn)) {
    const interruptedBySwitch = lastTurn.interruptedBySwitch === true;
    if (outcome === "canceled") return interruptedBySwitch ? { loopState: "resuming" } : null;
    if (outcome === "failed") return interruptedBySwitch ? { loopState: "resuming" } : null;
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
  /** R146: one already-read unified review for this agent, so SessionTracker and classification share one projection. */
  review?: WorkbenchReview | null;
}

export function classifyState(agent: AgentLike, context?: ClassifyContext, now: number = Date.now()): IslandState | null {
  // R146 (unifies R50 orange choices + R122 blue unread replies + the new session-workbench-qa v1
  // review): ANY actionable unified review on a top-level main session is the highest island
  // priority — orange "waiting" for both pending cards and pure-blue unread AI replies — over
  // running, waitingOn > 0, active goal green light, unread error, attention/completed and done.
  // It shares the top priority of official needs_input and feeds the existing waiting alert path.
  // Non-main sessions and every malformed/foreign/proxied/archived review fail closed to
  // non-actionable inside readWorkbenchReview, so the original official-bucket / child-rollup /
  // goal-suppression / R129 logic below applies unchanged. When the rest of this function runs,
  // no pending/awaiting/unread state is consulted: the projection is the single authority.
  const review = context?.review ?? readWorkbenchReview(agent, now);
  if (review.actionable) return "waiting";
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
      const activeGoal = readActiveUnstalledGoal(agent, now);
      if (activeGoal) return "running";
    }
    if (context?.suppressStaleFinished === true) return null;
    return "completed";
  }
  // 4) 官方 done：普通已读/已关闭/initializing 不上岛；唯一例外是活跃目标循环的绿灯占位。
  //    已读 error 的 status=error 不复活；仅 idle 历史目标才沿用旧的 running 胶囊。
  if (bucket === "done" && agent.status === "idle") {
    const activeGoal = readActiveUnstalledGoal(agent, now);
    if (activeGoal?.loopState) return "running";
  }
  return null;
}
