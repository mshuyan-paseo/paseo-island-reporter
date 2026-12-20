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
  /** Earliest deadline among pending running->completed confirmations; null when none. */
  nextSettleAtMs: number | null;
}

const ALERT = new Set<IslandState>(["waiting", "error", "completed"]);

/** Dispatch 73-B: running->completed must hold for this window before alerting (transient debounce). */
export const COMPLETED_SETTLE_MS = 3_000;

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
  private readonly pendingCompletedSince = new Map<string, number>();
  private readonly completedSettleMs: number;
  private booted = false;

  constructor(opts: { completedSettleMs?: number } = {}) {
    this.completedSettleMs = opts.completedSettleMs ?? COMPLETED_SETTLE_MS;
  }

  reconcile(agents: readonly AgentLike[], nowMs: number): ReconcileResult {
    const nowIso = new Date(nowMs).toISOString();
    const transitions: Transition[] = [];
    const next = new Map<string, IslandSession>();
    let changed = false;
    let nextSettleAtMs: number | null = null;

    for (const agent of agents) {
      if (!isMainSession(agent)) continue;
      const raw = classifyState(agent);
      if (raw === null) {
        this.pendingCompletedSince.delete(agent.id);
        continue;
      }
      const title = agent.title ?? "";
      const prev = this.sessions.get(agent.id);
      let state: IslandState = raw;
      if (this.booted && prev && prev.state === "running" && raw === "completed") {
        // 73-B transient debounce: a running->completed flip only alerts after the settle window.
        const firstSeenAt = this.pendingCompletedSince.get(agent.id) ?? nowMs;
        if (nowMs - firstSeenAt < this.completedSettleMs) {
          this.pendingCompletedSince.set(agent.id, firstSeenAt);
          const settleAt = firstSeenAt + this.completedSettleMs;
          nextSettleAtMs = nextSettleAtMs === null ? settleAt : Math.min(nextSettleAtMs, settleAt);
          // Keep reporting running with the original since; title changes still mark changed.
          if (prev.title !== title) changed = true;
          next.set(agent.id, { id: agent.id, title, state: "running", since: prev.since });
          continue;
        }
        this.pendingCompletedSince.delete(agent.id);
      } else {
        // Any other path (running/waiting/error/null, non-running prev) clears the window.
        this.pendingCompletedSince.delete(agent.id);
      }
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
      if (!next.has(id)) {
        changed = true;
        this.pendingCompletedSince.delete(id);
      }
    }

    this.sessions.clear();
    for (const [id, session] of next) this.sessions.set(id, session);
    this.booted = true;
    return { sessions: [...next.values()], transitions, changed, nextSettleAtMs };
  }

  snapshot(): IslandSession[] {
    return [...this.sessions.values()];
  }
}
