import type { AgentLike } from "./agent-fields.ts";
import type { IslandState } from "../shared/types.ts";
import { SESSION_WORKBENCH_GOAL_CONTRACT } from "../shared/session-workbench-goal-contract.generated.ts";

/**
 * State classification strictly per display-spec.md, one session one class, priority
 * waiting > error > running > completed; anything else (idle already-read, closed) is not active.
 * Aligned with Paseo's official deriveAgentStateBucket: running/waiting are decided before
 * attention/finished, so an idle main session still waiting on subagents/background work
 * (waitingOn>0) stays "running" and is not misreported as "completed".
 * Enum values are taken from the SDK (attentionReason: "finished"|"error"|"permission"|null;
 * status: "initializing"|"idle"|"running"|"error"|"closed"), not guessed.
 */

/** Same value chain as Paseo's getAgentWaitingOn: waitingOn ?? runningCount ?? count ?? 0. */
export function waitingCount(agent: AgentLike): number {
  if (typeof agent.waitingOn === "number") return agent.waitingOn;
  const bg = agent.backgroundWork;
  if (!bg) return 0;
  if (typeof bg.runningCount === "number") return bg.runningCount;
  if (typeof bg.count === "number") return bg.count;
  return 0;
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
 * - R57（工作台有界重试节奏；只读生成的工作台契约，不手抄原因集合）：
 *   paused 与工作台 decide() 判为 stopped 的终止原因是终态，优先于计划/意图 → null；
 *   上一回合 failed 且带有效 continuationIntent（重试已授权/已受理）→ resuming；
 *   有效 retryPlan（schema 形状校验）→ waiting，即使 lastTurn 仍 failed 或存在非终止 obstruction；
 *   计划过期超过 RETRY_PLAN_STALE_GRACE_MS 视为工作台插件已停用的陈旧计划 → null（不无限 running）；
 *   v0.3.x 无 retryPlan 的普通阻碍/失败保持原先 null，旧 loop 规则完全不变。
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
  // 旧格式规则保持不变：三台主机不会同一时刻升级，旧插件进程仍可能只写 loop。
  const loop = g.loop;
  if (isRecord(loop)) {
    const state = loop.state;
    // R57 第三轮 R6：旧 running 已用尽总次数不再停，但也不能冒充仍在自动推进；与工作台解析后的 unknown 一致释放活跃占位。
    if (state === "running" && isNonNegativeInteger(g.maxContinuations) && isNonNegativeInteger(g.continuationCount) && g.continuationCount >= g.maxContinuations) return null;
    if (state === "stalled") return null;
    if (state === "running" || state === "waiting" || state === "resuming") return { loopState: state };
  }
  // 新版（派单143-B 起；154-B 起不再写 loop）：停止事实优先于上一回合结果。
  if (g.paused === true) return null;
  // R57：终止原因来自工作台真实 decide() 生成契约，优先于残留 retryPlan/continuationIntent。
  const obstructionReason = isRecord(g.obstruction) && typeof g.obstruction.reason === "string" ? g.obstruction.reason : null;
  if (obstructionReason !== null && TERMINAL_STOP_REASONS.has(obstructionReason)) return null;
  // 受阻且只能人工继续的待发满10分钟 delivery_unknown 优先于残留意图/计划；岛立即释放占位，不冒充仍在自动运行。
  if (obstructionReason === "delivery_unknown") return null;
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
  if (g.obstruction != null) return null;
  if (isRecord(lastTurn)) {
    const interruptedBySwitch = lastTurn.interruptedBySwitch === true;
    if (outcome === "canceled") return interruptedBySwitch ? { loopState: "resuming" } : null;
    if (outcome === "failed") return interruptedBySwitch ? { loopState: "resuming" } : null;
    if (outcome === "completed") {
      const continuationPending = interruptedBySwitch || g.continuationIntent != null || g.switchRelay != null;
      return { loopState: continuationPending ? "resuming" : "waiting" };
    }
  }
  return { loopState: null };
}

export interface ClassifyContext {
  hasActiveChild?: boolean;
  hasWaitingChild?: boolean;
  suppressStaleFinished?: boolean;
}

export function classifyState(agent: AgentLike, context?: ClassifyContext, now: number = Date.now()): IslandState | null {
  const attention = agent.requiresAttention === true;
  const reason = agent.attentionReason;
  const pending = Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;

  // 1. 待确认 (main own): pendingPermissions non-empty, or requiresAttention with permission reason.
  if (pending || (attention && reason === "permission")) return "waiting";
  // 2. 出错 (main own): status=error, or requiresAttention with reason=error.
  if (agent.status === "error" || (attention && reason === "error")) return "error";
  // 3. 子会话待确认 (dispatch 123-R42): local descendant awaiting approval escalates main to waiting.
  if (context?.hasWaitingChild === true) return "waiting";
  // 4. 运行中: running/initializing, idle waiting on background/subagents, or active local descendant.
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "idle" && waitingCount(agent) > 0) return "running";
  if (context?.hasActiveChild === true) return "running";
  if (agent.status === "idle") {
    // 73-B 目标模式（154-B 同时支持新版 paused/obstruction/lastTurn 与旧版 loop）：只有活跃未停的
    // 目标才拦截中间回合完成提醒；已暂停/已停/受阻目标释放 completed；无进展的新鲜草稿不占岛。
    // waiting/error 优先级始终高于此目标模式抑制。
    const activeGoal = readActiveUnstalledGoal(agent, now);
    if (activeGoal) {
      if (activeGoal.loopState !== null || (attention && reason === "finished")) return "running";
      return null;
    }
    // 5. 已完成: idle + nothing waited on + requiresAttention + reason=finished (cleared once viewed).
    // Covers normal sessions, truly finished/exited goals and stalled goals needing intervention.
    // Suppresses stale pre-dispatch finished signatures right after a child finishes (123-R42).
    if (attention && reason === "finished") {
      if (context?.suppressStaleFinished === true) return null;
      return "completed";
    }
  }
  return null;
}
