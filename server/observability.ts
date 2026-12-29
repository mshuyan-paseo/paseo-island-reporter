/**
 * R227 S-B4: minimal, high-signal status observability.
 *
 * Only aggregate state/count changes are emitted, never per heartbeat, per fallback tick or per
 * identical agent update. Lines contain fixed state tokens and numeric counts only — no titles,
 * session ids, host labels, URLs, headers or settings — and still pass the shared log sanitizer
 * here so direct reporter callers get the same contract as the entry-point console funnel.
 */
import type { IslandSession, IslandState } from "../shared/types.ts";
import { redactSensitive } from "./log-hygiene.ts";

export type IslandAggregateState = "idle" | IslandState;

export interface IslandSummary {
  state: IslandAggregateState;
  sessions: number;
  waiting: number;
  error: number;
  completed: number;
  running: number;
}

/** Mirrors the repository's state priority: alert states first, then running, then idle. */
const AGGREGATE_PRIORITY: readonly IslandState[] = ["waiting", "error", "completed", "running"];

export function summarizeIsland(sessions: readonly IslandSession[]): IslandSummary {
  let waiting = 0;
  let error = 0;
  let completed = 0;
  let running = 0;
  for (const session of sessions) {
    if (session.state === "waiting") waiting += 1;
    else if (session.state === "error") error += 1;
    else if (session.state === "completed") completed += 1;
    else if (session.state === "running") running += 1;
  }
  let state: IslandAggregateState = "idle";
  for (const candidate of AGGREGATE_PRIORITY) {
    const count = candidate === "waiting" ? waiting
      : candidate === "error" ? error
        : candidate === "completed" ? completed
          : running;
    if (count > 0) {
      state = candidate;
      break;
    }
  }
  return { state, sessions: waiting + error + completed + running, waiting, error, completed, running };
}

function sameSummary(a: IslandSummary, b: IslandSummary): boolean {
  return a.state === b.state
    && a.sessions === b.sessions
    && a.waiting === b.waiting
    && a.error === b.error
    && a.completed === b.completed
    && a.running === b.running;
}

function counts(summary: IslandSummary): string {
  return `waiting=${summary.waiting} error=${summary.error} completed=${summary.completed} running=${summary.running}`;
}

/**
 * Stateful edge detector for one reporter instance. Starts from the idle/empty baseline so the
 * first real observation logs one `idle -> <state>` transition, while a known-empty startup stays
 * silent. Returns true only when a line was emitted.
 */
export function createIslandStatusObserver(log: (message: string) => void): {
  observe(sessions: readonly IslandSession[]): boolean;
} {
  let last = summarizeIsland([]);
  return {
    observe(sessions) {
      const next = summarizeIsland(sessions);
      if (sameSummary(last, next)) return false;
      const line = next.state !== last.state
        ? `Island state: ${last.state} -> ${next.state} (sessions=${next.sessions} ${counts(next)})`
        : `Island counts: ${next.state} (sessions ${last.sessions} -> ${next.sessions}; ${counts(next)})`;
      last = next;
      log(redactSensitive(line));
      return true;
    },
  };
}
