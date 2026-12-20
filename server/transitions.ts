import type { AgentLike } from "./agent-fields.ts";
import type { IslandSession, IslandState } from "../shared/types.ts";
import { classifyState } from "./classify.ts";
import { isMainSession } from "./filter.ts";

export interface Transition {
  agent_id: string;
  title: string;
  from: string;
  to: IslandState;
  at: string;
}

export interface ReconcileResult {
  sessions: IslandSession[];
  transitions: Transition[];
  changed: boolean;
}

const ALERT = new Set<IslandState>(["waiting", "error", "completed"]);

/** On plugin (re)start the first snapshot approximates `since` from the host timestamps. */
function approxSince(agent: AgentLike, state: IslandState, nowIso: string): string {
  if (ALERT.has(state) && agent.attentionTimestamp) return agent.attentionTimestamp;
  if (agent.updatedAt) return agent.updatedAt;
  return nowIso;
}

/**
 * Maintains one class per main session, the time it entered that class (`since`), and detects
 * transitions INTO an alert state (waiting/error/completed). The first reconcile after start
 * never replays historical transitions (dispatch A.5).
 */
export class SessionTracker {
  private readonly sessions = new Map<string, IslandSession>();
  private booted = false;

  reconcile(agents: readonly AgentLike[], nowMs: number): ReconcileResult {
    const nowIso = new Date(nowMs).toISOString();
    const transitions: Transition[] = [];
    const next = new Map<string, IslandSession>();
    let changed = false;

    for (const agent of agents) {
      if (!isMainSession(agent)) continue;
      const state = classifyState(agent);
      if (state === null) continue;
      const title = agent.title ?? "";
      const prev = this.sessions.get(agent.id);
      let since: string;
      if (!prev) {
        since = this.booted ? nowIso : approxSince(agent, state, nowIso);
        if (this.booted && ALERT.has(state)) {
          transitions.push({ agent_id: agent.id, title, from: "none", to: state, at: nowIso });
        }
        changed = true;
      } else if (prev.state !== state) {
        since = nowIso;
        if (this.booted && ALERT.has(state)) {
          transitions.push({ agent_id: agent.id, title, from: prev.state, to: state, at: nowIso });
        }
        changed = true;
      } else {
        since = prev.since;
        if (prev.title !== title) changed = true;
      }
      next.set(agent.id, { id: agent.id, title, state, since });
    }

    for (const id of this.sessions.keys()) {
      if (!next.has(id)) changed = true;
    }

    this.sessions.clear();
    for (const [id, session] of next) this.sessions.set(id, session);
    this.booted = true;
    return { sessions: [...next.values()], transitions, changed };
  }

  snapshot(): IslandSession[] {
    return [...this.sessions.values()];
  }
}
