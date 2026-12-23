import type { AgentLike } from "./agent-fields.ts";
import type { IslandSession, IslandState } from "../shared/types.ts";
import { classifyState, officialStateBucket } from "./classify.ts";
import { isMainSession, resolveLocalParentId } from "./filter.ts";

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

function finishedSig(agent: AgentLike): string {
  return agent.attentionTimestamp || agent.updatedAt || "__no_ts__";
}

/**
 * Maintains one class per main session, the time it entered that class (`since`), and detects
 * transitions INTO an alert state (waiting/error/completed). The first reconcile after start
 * never replays historical transitions (dispatch A.5).
 *
 * Dispatch 123-R42: rolls up active/waiting local descendants (with cycle protection and
 * cross-host parent-server-id isolation) to their main ancestor and suppresses stale pre-dispatch
 * `idle + finished` signatures during the gap between a child finishing and the main waking up.
 */
export class SessionTracker {
  private readonly sessions = new Map<string, IslandSession>();
  private readonly suppressedFinishedAt = new Map<string, string>();
  private booted = false;

  reconcile(agents: readonly AgentLike[], nowMs: number, hostServerId?: string): ReconcileResult {
    const nowIso = new Date(nowMs).toISOString();
    const transitions: Transition[] = [];
    const next = new Map<string, IslandSession>();
    let changed = false;

    const byId = new Map<string, AgentLike>();
    for (const agent of agents) byId.set(agent.id, agent);

    for (const id of [...this.suppressedFinishedAt.keys()]) {
      if (!byId.has(id)) this.suppressedFinishedAt.delete(id);
    }

    const ancestorsWithActiveChild = new Set<string>();
    const ancestorsWithWaitingChild = new Set<string>();
    for (const child of agents) {
      if (child.archivedAt || child.status === "closed" || child.background === true) continue;
      const directParentId = resolveLocalParentId(child, hostServerId);
      if (!directParentId) continue;
      // 灵动岛特有的同机子会话聚合：基础类别同样取官方桶。
      // needs_input=等待审批；running/waiting=仍在活动；initializing 沿用旧聚合为活动；
      // failed/attention/done（含已读 error、完成未读、普通空闲）不拉起父目标。
      const childBucket = officialStateBucket(child);
      const childWaiting = childBucket === "needs_input";
      const childActive = childWaiting || childBucket === "running" || childBucket === "waiting" || child.status === "initializing";
      if (!childActive) continue;

      const visited = new Set<string>([child.id]);
      let parentId: string | null = directParentId;
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        ancestorsWithActiveChild.add(parentId);
        if (childWaiting) ancestorsWithWaitingChild.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        parentId = resolveLocalParentId(parent, hostServerId);
      }
    }

    for (const agent of agents) {
      if (!isMainSession(agent)) {
        this.suppressedFinishedAt.delete(agent.id);
        continue;
      }
      const hasActiveChild = ancestorsWithActiveChild.has(agent.id);
      const hasWaitingChild = ancestorsWithWaitingChild.has(agent.id);
      const isIdleFinished = agent.status === "idle" && agent.requiresAttention === true && agent.attentionReason === "finished";
      let suppressStaleFinished = false;
      if (isIdleFinished) {
        const sig = finishedSig(agent);
        if (hasActiveChild) {
          this.suppressedFinishedAt.set(agent.id, sig);
        } else if (this.suppressedFinishedAt.get(agent.id) === sig) {
          suppressStaleFinished = true;
        } else {
          this.suppressedFinishedAt.delete(agent.id);
        }
      } else {
        this.suppressedFinishedAt.delete(agent.id);
      }
      // R57 第三轮 R6：状态映射必须使用与工作台判定相同的采样时刻，不能偷用墙钟 Date.now（否则过期意图两端结论漂移）。
      const state = classifyState(agent, { hasActiveChild, hasWaitingChild, suppressStaleFinished }, nowMs);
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
