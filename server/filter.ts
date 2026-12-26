import type { AgentLike } from "./agent-fields.ts";
import { isChildSessionSignals, PARENT_AGENT_LABEL, PARENT_SERVER_LABEL } from "../shared/session-state-machine.ts";

export { PARENT_AGENT_LABEL, PARENT_SERVER_LABEL };

/**
 * Main-session filter (display-spec.md 统计对象, hardened 2026-12-18): a session is a child when
 * the shared R165 child-session predicate says so — parentAgentId/parentAgent/parent pointers are
 * non-blank, background === true, OR labels own paseo.parent-agent-id / paseo.parent-server-id.
 * R165: the island keeps no private copy of the child rules; it calls the same
 * `isChildSessionSignals` pure authority as every other consumer. Children are never shown
 * regardless of how/where created (local or cross-host). A main session is a non-child that is
 * also not archived and not closed.
 */
export function isMainCandidateIgnoringClosed(agent: AgentLike): boolean {
  if (isChildSessionSignals(agent)) return false;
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
  if (labelParent) return labelParent;
  // R165: the shared child predicate also recognises ref-style parent pointers (`parentAgent` and
  // nested `parent.id`). Roll those local pointers up through the same ancestor chain.
  return pointerParentId(agent.parentAgent) || pointerParentId(agent.parent) || null;
}

function pointerParentId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value !== "object" || value === null) return null;
  try {
    const id = (value as { readonly id?: unknown }).id;
    if (typeof id !== "string") return null;
    const trimmed = id.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}
