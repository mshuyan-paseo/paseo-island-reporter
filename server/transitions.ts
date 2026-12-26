import type { AgentLike } from "./agent-fields.ts";
import type { IslandSession, IslandState } from "../shared/types.ts";
import { classifyState, deriveAgentUnifiedState } from "./classify.ts";
import { isMainCandidateIgnoringClosed, isMainSession, resolveLocalParentId } from "./filter.ts";
import { readWorkbenchReview, type WorkbenchReview } from "./session-workbench-review.ts";
import { aggregateUnifiedSessionState, type UnifiedSessionState } from "../shared/session-state-machine.ts";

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
  /** R129: earliest reveal deadline among completed mains currently held in the resume settle window. */
  earliestResumedRevealAt: number | null;
  /**
   * R146: agents whose unified workbench review advanced `alertRevision` while the session was
   * ALREADY visibly waiting. The caller must refresh the waiting alert source/token and flush in
   * 0ms even though there is no state transition. Agents whose state actually changes into waiting
   * are reported only through `transitions` (exactly one token per reconcile, never both).
   */
  reviewAlerts: ReviewAlert[];
}

export interface ReviewAlert {
  agent_id: string;
  title: string;
  /** The trusted review.alertRevision that triggered this same-state waiting refresh. */
  alertRevision: number;
}

/**
 * R146 r3 R2-01: neutral non-actionable probe review used to classify the underlying official
 * state without ANY review overlay (new QA v1 or legacy choices/answers). `classifyState` accepts
 * this via context.review so it never re-reads metadata for the probe.
 */
const UNDERLYING_OFFICIAL_PROBE: WorkbenchReview = Object.freeze({
  source: "invalid",
  archived: false,
  alertRevision: null,
  pendingCount: 0,
  unreadCount: 0,
  actionableCount: 0,
  actionable: false,
  earliestExpiresAt: null,
});

interface UnderlyingOfficialTrack {
  /** Official/underlying visible state with the unified review overlay removed. */
  state: IslandState | null;
  /** Alert anchor (explicit attentionTimestamp or the time this tracker entered the alert state). */
  alertAnchor: string | null;
  /** True when a genuinely new underlying error/completed arose while a review covered it. */
  pendingAlert: boolean;
}

const ALERT = new Set<IslandState>(["waiting", "error", "completed"]);

