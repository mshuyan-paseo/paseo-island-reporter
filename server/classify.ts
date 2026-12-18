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
function waitingCount(agent: AgentLike): number {
  if (typeof agent.waitingOn === "number") return agent.waitingOn;
  const bg = agent.backgroundWork;
  if (!bg) return 0;
  if (typeof bg.runningCount === "number") return bg.runningCount;
  if (typeof bg.count === "number") return bg.count;
  return 0;
}

export function classifyState(agent: AgentLike): IslandState | null {
  const attention = agent.requiresAttention === true;
  const reason = agent.attentionReason;
  const pending = Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;

  // 待确认: pendingPermissions non-empty, or requiresAttention with a permission/question reason.
  if (pending || (attention && reason === "permission")) return "waiting";
  // 出错: status=error, or requiresAttention with reason=error.
  if (agent.status === "error" || (attention && reason === "error")) return "error";
  // 运行中: running/initializing, or idle but waiting on background work / subagents.
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "idle" && waitingCount(agent) > 0) return "running";
  // 已完成: idle + nothing waited on + requiresAttention + reason=finished (cleared once viewed).
  if (agent.status === "idle" && attention && reason === "finished") return "completed";
  return null;
}
