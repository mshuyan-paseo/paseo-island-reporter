import type { AgentLike } from "./agent-fields.ts";
import type { IslandState } from "../shared/types.ts";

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
  // 旧格式规则保持不变：三台主机不会同一时刻升级，旧插件进程仍可能只写 loop。
  const loop = g.loop;
  if (isRecord(loop)) {
    const state = loop.state;
    if (state === "stalled") return null;
    if (state === "running" || state === "waiting" || state === "resuming") return { loopState: state };
  }
  // 新版（派单143-B 起；154-B 起不再写 loop）：停止事实优先于上一回合结果。
  if (g.paused === true) return null;
  if (g.obstruction != null) return null;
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
  return { loopState: null };
}

export interface ClassifyContext {
  hasActiveChild?: boolean;
  hasWaitingChild?: boolean;
  suppressStaleFinished?: boolean;
}

export function classifyState(agent: AgentLike, context?: ClassifyContext): IslandState | null {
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
    const activeGoal = readActiveUnstalledGoal(agent);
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
