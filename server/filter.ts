import type { AgentLike } from "./agent-fields.ts";

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const PARENT_SERVER_LABEL = "paseo.parent-server-id";

/**
 * Main-session filter (display-spec.md 统计对象, hardened 2026-12-18): a session is a child when
 * ANY signal holds — the snapshot parent field (parentAgentId, SDK PluginAgentSnapshot) is
 * non-empty, OR labels carry paseo.parent-agent-id, OR labels carry paseo.parent-server-id.
 * Children are never shown regardless of how/where created (local or cross-host). A main session
 * is a non-child that is also not background, not archived, not closed.
 */
export function isMainSession(agent: AgentLike): boolean {
  if (agent.parentAgentId) return false;
  const labels = agent.labels ?? {};
  if (Object.hasOwn(labels, PARENT_AGENT_LABEL)) return false;
  if (Object.hasOwn(labels, PARENT_SERVER_LABEL)) return false;
  if (agent.background === true) return false;
  if (agent.archivedAt) return false;
  if (agent.status === "closed") return false;
  return true;
}
