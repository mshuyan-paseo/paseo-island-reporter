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
 * Dispatch 73-B: defensive pure read of the session-workbench goal. Non-null only for a live
 * (active===true), unarchived (archivedAt==null), unstalled (loop.state!=="stalled") goal.
 * loopState is the loop state when it is one of running/waiting/resuming, else null (missing,
 * empty or unknown values). Malformed/missing metadata never throws and yields null.
 */
export interface ActiveUnstalledGoal {
  loopState: "running" | "waiting" | "resuming" | null;
}

export function readActiveUnstalledGoal(agent: AgentLike): ActiveUnstalledGoal | null {
  const metadata = agent.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const goal = metadata["session-workbench-goal"];
  if (!goal || typeof goal !== "object" || Array.isArray(goal)) return null;
  const g = goal as Record<string, unknown>;
  if (g.active !== true || g.archivedAt != null) return null;
  const loop = g.loop;
  if (loop && typeof loop === "object" && !Array.isArray(loop)) {
    const state = (loop as Record<string, unknown>).state;
    if (state === "stalled") return null;
    if (state === "running" || state === "waiting" || state === "resuming") return { loopState: state };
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
    // 73-B 目标模式: any intermediate round end / waiting-for-continuation of a live unstalled
    // goal stays "running" (never a completed alert); a silent draft (no loop, no attention)
    // is not active at all. waiting/error above already outrank this suppression.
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
