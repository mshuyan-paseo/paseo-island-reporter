import type { AgentLike } from "./agent-fields.ts";

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const PARENT_SERVER_LABEL = "paseo.parent-server-id";

/**
 * Main-session filter (display-spec.md 统计对象, hardened 2026-12-18): a session counts only when
 * it carries NEITHER parent label (either one present means a child, including cross-host children
 * whose parent lives on another daemon), and is not background, not archived, not closed.
 */
export function isMainSession(agent: AgentLike): boolean {
  const labels = agent.labels ?? {};
  if (Object.hasOwn(labels, PARENT_AGENT_LABEL)) return false;
  if (Object.hasOwn(labels, PARENT_SERVER_LABEL)) return false;
  if (agent.background === true) return false;
  if (agent.archivedAt) return false;
  if (agent.status === "closed") return false;
  return true;
}
