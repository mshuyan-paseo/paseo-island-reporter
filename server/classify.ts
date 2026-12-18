import type { AgentLike } from "./agent-fields.ts";
import type { IslandState } from "../shared/types.ts";

/**
 * State classification strictly per display-spec.md, one session one class, priority
 * waiting > error > completed > running; anything else (idle already-read, closed) is not active.
 * Enum values are taken from the SDK (attentionReason: "finished"|"error"|"permission"|null;
 * status: "initializing"|"idle"|"running"|"error"|"closed"), not guessed.
 */
export function classifyState(agent: AgentLike): IslandState | null {
  const attention = agent.requiresAttention === true;
  const reason = agent.attentionReason;
  const pending = Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;

  // 待确认: pendingPermissions non-empty, or requiresAttention with a permission/question reason.
  if (pending || (attention && reason === "permission")) return "waiting";
  // 出错: status=error, or requiresAttention with reason=error.
  if (agent.status === "error" || (attention && reason === "error")) return "error";
  // 已完成: idle + requiresAttention + reason=finished (cleared by the host once the user views it).
  if (agent.status === "idle" && attention && reason === "finished") return "completed";
  // 运行中: running/initializing, or idle but waiting on background work / subagents (waitingOn>0).
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "idle" && typeof agent.waitingOn === "number" && agent.waitingOn > 0) return "running";
  return null;
}
