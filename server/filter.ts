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
export function isMainCandidateIgnoringClosed(agent: AgentLike): boolean {
  if (agent.parentAgentId) return false;
  const labels = agent.labels ?? {};
  if (Object.hasOwn(labels, PARENT_AGENT_LABEL)) return false;
  if (Object.hasOwn(labels, PARENT_SERVER_LABEL)) return false;
  if (agent.background === true) return false;
  if (agent.archivedAt) return false;
  return true;
}

/**
 * R129: single source of truth for main-session membership. `isMainCandidateIgnoringClosed` keeps
 * every exclusion except lifecycle `closed` so SessionTracker can observe an asleep main session
 * and recognise its later resurrection; the public main filter still excludes closed sessions.
 */
export function isMainSession(agent: AgentLike): boolean {
  return isMainCandidateIgnoringClosed(agent) && agent.status !== "closed";
}

/**
 * Resolves the direct parent session ID on the SAME host for child-state rollup (dispatch 123-R42).
 * Cross-host children (non-empty paseo.parent-server-id !== non-empty hostServerId) return null so
 * they never pull up an unrelated local session sharing an ID.
 */
export function resolveLocalParentId(agent: AgentLike, hostServerId?: string): string | null {
  const host = typeof hostServerId === "string" ? hostServerId.trim() : "";
  const parentServerRaw = agent.labels?.[PARENT_SERVER_LABEL];
  const parentServer = typeof parentServerRaw === "string" ? parentServerRaw.trim() : "";
  if (host && parentServer && parentServer !== host) return null;
  const direct = typeof agent.parentAgentId === "string" ? agent.parentAgentId.trim() : "";
  if (direct) return direct;
  const labelParentRaw = agent.labels?.[PARENT_AGENT_LABEL];
  const labelParent = typeof labelParentRaw === "string" ? labelParentRaw.trim() : "";
  return labelParent || null;
}