/** R129: how long a closed main resurrected directly as completed waits for clear_agent_attention. */
export const RESUMED_COMPLETED_SETTLE_MS = 2_500;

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
  /** R129: main candidates observed asleep (`status: "closed"`), kept out of the visible sessions map. */
  private readonly closedMainIds = new Set<string>();
  /** R129: completed resurrected mains held for the settle window, keyed by id with their old finishedSig. */
  private readonly resumedCompletedDeadlines = new Map<string, { sig: string; revealAt: number }>();
  /**
   * R146: per-agent last observed `review.alertRevision` of a valid owned `session-workbench-qa`
   * v1 document (0 when no valid generation exists). Baseline is recorded on the first reconcile
   * so historical generations are never replayed; later increases on an actionable review while
   * the visible state was already waiting raise a same-state review alert. R146 r2 F4: the stored
   * value is a monotonic non-decreasing high-water mark `Math.max(last, alertRevision)`; stale older
   * non-actionable/actionable snapshots, absent keys, legacy-only data and invalid docs never lower
   * it. Entries are cleaned only when the session is removed/archived (or stops being an eligible
   * main candidate); a closed sleeping main retains its high-water mark across the sleep.
   */
  private readonly lastReviewAlertRevision = new Map<string, number>();
  /**
   * R146 r2 F3: ids whose PREVIOUS visible `waiting` state was carried by an actionable unified
   * review overlay. r3 R2-01: this flag is only one condition for suppression; the underlying
   * official error/completed must also be the SAME pre-existing alert (state + anchor unchanged)
   * rather than a new occurrence hidden behind the overlay. Entries are removed on removal,
   * archive/non-main exclusion, closed sleep, or whenever the previous reconcile was not an
   * actionable-review waiting tick.
   */
  private readonly reviewWaiting = new Set<string>();
  /**
   * R146 r3 R2-01: independent underlying-official-state tracking for every eligible main session.
   * F3 originally suppressed every review dismissal that exposed error/completed, which also hid
   * genuinely NEW official errors/completions that happened while the review (or official
   * permission waiting) covered them. This map records the overlay-free state, its alert anchor
   * and whether a new underlying alert occurred behind the overlay but has not been delivered yet.
   */
  private readonly underlyingOfficial = new Map<string, UnderlyingOfficialTrack>();
  /** Monotonic sequence for fallback "entered official alert state at this tick" anchors. */
  private underlyingAlertEntrySeq = 0;
  private booted = false;

  reconcile(agents: readonly AgentLike[], nowMs: number, hostServerId?: string): ReconcileResult {
    const nowIso = new Date(nowMs).toISOString();
    const transitions: Transition[] = [];
    const reviewAlerts: ReviewAlert[] = [];
    const next = new Map<string, IslandSession>();
    let changed = false;

    const byId = new Map<string, AgentLike>();
    for (const agent of agents) byId.set(agent.id, agent);

    for (const id of [...this.suppressedFinishedAt.keys()]) {
      if (!byId.has(id)) this.suppressedFinishedAt.delete(id);
    }
    for (const id of [...this.closedMainIds]) {
      if (!byId.has(id)) this.closedMainIds.delete(id);
    }
    for (const id of [...this.resumedCompletedDeadlines.keys()]) {
      if (!byId.has(id)) this.resumedCompletedDeadlines.delete(id);
    }
    for (const id of [...this.lastReviewAlertRevision.keys()]) {
      if (!byId.has(id)) this.lastReviewAlertRevision.delete(id);
    }
    for (const id of [...this.reviewWaiting]) {
      if (!byId.has(id)) this.reviewWaiting.delete(id);
    }
    for (const id of [...this.underlyingOfficial.keys()]) {
      if (!byId.has(id)) this.underlyingOfficial.delete(id);
    }

    // R165: child roll-up consumes the very same unified six-state derivation as each child's own
    // classification. Only roll-up-visible states are recorded on ancestors; everything is then
    // reduced by the shared priority aggregator instead of a private bucket/priority copy.
    //   needs_confirm (child official permission only) -> waiting escalation
    //   running / waiting                               -> active work on the parent
    //   error / done (incl. finished-unread attention)  -> never pull the parent
    const childContributionsByAncestor = new Map<string, UnifiedSessionState[]>();
    for (const child of agents) {
      if (child.archivedAt || child.status === "closed" || child.background === true) continue;
      const directParentId = resolveLocalParentId(child, hostServerId);
      if (!directParentId) continue;
      const childUnified = deriveAgentUnifiedState(child, undefined, nowMs);
      let contribution: UnifiedSessionState;
      if (childUnified === "needs_confirm" || childUnified === "running" || childUnified === "waiting") {
        contribution = childUnified;
      } else if (childUnified === "done" && child.status === "initializing") {
        // R42 legacy: an initializing child is still coming up and counts as active work.
        contribution = "running";
      } else {
        // error, and done (a normally finished child, including official attention/unread finish),
        // never pull up the parent. A child can never derive needs_review.
        continue;
      }

      const visited = new Set<string>([child.id]);
      let parentId: string | null = directParentId;
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        const existing = childContributionsByAncestor.get(parentId);
        if (existing) existing.push(contribution);
        else childContributionsByAncestor.set(parentId, [contribution]);
        const parent = byId.get(parentId);
        if (!parent) break;
        parentId = resolveLocalParentId(parent, hostServerId);
      }
    }

    for (const agent of agents) {
      // R129: non-main candidates (child/background/archived) never enter either resume structure.
      if (!isMainCandidateIgnoringClosed(agent)) {
        this.suppressedFinishedAt.delete(agent.id);
        this.closedMainIds.delete(agent.id);
        this.resumedCompletedDeadlines.delete(agent.id);
        this.lastReviewAlertRevision.delete(agent.id);
        this.reviewWaiting.delete(agent.id);
        this.underlyingOfficial.delete(agent.id);
        continue;
      }
      // A main candidate observed asleep is remembered for a later resurrection. Going back to
      // sleep inside a settle window resets both the pending reveal and any stale-finished marker.
      if (agent.status === "closed") {
        this.closedMainIds.add(agent.id);
        this.resumedCompletedDeadlines.delete(agent.id);
        this.suppressedFinishedAt.delete(agent.id);
        // R146 r2 F4: a sleeping main candidate is neither removed nor archived, so its confirmed
        // review generation high-water mark is retained across the sleep/resume boundary.
        // F3: closed breaks the contiguous visible waiting overlay.
        this.reviewWaiting.delete(agent.id);
        this.underlyingOfficial.delete(agent.id);
        continue;
      }
      if (!isMainSession(agent)) {
        this.lastReviewAlertRevision.delete(agent.id);
        this.reviewWaiting.delete(agent.id);
        this.underlyingOfficial.delete(agent.id);
        continue;
      }
      const rolledUpChildState = aggregateUnifiedSessionState(childContributionsByAncestor.get(agent.id) ?? []);
      const hasActiveChild = rolledUpChildState !== "done";
      const hasWaitingChild = rolledUpChildState === "needs_confirm";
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
      // R146: read the unified review once at the same sample; classification and alertRevision share it.
      const review = readWorkbenchReview(agent, nowMs);
      const state = classifyState(agent, { hasActiveChild, hasWaitingChild, suppressStaleFinished, review }, nowMs);
      // R146 r3 R2-01: independently classify the underlying official state with the review overlay
      // removed (same sample/context). This can be error/completed even while the visible island is
      // waiting because of an actionable review or official needs_input.
      const underlyingState = classifyState(agent, {
        hasActiveChild,
        hasWaitingChild,
        suppressStaleFinished,
        review: UNDERLYING_OFFICIAL_PROBE,
      }, nowMs);
      const prevUnderlying = this.underlyingOfficial.get(agent.id);
      const underlyingIsAlert = underlyingState === "error" || underlyingState === "completed";
      let underlyingAnchor: string | null = null;
      if (underlyingIsAlert) {
        const attentionTimestamp = typeof agent.attentionTimestamp === "string" && agent.attentionTimestamp.length > 0
          ? agent.attentionTimestamp
          : null;
        if (attentionTimestamp !== null) {
          underlyingAnchor = `attn:${attentionTimestamp}`;
        } else if (
          prevUnderlying
          && prevUnderlying.state === underlyingState
          && prevUnderlying.alertAnchor !== null
          && prevUnderlying.alertAnchor.startsWith("enter:")
        ) {
          // No explicit attentionTimestamp: reuse the entry timing of this same continuous alert
          // state so ordinary heartbeat/updatedAt changes do not look like a new occurrence.
          underlyingAnchor = prevUnderlying.alertAnchor;
        } else {
          this.underlyingAlertEntrySeq += 1;
          underlyingAnchor = `enter:${underlyingState}:${nowIso}:${this.underlyingAlertEntrySeq}`;
        }
      }
      const underlyingAlertIsNew = this.booted
        && underlyingIsAlert
        && (
          prevUnderlying === undefined
          || prevUnderlying.state !== underlyingState
          || prevUnderlying.alertAnchor !== underlyingAnchor
        );
      const reviewCoversVisibleWaiting = review.actionable && state === "waiting";
      const previousPendingUnderlyingAlert = prevUnderlying?.pendingAlert === true;
      const underlyingAlertPendingDelivery = underlyingIsAlert
        && (previousPendingUnderlyingAlert || (this.booted && reviewCoversVisibleWaiting && underlyingAlertIsNew));
      // Persist after this tick: a pending hidden alert stays pending only while the review still
      // covers it; once exposed/delivered (or no longer an underlying alert) the flag resets.
      this.underlyingOfficial.set(agent.id, {
        state: underlyingState,
        alertAnchor: underlyingIsAlert ? underlyingAnchor : null,
        pendingAlert: underlyingIsAlert && reviewCoversVisibleWaiting && underlyingAlertPendingDelivery,
      });
      const title = agent.title ?? "";
      const prev = this.sessions.get(agent.id);
      const wasReviewWaiting = this.reviewWaiting.has(agent.id);
      if (review.actionable && state === "waiting") this.reviewWaiting.add(agent.id);
      else this.reviewWaiting.delete(agent.id);
      // R146 r2 F3 + r3 R2-01: a review dismissal that reveals the SAME pre-existing underlying
      // official error/completed alert is not a fresh entry and stays silent (reuses confirmed
      // token). If the underlying official state genuinely entered a NEW error/completed alert
      // while covered (hidden pending flag) or enters it on this very reveal tick, do NOT suppress:
      // it must produce a fresh alert token and immediate alert normally.
      const reviewDismissalToOfficialAlert = wasReviewWaiting
        && prev !== undefined
        && prev.state === "waiting"
        && !review.actionable
        && underlyingIsAlert
        && !underlyingAlertIsNew
        && !underlyingAlertPendingDelivery;
      this.trackReviewGeneration(agent.id, title, review, prev, state, reviewAlerts);
      if (state === "completed") {
        const sig = finishedSig(agent);
        // A main observed closed resurrecting directly as completed is Paseo replaying its old
        // finished state while the phone is opening the session. Hold it silently; the phone's
        // clear_agent_attention normally lands inside this window and cancels the reveal entirely.
        if (this.booted && !prev && this.closedMainIds.has(agent.id)) {
          this.closedMainIds.delete(agent.id);
          this.resumedCompletedDeadlines.set(agent.id, {
            sig,
            revealAt: nowMs + RESUMED_COMPLETED_SETTLE_MS,
          });
          continue;
        }
        this.closedMainIds.delete(agent.id);
        const resumed = this.resumedCompletedDeadlines.get(agent.id);
        if (resumed) {
          if (sig !== resumed.sig) {
            // A genuinely new completion signature is a real new alert, never a replayed one.
            this.resumedCompletedDeadlines.delete(agent.id);
          } else if (nowMs < resumed.revealAt) {
            continue;
          } else {
            // Still unread after the full settle window with no new event: reveal silently by
            // merging into the snapshot without pushing a transition (no new alert_token/vibration).
            this.resumedCompletedDeadlines.delete(agent.id);
            next.set(agent.id, { id: agent.id, title, state: "completed", since: approxSince(agent, "completed", nowIso) });
            changed = true;
            continue;
          }
        }
      } else {
        // Reading/clearing attention (null), running, waiting and error all leave the settle
        // machinery immediately so they flow through the normal 400ms debounce or 0ms alert paths.
        this.closedMainIds.delete(agent.id);
        this.resumedCompletedDeadlines.delete(agent.id);
      }
      if (state === null) continue;
      let since: string;
      if (!prev) {
        since = this.booted ? nowIso : approxSince(agent, state, nowIso);
        if (this.booted && ALERT.has(state) && !reviewDismissalToOfficialAlert) {
          transitions.push({ agent_id: agent.id, title, from: "none", to: state, at: nowIso });
        }
        changed = true;
      } else if (prev.state !== state) {
        since = nowIso;
        if (this.booted && ALERT.has(state) && !reviewDismissalToOfficialAlert) {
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
    let earliestResumedRevealAt: number | null = null;
    for (const entry of this.resumedCompletedDeadlines.values()) {
      if (earliestResumedRevealAt === null || entry.revealAt < earliestResumedRevealAt) {
        earliestResumedRevealAt = entry.revealAt;
      }
    }
    return { sessions: [...next.values()], transitions, changed, earliestResumedRevealAt, reviewAlerts };
  }

  /**
   * R146 alertRevision bookkeeping (CONTRACT-SUMMARY.md §3.2). Runs for every tracked main session
   * on every reconcile, before any early `continue` for silent-resume handling, so the generation
   * baseline stays current even when the visible session is temporarily hidden.
   */
  private trackReviewGeneration(
    agentId: string,
    title: string,
    review: ReturnType<typeof readWorkbenchReview>,
    prev: IslandSession | undefined,
    state: IslandState | null,
    reviewAlerts: ReviewAlert[],
  ): void {
    const currentGeneration = review.alertRevision !== null ? review.alertRevision : 0;
    const lastGeneration = this.lastReviewAlertRevision.get(agentId) ?? 0;
    if (!this.booted) {
      // Boot/baseline: remember the current generation, never replay history.
      this.lastReviewAlertRevision.set(agentId, currentGeneration);
      return;
    }
    const trustedRevision = review.source === "qa-v1" ? review.alertRevision : null;
    if (trustedRevision !== null) {
      // R146 r2 F4: the confirmed alert generation is a monotonic high-water mark. A stale older
      // non-actionable or actionable snapshot can never lower it (otherwise a later, still older
      // actionable revision above the lowered value would double-alert). Entries are cleaned only
      // when the session is removed/archived (or otherwise stops being an eligible main session).
      const highWater = Math.max(lastGeneration, trustedRevision);
      this.lastReviewAlertRevision.set(agentId, highWater);
      if (review.actionable && trustedRevision > lastGeneration) {
        // A state change into waiting is delivered once by the normal transition/token path below;
        // only an already-waiting session needs the same-state refresh (never both for one agent).
        if (prev !== undefined && prev.state === "waiting" && state === "waiting") {
          reviewAlerts.push({ agent_id: agentId, title, alertRevision: trustedRevision });
        }
      }
      // Equal or stale-older actionable generations never re-alert; valid non-actionable snapshots
      // (read/submitted/expired or QA-doc archived) only ever move the high-water mark upward.
      return;
    }
    // R146 r2 F4: absent key, legacy-only or failed-closed invalid carries no trusted new
    // generation and must not reset/downgrade the confirmed high-water mark either. The entry
    // stays as-is and is cleaned only on session removal/archive (handled by reconcile).
    if (!this.lastReviewAlertRevision.has(agentId)) this.lastReviewAlertRevision.set(agentId, 0);
  }

  snapshot(): IslandSession[] {
    return [...this.sessions.values()];
  }
}
