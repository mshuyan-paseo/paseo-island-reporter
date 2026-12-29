import { hostname } from "node:os";
import type { PluginSettings } from "@getpaseo/plugin/server";
import type { OwnedSubscription, PaseoAgentListResult } from "@getpaseo/client";
import { reporterSettings } from "../shared/settings.ts";
import type { IslandSession, IslandState } from "../shared/types.ts";
import type { AgentLike } from "./agent-fields.ts";
import { connectLocalDaemon, settleWithin, STOP_TEARDOWN_BUDGET_MS, type LocalDaemon } from "./daemon.ts";
import { buildSnapshotAttributes } from "./payload.ts";
import { hostSlug } from "./slug.ts";
import { SessionTracker } from "./transitions.ts";
import { cappedDetail, redactSensitive, shouldLogFailure } from "./log-hygiene.ts";
import { createIslandStatusObserver } from "./observability.ts";
import { readWorkbenchReview } from "./session-workbench-review.ts";

const PAGE_LIMIT = 200;
const MAX_PAGES = 50;
const VALID_AGENT_STATUSES: readonly string[] = ["running", "initializing", "idle", "error", "closed"];
/** R129: ordinary non-alert snapshot debounce (alerts remain 0ms via flushImmediately). */
export const DEBOUNCE_MS = 400;
export const HEARTBEAT_MS = 60_000;
export const FALLBACK_TICK_MS = 45_000;
export const SNAPSHOT_RETRY_DELAYS_MS = [3_000, 8_000, 15_000] as const;
export const CONNECT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000] as const;
/**
 * R50: largest single setTimeout delay we ever hand to the host (2^31 - 1 ms, the 32-bit signed
 * timer limit). Pending choice deadlines beyond this are armed as bounded chunks and re-evaluated
 * when each chunk fires, so a long TTL can never overflow setTimeout into an immediate 1ms loop.
 */
export const CHOICES_EXPIRY_MAX_DELAY_MS = 2_147_483_647;

type TimerFns = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

export interface ReporterDeps {
  settings: PluginSettings<typeof reporterSettings.schema>;
  log: (message: string) => void;
  connect?: (signal: AbortSignal) => Promise<LocalDaemon>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;
  timers?: TimerFns;
  now?: () => number;
  /**
   * R227 S-B9 (Paseo 0.23.0): the identity is injected synchronously from `server.host.id`.
   * Local instances receive the daemon's own host id; relay instances receive the configured
   * target host id. A missing/blank id is fail-closed — this reporter never reads host-internal
   * identity files and never polls for a late identity.
   */
  serverId?: string;
  /**
   * Optional fallback for `attributes.host_label` when the hostLabel setting is blank. The entry
   * passes `server.host.label`; relay instances always override hostLabel with their configured
   * display name, so this fallback is only used by the local reporter.
   */
  defaultHostLabel?: string;
  /**
   * Writer identity for the snapshot `reporter` attribute. Defaults to this
   * instance's own serverId (local reporting). Relay instances pass the LOCAL
   * machine's serverId: the writer is the plugin host, not the relayed host.
   */
  reporterServerId?: string;
}

interface Config {
  enabled: boolean;
  haUrl: string;
  haToken: string;
  hostLabel: string;
}

function entryAgent(entry: unknown): AgentLike | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const agent = (entry as { agent?: unknown }).agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return null;
  return agent as AgentLike;
}

/**
 * R107: Paseo 0.22.4 `fetch_agents_response.entries[].agent` is a complete AgentSnapshotPayload
 * (protocol `AgentDirectoryResponseEntrySchema` -> `AgentSnapshotPayloadSchema`; server directory
 * projects every entry through `buildAgentPayload`/`buildStoredAgentPayload`). r2 hardening:
 * entries must be wrapped as `{ agent }`, and the core required fields must be complete and
 * well-typed (non-empty id, status in the protocol enum, non-empty updatedAt, pendingPermissions
 * array); `metadata` stays optional per protocol.
 */
function isCompleteSnapshot(agent: AgentLike): boolean {
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return false;
  const candidate = agent as unknown as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.status === "string" &&
    VALID_AGENT_STATUSES.includes(candidate.status) &&
    typeof candidate.updatedAt === "string" &&
    candidate.updatedAt.length > 0 &&
    Array.isArray(candidate.pendingPermissions)
  );
}

export function createReporter(deps: ReporterDeps) {
  const { settings, log } = deps;
  const connect = deps.connect ?? connectLocalDaemon;
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init) as Promise<{ ok: boolean; status: number }>);
  const timers = deps.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
  const now = deps.now ?? Date.now;
  const serverId = typeof deps.serverId === "string" ? deps.serverId.trim() : "";
  const slug = serverId ? hostSlug(serverId) : "";
  const reporterId = deps.reporterServerId?.trim() || serverId;
  const defaultHostLabel = typeof deps.defaultHostLabel === "string" ? deps.defaultHostLabel.trim() : "";

  const tracker = new SessionTracker();
  const agents = new Map<string, AgentLike>();
  let stopped = false;
  /** A-01: the current start() task, so an async stop() can await in-flight connect cleanup. */
  let activeStart: Promise<void> | null = null;
  /** A-01: memoized never-rejecting teardown promise (stop() is idempotent and may be called sync). */
  let stopPromise: Promise<void> | null = null;
  let daemon: LocalDaemon | null = null;
  let subscription: OwnedSubscription<PaseoAgentListResult> | null = null;
  let observerCleanup: (() => void) | null = null;
  let subHealthy = false;
  /** B1-4: consecutive establishment failures of the directory subscription; throttles its log. */
  let subEstablishFailures = 0;
  /** G2-RPT-01 (dispatch 134-A): consecutive runtime error callbacks of the directory subscription; throttles its log isomorphically to subEstablishFailures. */
  let subErrorFailures = 0;
  const islandStatus = createIslandStatusObserver(log);
  let haReportingConnected = false;
  let config: Config = { enabled: true, haUrl: "", haToken: "", hostLabel: "" };
  let currentSessions: IslandSession[] = [];
  let debounceTimer: unknown = null;
  let snapshotRetryTimer: unknown = null;
  let snapshotRetryAttempt = 0;
  let connectRetryTimer: unknown = null;
  let connectAttempt = 0;
  let heartbeatTimer: unknown = null;
  let tickTimer: unknown = null;
  /** R50/R146: single instance-level timer targeting the earliest still-valid orange review expiry. */
  let reviewExpiryTimer: unknown = null;
  /** R129: single instance-level timer targeting the earliest resumed-completed settle deadline. */
  let resumedSettleTimer: unknown = null;
  let nextResubAt = 0;
  let resubDelay = 5000;
  let warnedDisabled = false;
  // G2-RPT-03 (dispatch 134-A): instance-level stop signal. stop() aborts it immediately so an
  // in-flight snapshot POST is cancelled at once (zero late landings after stop). stop() is
  // terminal per instance (relay-manager creates a fresh instance on restart), so it is never
  // re-created or reset.
  const stopController = new AbortController();
  // G2-2 (dispatch 51-B): single-flight guard for directory (re)subscription so a fallback tick
  // landing while a rebuild RPC is in flight never creates a second, leaked subscription.
  let subscribing = false;
  let resubPending = false;
  // G2-8: consecutive-failure throttles (first + every 10th, reset on success) for HA POST /
  // fullList / connect error logs, plus a uniform redact-then-cap detail helper.
  let postFailStreak = 0;
  let listFailStreak = 0;
  let connectFailStreak = 0;
  // G2-RPT-02 (dispatch 134-A): generation + window-delta guard for fullList pagination. The
  // newest fullList owns listWindow; applyUpdate deltas arriving during its pagination awaits are
  // recorded there and replayed (in arrival order) after agents.clear()+refill, so an old page can
  // never overwrite a newer subscription update. A newer fullList supersedes older in-flight
  // generations; stop() invalidates them and clears the window.
  let listGeneration = 0;
  let listWindow: Map<string, { kind: "upsert"; agent: AgentLike } | { kind: "remove" }> | null = null;

  // Single-request atomic alert state machine. The alert token rides inside the snapshot's
  // attributes (ONE HTTPS request), so HA never sees a separate transition event that could
  // straddle its debounce window and double-push. activeAlertToken is the newest intended token;
  // confirmedAlertToken is the last token HA acknowledged, so re-sending it is dedup-safe.
  let alertSeq = 0;
  let activeAlertToken = "";
  let confirmedAlertToken = "";
  const pendingAlertSources = new Map<string, IslandState>();
  /**
   * R146 r2 F5: per-agent review generation behind an unconfirmed same-state `reviewAlerts` token.
   * Such a token stays pending only while the unified review is still a valid actionable qa-v1
   * document at the same or a newer generation. R146 r3 R2-02: only a valid snapshot at the same
   * or newer generation that is explicitly non-actionable (read/submitted/expired/archived review)
   * may withdraw it; an out-of-order older snapshot never revokes the newer pending token. When
   * withdrawn (even if official needs_input keeps the visible state `"waiting"`), activeAlertToken
   * rolls back to the last confirmed token so a backoff retry can never deliver a stale QA
   * vibration late.
   */
  const pendingReviewAlertRevisions = new Map<string, number>();
  // Single-flight: at most one snapshot POST in flight. A change arriving mid-flight only marks
  // dirty and is re-sent right after the current POST settles, so a later snapshot can never
  // overtake an earlier one (no out-of-order overwrite).
  let snapshotInFlight = false;
  let snapshotDirty = false;
  // G1-10 (dispatch 100-B) / G1-RPT-01: distinguishes "no known session count yet" (startup
  // first fullList failed and no completed fullList has written `agents`) from "known empty".
  // While false, postSnapshot skips so the 60s heartbeat / settings callback cannot emit a false
  // 0 over HA's last known value. Set ONLY after fullList() populates `agents` (right before
  // recompute()); reset on start()/stop().
  let firstListSucceeded = false;

  const base = () => config.haUrl.replace(/\/+$/, "");
  const canReport = () => !stopped && config.enabled && !!base() && !!config.haToken && !!serverId;

  /** G2-RPT-01: healthy directory data (snapshot or valid upsert/update) resets the runtime-error streak; one recovery log when a consecutive-error streak preceded it. Mere (re)establishment does NOT reset. */
  function resetSubErrorStreak(): void {
    if (subErrorFailures > 0) {
      log(`Directory subscription recovered after ${subErrorFailures} error(s)`);
      subErrorFailures = 0;
    }
  }

  /**
   * R113: only a directory sync that actually committed a complete, validated snapshot may mark the
   * current directory subscription healthy. A delivered first page, a failed multi-page
   * continuation and a superseded generation must never do so. `expected` pins the instance the
   * snapshot was delivered on: a late replay from an old/released subscription cannot heal a newer
   * one. Plain fallback reconciliation omits it and requires only that an established subscription
   * is still alive (the error callback tears it down to null).
   */
  function markSubscriptionHealthy(expected?: OwnedSubscription<PaseoAgentListResult>): void {
    if (stopped || !subscription) return;
    if (expected !== undefined && subscription !== expected) return;
    subHealthy = true;
    subEstablishFailures = 0;
    resubDelay = 5000;
    resetSubErrorStreak();
  }

  // G2-8 / R2-G2-04 (dispatch 65-B, C2): redact-then-cap detail and the first+every-10th throttle
  // now live in the shared log-hygiene module so relay-manager and the entry use the same contract.

  async function postJson(path: string, body: unknown): Promise<boolean> {
    // G2-RPT-03: once stopped, never start a new write.
    if (stopController.signal.aborted) return false;
    const url = base() + path;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.haToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        // G2-RPT-03: tie the request to the instance stop signal so stop() aborts an in-flight
        // POST immediately (zero late landings), alongside the 15s per-request timeout.
        signal: AbortSignal.any([stopController.signal, AbortSignal.timeout(15_000)]),
      });
      // G2-RPT-03: a request settling after stop is never acknowledged as a success.
      if (stopController.signal.aborted) return false;
      if (!res.ok) {
        postFailStreak += 1;
        if (shouldLogFailure(postFailStreak)) log(`HA POST ${path} -> HTTP ${res.status} (x${postFailStreak})`);
        return false;
      }
      const recovered = postFailStreak > 0;
      if (recovered) log(`HA POST ${path} recovered after ${postFailStreak} failure(s)`);
      postFailStreak = 0;
      if (!haReportingConnected) {
        haReportingConnected = true;
        // S-B4: one positive delivery edge per reporter instance. Recovery after failures already
        // has its single "recovered" line above, so it is not duplicated here.
        if (!recovered) log(redactSensitive("HA reporting connected: first snapshot delivered"));
      }
      return true;
    } catch (err) {
      // G2-RPT-03: a stop-aborted request exits silently — no failure log, no streak, no retry.
      if (stopController.signal.aborted) return false;
      postFailStreak += 1;
      if (shouldLogFailure(postFailStreak)) log(`HA POST ${path} failed (x${postFailStreak}): ${cappedDetail(err)}`);
      return false;
    }
  }

  // Drop pending alert sources whose session no longer sits in the recorded target state (viewed
  // or recovered), or whose same-state QA review increment no longer exists as an unconfirmed
  // actionable generation at `atNow`. When none remain, roll the active token back to the last
  // confirmed one so a late retry after a failed alert never re-vibrates for already-cleared work.
  function prunePendingAlerts(atNow: number): void {
    const dropSource = (id: string): void => {
      pendingAlertSources.delete(id);
      pendingReviewAlertRevisions.delete(id);
    };
    for (const [id, state] of [...pendingAlertSources]) {
      const session = currentSessions.find((s) => s.id === id);
      if (!session || session.state !== state) {
        dropSource(id);
        continue;
      }
      const expectedReviewRevision = pendingReviewAlertRevisions.get(id);
      if (expectedReviewRevision === undefined) continue;
      const agent = agents.get(id);
      // R146 r3 R2-02: only a SAME or NEWER trusted generation that is valid and explicitly
      // non-actionable (read/submitted/expired/archived review) may withdraw the pending source.
      // Any out-of-order OLDER snapshot (review.alertRevision < expectedRevision), whatever its
      // actionable bit says, is stale and must never revoke the newer pending token.
      let revokeReviewSource = false;
      if (agent) {
        try {
          const review = readWorkbenchReview(agent, atNow);
          // R146 r4 R3-01: a pending QA token is revoked whenever the current key is no longer a
          // valid owned unarchived qa-v1 document at all: key removed (legacy fallback), explicit
          // null, malformed/invalid, wrong owner or archived. Only a valid qa-v1 document from an
          // equal/newer generation that is explicitly non-actionable also revokes it.
          revokeReviewSource = review.source !== "qa-v1"
            || (
              review.source === "qa-v1"
              && review.alertRevision !== null
              && review.alertRevision >= expectedReviewRevision
              && review.actionable === false
            );
        } catch {
          // A reader throw is equivalent to an invalid current key: never keep a stale QA token.
          revokeReviewSource = true;
        }
      }
      if (revokeReviewSource) dropSource(id);
    }
    if (pendingAlertSources.size === 0 && activeAlertToken !== confirmedAlertToken) {
      activeAlertToken = confirmedAlertToken;
    }
  }

  async function postSnapshot(): Promise<void> {
    if (!canReport() || !firstListSucceeded) return;
    if (snapshotInFlight) {
      snapshotDirty = true;
      return;
    }
    clearSnapshotRetry();
    snapshotInFlight = true;
    snapshotDirty = false;
    const sentToken = activeAlertToken;
    let ok = false;
    try {
      const attributes = buildSnapshotAttributes(serverId, config.hostLabel, currentSessions, new Date(now()).toISOString(), sentToken, reporterId);
      ok = await postJson(`/api/states/sensor.paseo_island_${slug}`, { state: String(currentSessions.length), attributes });
    } finally {
      snapshotInFlight = false;
    }
    if (ok) {
      snapshotRetryAttempt = 0;
      // R146 r3 in-flight race: a late success may only promote/confirm the token when it is still
      // the current active token. If QA was read/cleared while this POST was in flight,
      // activeAlertToken has already rolled back; never confirm/resurrect the revoked token.
      // Only the current success clears its sources (an older success must not wipe a newer one).
      if (sentToken === activeAlertToken) {
        if (sentToken) confirmedAlertToken = sentToken;
        pendingAlertSources.clear();
        pendingReviewAlertRevisions.clear();
      }
      if (pendingAlertSources.size === 0) activeAlertToken = confirmedAlertToken;
    }
    if (stopped || !canReport()) return;
    if (snapshotDirty) {
      snapshotDirty = false;
      void postSnapshot();
      return;
    }
    // Fast bounded backoff; each retry re-reads currentSessions so a stale snapshot is never re-sent.
    // After the last attempt the 60s heartbeat remains the fallback.
    if (!ok && debounceTimer === null && snapshotRetryTimer === null && snapshotRetryAttempt < SNAPSHOT_RETRY_DELAYS_MS.length) {
      const delay = SNAPSHOT_RETRY_DELAYS_MS[snapshotRetryAttempt++];
      snapshotRetryTimer = timers.setTimeout(() => {
        snapshotRetryTimer = null;
        void postSnapshot();
      }, delay);
    }
  }

  function clearSnapshotRetry(): void {
    if (snapshotRetryTimer !== null) {
      timers.clearTimeout(snapshotRetryTimer);
      snapshotRetryTimer = null;
    }
  }

  function clearConnectRetry(): void {
    if (connectRetryTimer !== null) {
      timers.clearTimeout(connectRetryTimer);
      connectRetryTimer = null;
    }
  }

  function clearReviewExpiryTimer(): void {
    if (reviewExpiryTimer !== null) {
      timers.clearTimeout(reviewExpiryTimer);
      reviewExpiryTimer = null;
    }
  }

  function clearResumedSettleTimer(): void {
    if (resumedSettleTimer !== null) {
      timers.clearTimeout(resumedSettleTimer);
      resumedSettleTimer = null;
    }
  }

  /**
   * R146 (unifies R50 orange choices + new `session-workbench-qa` v1 review): scan the current
   * agents for the earliest still-effective orange `awaitingExpiresAt` across all top-level main
   * sessions at the exact sample `atNow`. Children/background/archived/closed, malformed/foreign/
   * proxied documents, authoritative empty reviews and pure-blue unread replies all yield null,
   * so they never arm the timer. Legacy R143 choices keep their expiry only while the new QA key
   * is completely absent. Both the local reporter and every relayed reporter share this same
   * instance-level path (their agents come from full snapshots carrying metadata).
   */
  function earliestPendingReviewExpiry(atNow: number): number | null {
    let earliest: number | null = null;
    for (const agent of agents.values()) {
      let review: ReturnType<typeof readWorkbenchReview>;
      try {
        review = readWorkbenchReview(agent, atNow);
      } catch {
        continue; // readWorkbenchReview never throws; defense in depth for hostile values.
      }
      if (review.earliestExpiresAt === null) continue;
      if (earliest === null || review.earliestExpiresAt < earliest) earliest = review.earliestExpiresAt;
    }
    return earliest;
  }

  /**
   * R146: (re)arm the one lightweight timer for the earliest pending review expiry. Called after
   * every recompute so new documents, reads/submissions, removals and deadline changes refresh or
   * clear it. The delay is bounded to CHOICES_EXPIRY_MAX_DELAY_MS; a chunk that fires while a
   * review is still orange simply recomputes and re-arms for the remaining time.
   *
   * `atNow` must be the exact clock sample that the caller used to classify the sessions. Reading
   * the clock again here could cross an `awaitingExpiresAt` between classification (still pending)
   * and scheduling (no pending review left): the live timer would be cleared and never re-armed,
   * leaving the orange waiting state stuck until the next external event or heartbeat. One sample
   * makes "classified as pending" and "timer armed for it" mutually consistent.
   */
  function scheduleReviewExpiry(atNow: number): void {
    clearReviewExpiryTimer();
    if (stopped) return;
    const earliest = earliestPendingReviewExpiry(atNow);
    if (earliest === null) return;
    const remaining = earliest - atNow;
    if (!Number.isFinite(remaining)) return;
    const delay = Math.max(1, Math.min(remaining, CHOICES_EXPIRY_MAX_DELAY_MS));
    reviewExpiryTimer = timers.setTimeout(() => {
      reviewExpiryTimer = null;
      if (stopped) return;
      // Deadline (or a bounded chunk) reached with no agent_update required: recompute at the
      // current time and, when the visible state changed, report it immediately instead of
      // waiting for a debounce/heartbeat. Still-pending chunks just re-arm in recompute().
      recompute(true);
    }, delay);
  }

  /**
   * R129: (re)arm the one lightweight timer for the earliest closed-main resurrection still in its
   * settle window. Called after every recompute with the same `atNow` clock sample used by
   * SessionTracker, so an early host callback re-arms for the exact remaining time instead of
   * dropping the reveal. The delay obeys the same 32-bit-safe chunk bound as choice-card expiry.
   * At due time recompute(true) silently reveals still-unread sessions or clears a now-read one;
   * read/re-sleep/archive/delete already cancelled this timer during their own recompute.
   */
  function scheduleResumedSettle(atNow: number, earliestRevealAt: number | null): void {
    clearResumedSettleTimer();
    if (stopped || earliestRevealAt === null) return;
    const remaining = earliestRevealAt - atNow;
    if (!Number.isFinite(remaining)) return;
    const delay = Math.max(1, Math.min(remaining, CHOICES_EXPIRY_MAX_DELAY_MS));
    resumedSettleTimer = timers.setTimeout(() => {
      resumedSettleTimer = null;
      if (stopped) return;
      recompute(true);
    }, delay);
  }

  function scheduleSnapshot(): void {
    clearSnapshotRetry();
    snapshotRetryAttempt = 0;
    if (debounceTimer !== null || stopped) return;
    debounceTimer = timers.setTimeout(() => {
      debounceTimer = null;
      void postSnapshot();
    }, DEBOUNCE_MS);
  }

  // Alert transitions (into waiting/error/completed) ride the snapshot's alert_token in ONE atomic
  // request: cancel any pending debounce/backoff and POST the freshest snapshot immediately.
  function flushImmediately(): void {
    if (debounceTimer !== null) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    clearSnapshotRetry();
    snapshotRetryAttempt = 0;
    void postSnapshot();
  }

  function recompute(immediateOnChange = false): void {
    if (stopped) return;
    // R50: one clock sample drives classification, the alert token and expiry scheduling. A second
    // `now()` read after reconcile could land on/after `expiresAt` while the classification sample
    // was still before it, dropping the re-arm for a card that was just shown as waiting.
    const atNow = now();
    const result = tracker.reconcile([...agents.values()], atNow, serverId || undefined);
    currentSessions = result.sessions;
    islandStatus.observe(currentSessions);
    // R146: a transition into an alert state OR a new actionable QA alertRevision on a session that
    // was already waiting both mint one fresh token and flush immediately (0ms, cancelling the
    // ordinary 400ms debounce). One reconcile yields at most one token/POST regardless of how many
    // agents/sources changed; an agent whose state actually changed is only in `transitions`.
    const reviewAlerts = result.reviewAlerts ?? [];
    if (result.transitions.length > 0 || reviewAlerts.length > 0) {
      for (const t of result.transitions) {
        pendingAlertSources.set(t.agent_id, t.to);
        // Latest token source for this agent is now the state transition, not an older QA refresh.
        pendingReviewAlertRevisions.delete(t.agent_id);
      }
      for (const alert of reviewAlerts) {
        pendingAlertSources.set(alert.agent_id, "waiting");
        // R146 r2 F5: remember which QA generation this same-state waiting token represents.
        pendingReviewAlertRevisions.set(alert.agent_id, alert.alertRevision);
      }
      activeAlertToken = `${atNow}-${++alertSeq}`;
      prunePendingAlerts(atNow);
      flushImmediately();
    } else {
      // R146 r2 F5: always revalidate pending same-state QA sources at this reconcile sample even
      // when nothing visibly changed (official needs_input can keep the state string "waiting").
      prunePendingAlerts(atNow);
      if (result.changed) {
        if (immediateOnChange) flushImmediately();
        else scheduleSnapshot();
      }
    }
    scheduleReviewExpiry(atNow);
    scheduleResumedSettle(atNow, result.earliestResumedRevealAt);
    if (!canReport() && !warnedDisabled) {
      warnedDisabled = true;
      log("Reporting idle: enabled/haUrl/haToken/serverId not all set");
    }
    if (canReport()) warnedDisabled = false;
  }

  type ListedPageResult = {
    entries?: unknown;
    pageInfo?: { hasMore?: unknown; nextCursor?: unknown } | null;
  } | null | undefined;

  /** R113: explicit outcome of a full directory sync so callers never infer success from a resolved promise. */
  type FullSyncResult = "committed" | "failed" | "superseded";

  /**
   * R107-r2 unified full sync: consumes a complete first page (a plain agents.list page or the
   * complete first snapshot carried by the owned directory subscription), follows cursor pages
   * while pageInfo.hasMore is truthy, validates every entry BEFORE committing, and replays the
   * realtime deltas received during the window. Any contract/pagination violation throws inside
   * the existing catch: old `agents` snapshot is preserved and reporting/heartbeat keep running.
   */
  async function runFullSync(firstPageSource: ListedPageResult | (() => Promise<ListedPageResult>)): Promise<FullSyncResult> {
    if (!daemon || stopped) return "superseded";
    const activeDaemon = daemon;
    const generation = ++listGeneration;
    const deltas = new Map<string, { kind: "upsert"; agent: AgentLike } | { kind: "remove" }>();
    listWindow = deltas;
    try {
      const collected = new Map<string, AgentLike>();
      const seenCursors = new Set<string>();
      let pageResult: ListedPageResult = typeof firstPageSource === "function"
        ? await (firstPageSource as () => Promise<ListedPageResult>)()
        : firstPageSource;
      let pageCount = 0;
      for (;;) {
        if (stopped || generation !== listGeneration) return "superseded";
        pageCount += 1;
        if (!pageResult || typeof pageResult !== "object" || !Array.isArray(pageResult.entries)) {
          throw new Error("Full-list contract violation: page is missing an entries array");
        }
        const pageInfo = pageResult.pageInfo;
        if (
          !pageInfo ||
          typeof pageInfo !== "object" ||
          Array.isArray(pageInfo) ||
          typeof pageInfo.hasMore !== "boolean"
        ) {
          throw new Error("Full-list pagination contract violation: pageInfo must be a non-null object with boolean hasMore");
        }
        for (const entry of pageResult.entries) {
          const agent = entryAgent(entry);
          if (!agent) {
            throw new Error("Full-list contract violation: entry must be wrapped as { agent } containing a snapshot object");
          }
          if (!isCompleteSnapshot(agent)) {
            const rawId = (agent as unknown as { id?: unknown }).id;
            const label = typeof rawId === "string" && rawId.length > 0 ? rawId : "<invalid>";
            throw new Error(
              `Full-list contract violation: session ${label} incomplete AgentSnapshotPayload (need id, status enum, updatedAt, pendingPermissions)`,
            );
          }
          collected.set(agent.id, agent);
        }
        // 仅当协议明示 hasMore === false 才视为完整末页；缺失/null/非布尔值已在上面拒绝。
        if (pageInfo.hasMore === false) break;
        if (pageCount >= MAX_PAGES) {
          throw new Error(`Full-list pagination contract violation: reached MAX_PAGES (${MAX_PAGES}) while hasMore remained true`);
        }
        const next = pageInfo.nextCursor;
        if (typeof next !== "string" || next.length === 0 || seenCursors.has(next)) {
          throw new Error("Full-list pagination contract violation: hasMore=true requires a fresh non-empty nextCursor");
        }
        seenCursors.add(next);
        if (stopped || generation !== listGeneration) return "superseded";
        pageResult = await activeDaemon.api.agents.list({
          page: { limit: PAGE_LIMIT, cursor: next },
          filter: { includeBackground: true },
        });
      }
      if (stopped || generation !== listGeneration) return "superseded";
      // R107（240-N/r2）：真实 Paseo 0.22.4 的分页条目已是完整 AgentSnapshotPayload，直接采用，
      // 不再逐会话调用 PaseoAgentHandle.refresh()（消除 N+1 RPC，也不存在“刷新瞬时失败降级”）。
      // 所有页全部校验通过后才原子替换 agents；归档会话按真实协议不出现在默认列表中（列表缺省
      // 即在全量替换时清除），closed 且未归档条目同样是完整快照，落库后由主会话过滤排除。
      agents.clear();
      for (const [id, agent] of collected) agents.set(id, agent);
      // G2-RPT-02: replay the deltas that arrived during this sync's window, in arrival order, so
      // older list pages/snapshots never overwrite a newer realtime upsert or resurrect a removed one.
      for (const [id, delta] of deltas) {
        if (delta.kind === "upsert") agents.set(id, delta.agent);
        else agents.delete(id);
      }
      if (listFailStreak > 0) {
        log(`Full list recovered after ${listFailStreak} failure(s)`);
        listFailStreak = 0;
      }
      // 派单 143-A RPT02：只在 firstListSucceeded 由 false→true 的首次成功记录“盲窗刚关闭”，
      // 后续稳态 fullList 成功不得再次补发或重置 3s/8s/15s 重试预算。
      const closedFirstListBlindWindow = !firstListSucceeded;
      firstListSucceeded = true; // G1-10: a completed full list is a known count (even when empty)
      recompute();
      // RPT-R1 (dispatch 140-B): alert transitions consumed during the first-list blind window
      // (applyUpdate -> recompute while firstListSucceeded=false) already set an unconfirmed token
      // whose flushImmediately() was silently gated by postSnapshot. recompute() above sees no NEW
      // transition, so without this flush the token waited for the 60s heartbeat. Deliver it now.
      // Single-flight guard: an in-flight POST either already carries this token (sentToken is read
      // at POST start) or a newer token queued mid-flight marked snapshotDirty via flushImmediately,
      // so skipping here can neither lose nor duplicate the delivery. prunePendingAlerts() inside
      // recompute() has already rolled the token back for viewed/recovered alerts (no back-send).
      if (closedFirstListBlindWindow && activeAlertToken !== confirmedAlertToken && !snapshotInFlight) flushImmediately();
      return "committed";
    } catch (err) {
      // A transient RPC/contract error must not become an uncaught rejection or block the heartbeat /
      // subscription rebuild; redacted + capped + throttled (G2-8). A superseded or stopped run
      // stays silent (G2-RPT-02).
      if (stopped || generation !== listGeneration) return "superseded";
      listFailStreak += 1;
      if (shouldLogFailure(listFailStreak)) log(`Full list failed (x${listFailStreak}): ${cappedDetail(err)}`);
      return "failed";
    } finally {
      if (listWindow === deltas) listWindow = null;
    }
  }

  /** Plain (non-subscription) full sync: fallback tick/recovery path, one paginated round. */
  async function fullList(): Promise<void> {
    if (!daemon || stopped) return;
    const activeDaemon = daemon;
    const result = await runFullSync(() => activeDaemon.api.agents.list({
      page: { limit: PAGE_LIMIT },
      filter: { includeBackground: true },
    }));
    // R113: a plain fallback reconciliation that fully committed while the established directory
    // subscription is still alive (the error callback tears it down to null) restores health, so
    // the 45s tick stops repeating and later replays are trusted again. Failed or superseded runs
    // never write health; a newer generation owns the outcome.
    if (result === "committed") markSubscriptionHealthy();
  }

  function applyUpdate(message: { type?: string; payload?: unknown }): void {
    if (stopped || message.type !== "agent_update") return;
    const payload = message.payload as { kind?: string; agent?: AgentLike; agentId?: string } | null;
    if (!payload) return;
    if (payload.kind === "upsert" && payload.agent && typeof payload.agent.id === "string") {
      agents.set(payload.agent.id, payload.agent);
      // G2-RPT-02: record the delta for any in-flight fullList pagination window so its refill
      // replays this newer value instead of overwriting it with a stale page.
      listWindow?.set(payload.agent.id, { kind: "upsert", agent: payload.agent });
      // G2-RPT-01 rework (134-A): a valid upsert is healthy directory data — the same health
      // criterion as the snapshot callback (resubDelay = 5000). Reset the runtime-error streak.
      resetSubErrorStreak();
      recompute();
    } else if (payload.kind === "remove" && typeof payload.agentId === "string") {
      // Record even when the agent is not currently known: a stale page must not resurrect it.
      listWindow?.set(payload.agentId, { kind: "remove" });
      // G2-RPT-01 rework (134-A): a valid remove is healthy directory data too.
      resetSubErrorStreak();
      if (agents.delete(payload.agentId)) recompute();
    }
  }

  async function subscribeDirectory(): Promise<void> {
    // G2-2: single-flight. A tick arriving while a rebuild RPC is in flight only sets a pending
    // flag; the settle path re-runs once if still unsubscribed, so no concurrent/leaked subscription.
    if (!daemon || stopped || subscription) return;
    if (subscribing) { resubPending = true; return; }
    subscribing = true;
    try {
      const result = await daemon.api.agents.list({
        subscribe: {},
        page: { limit: PAGE_LIMIT },
        filter: { includeBackground: true },
      });
      if (stopped) {
        void result.subscription?.release().catch(() => {});
        return;
      }
      if (!result.subscription) {
        // G2-7: no longer silent — throttled redacted log + the same backoff as the throw path so
        // the fallback tick does not spin every 45s against a contract-violating host.
        subHealthy = false;
        subEstablishFailures += 1;
        const count = subEstablishFailures;
        if (count === 1 || count % 10 === 0) log(`Directory subscription unavailable (x${count}): host returned no subscription`);
        nextResubAt = now() + resubDelay;
        resubDelay = Math.min(resubDelay * 2, 30_000);
        return;
      }
      const established = result.subscription;
      subscription = established;
      // R107-r2: real OwnedSubscription.subscribe(observer) synchronously replays the complete
      // initial snapshot (and again after a silent transport reconnect). Consume that snapshot
      // directly through the same validated, delta-replaying full sync; never run an extra plain
      // fullList() before subscribing. Only later snapshot replays (reconnect) or an unhealthy
      // fallback tick trigger another full sync.
      // R113: a delivered snapshot (initial replay or silent-reconnect replay) is only the first
      // page of a directory sync. Health is never granted on delivery or on "await initial.task"
      // completion; it is granted only when THIS still-current subscription's sync actually
      // commits every page. If a continuation page fails, the established listener stays attached
      // (incremental updates are not lost) while subHealthy remains false so the 45s fallback tick
      // runs plain fullList(); that later commit restores health. A superseded run defers to the
      // newest generation and never writes health itself.
      const syncSnapshot = (firstPage: ListedPageResult): Promise<void> => runFullSync(firstPage).then((syncResult) => {
        if (syncResult === "committed") markSubscriptionHealthy(established);
      });
      const initial: { task: Promise<void> | null } = { task: null };
      let capturingInitialReplay = true;
      try {
        observerCleanup = established.subscribe({
          snapshot: (snapshot) => {
            // r3：旧/已失效订阅的迟到回放不得把当前实例误标为健康或触发额外同步。
            if (stopped || subscription !== established) return;
            // R113: health is revoked until this run proves the directory complete and commits, so
            // a failed multi-page continuation can never leave the fallback tick short-circuited.
            subHealthy = false;
            // G1-RPT-01/RPT-R1: only a successful paginated runFullSync() may open
            // firstListSucceeded (and flush blind-window alerts) after real entries land in `agents`.
            const task = syncSnapshot(snapshot as ListedPageResult);
            if (capturingInitialReplay && initial.task === null) initial.task = task;
          },
          update: (message) => applyUpdate(message as { type?: string; payload?: unknown }),
          error: () => {
            // 已被新订阅替换的旧实例迟到 error 不得拆掉当前订阅；当前实例首次 error 后
            // subscription 已为 null，后续重复 error 仍沿用既有节流/退避语义。
            if (stopped || (subscription !== null && subscription !== established)) return;
            subHealthy = false;
            observerCleanup?.();
            observerCleanup = null;
            const lost = subscription;
            subscription = null;
            void lost?.release().catch(() => {});
            nextResubAt = now() + resubDelay;
            resubDelay = Math.min(resubDelay * 2, 30_000);
            // G2-RPT-01 (dispatch 134-A): throttle the runtime error log exactly like establishment
            // failures (first + every 10th); only healthy snapshot/update data resets the streak
            // (mere re-establishment does NOT — that would double the log volume under real flapping).
            subErrorFailures += 1;
            if (shouldLogFailure(subErrorFailures)) {
              log(`Directory subscription failed (x${subErrorFailures}); falling back to periodic list`);
            }
          },
        });
      } catch (err) {
        const lost = subscription;
        subscription = null;
        observerCleanup = null;
        void lost?.release().catch(() => {});
        throw err;
      } finally {
        capturingInitialReplay = false;
      }
      if (initial.task) await initial.task;
      else await syncSnapshot(result as ListedPageResult);
      // R113/r3: health (subHealthy, subEstablishFailures, resubDelay and the runtime-error streak)
      // is written only by markSubscriptionHealthy() after a committed sync of this still-current
      // subscription. If the subscription errored or was replaced while the multi-page first
      // snapshot was in flight, `subscription` is null or a newer instance, so neither a late
      // commit nor a superseded result can write subHealthy=true here.
    } catch (err) {
      subHealthy = false;
      // B1-4 (dispatch 44-Y): establishment failures must not be silent. Log a redacted,
      // length-capped message throttled by failure count (first, then every 10th); a
      // successful establishment resets the streak. Fallback tick / resubscribe unchanged.
      subEstablishFailures += 1;
      const count = subEstablishFailures;
      if (count === 1 || count % 10 === 0) {
        log(`Directory subscription establish failed (x${count}): ${cappedDetail(err)}`);
      }
      nextResubAt = now() + resubDelay;
      resubDelay = Math.min(resubDelay * 2, 30_000);
    } finally {
      subscribing = false;
      if (resubPending) {
        resubPending = false;
        if (!stopped && !subscription) void subscribeDirectory();
      }
    }
  }

  // R2-G2-03 (dispatch 65-B, C4): settings.read() is an RPC (SDK settings.js defineRpc) and rejects
  // on transport failure. Degrade like dsh SettingsGate read_error: keep the last good config, log a
  // redacted+capped+throttled reason, and never let start()/the settings callback escape an
  // unhandledRejection. A later successful read restores normal gating and resets the streak.
  let settingsReadFailStreak = 0;
  async function readConfig(): Promise<void> {
    let state: Awaited<ReturnType<typeof settings.read>>;
    try {
      state = await settings.read();
    } catch (err) {
      settingsReadFailStreak += 1;
      if (shouldLogFailure(settingsReadFailStreak)) log(`Settings read failed (x${settingsReadFailStreak}): ${cappedDetail(err)}`);
      return;
    }
    settingsReadFailStreak = 0;
    if (state.status === "ready") {
      const v = state.values;
      config = {
        enabled: v.enabled !== false,
        haUrl: typeof v.haUrl === "string" ? v.haUrl.trim() : "",
        haToken: typeof v.haToken === "string" ? v.haToken.trim() : "",
        hostLabel: (typeof v.hostLabel === "string" && v.hostLabel.trim()) ? v.hostLabel.trim() : (defaultHostLabel || hostname()),
      };
    }
  }

  // Bounded backoff reconnect: a failed first connect must not leave the plugin nominally running
  // but silently deaf (no heartbeat, no subscription). Keep retrying 2s/5s/10s/30s (capped) until
  // connect succeeds or stop() is called.
  async function attemptConnect(): Promise<void> {
    if (stopped) return;
    try {
      daemon = await connect(stopController.signal);
      connectFailStreak = 0;
    } catch (err) {
      // 派单 143-A RPT01：stop() 主动 abort 使真实 SDK connect() 拒绝是正常取消，不记失败、不排重试。
      if (stopped) return;
      connectFailStreak += 1;
      if (shouldLogFailure(connectFailStreak)) log(`Daemon connect failed (x${connectFailStreak}): ${cappedDetail(err)}`);
      if (!stopped) {
        const delay = CONNECT_RETRY_DELAYS_MS[Math.min(connectAttempt++, CONNECT_RETRY_DELAYS_MS.length - 1)];
        connectRetryTimer = timers.setTimeout(() => {
          connectRetryTimer = null;
          void attemptConnect();
        }, delay);
      }
      return;
    }
    if (stopped) {
      await daemon.close().catch(() => {});
      daemon = null;
      return;
    }
    connectAttempt = 0;
    // R107-r2: 建立目录订阅即消费其同步回放的完整首快照（含分页续翻与校验提交），不再先重复跑
    // 一轮 fullList()；仅当宿主不提供订阅/建立失败时用普通分页全量兜底。
    await subscribeDirectory();
    if (stopped) return;
    if (!subscription) await fullList();
    if (!stopped && heartbeatTimer === null) {
      heartbeatTimer = timers.setInterval(() => void postSnapshot(), HEARTBEAT_MS);
    }
    if (!stopped && tickTimer === null) {
      tickTimer = timers.setInterval(() => {
        if (stopped) return;
        if (subHealthy) return;
        if (!subscription && now() >= nextResubAt) {
          // 退避到点：重建订阅由首快照完成本轮全量对账；只有重建失败（无订阅）才补普通全量。
          void (async () => {
            if (stopped) return;
            await subscribeDirectory();
            if (stopped) return;
            if (!subscription) await fullList();
          })();
          return;
        }
        void fullList();
      }, FALLBACK_TICK_MS);
    }
    log(`Reporter started; server=${serverId} slug=${slug} sessions=${currentSessions.length}`);
  }

  function start(): Promise<void> {
    activeStart = (async () => {
      firstListSucceeded = false; // G1-10: every start begins with no known count
      clearReviewExpiryTimer();
      clearResumedSettleTimer();
      // R227 S-B9: identity comes only from the host-injected server.host.id. Without it the
      // reporter is fail-closed: no daemon connect, no polling, no fallback file read, one warning.
      if (!serverId) {
        log(redactSensitive("Reporter idle: missing server.host.id (reporting disabled, fail-closed)"));
        return;
      }
      await readConfig();
      await attemptConnect();
    })();
    return activeStart;
  }

  const removeSettingsListener = settings.subscribe(() => {
    void readConfig().then(() => {
      if (canReport()) scheduleSnapshot();
    });
  });

  /**
   * A-01 (dispatch 207-A / audit-205-a): ordered, bounded, idempotent asynchronous teardown.
   * The synchronous prefix still clears every reporter timer/listener, refuses new sampling and
   * aborts an in-flight snapshot POST immediately (G2-RPT-03). The returned Promise<void> then:
   *   1. signals best-effort directory release (routed/origin API dispose below awaits the same
   *      memoized SDK handle while the origin is still open and connected),
   *   2. awaits daemon.close() (relay: routed API release -> origin API release -> origin lean
   *      client close; local: origin API release -> lean client close), and
   *   3. awaits an in-flight start()/connect cancellation within a bounded budget.
   * All SDK cleanup failures (e.g. transport already gone) are consumed here and in daemon/relay:
   * stop() never rejects, so legacy synchronous callers that ignore the returned promise cannot
   * produce an unhandledRejection; repeated calls return the same promise.
   */
  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopped = true;
    firstListSucceeded = false; // G1-10: stop drops the known-count gate with the rest of the state
    removeSettingsListener();
    clearConnectRetry();
    clearReviewExpiryTimer();
    clearResumedSettleTimer();
    clearSnapshotRetry();
    if (debounceTimer !== null) timers.clearTimeout(debounceTimer);
    if (heartbeatTimer !== null) timers.clearInterval(heartbeatTimer);
    if (tickTimer !== null) timers.clearInterval(tickTimer);
    debounceTimer = heartbeatTimer = tickTimer = null;
    snapshotDirty = false;
    observerCleanup?.();
    observerCleanup = null;
    const releasingSubscription = subscription;
    subscription = null;
    const closingDaemon = daemon;
    daemon = null;
    stopController.abort(); // G2-RPT-03: aborts any in-flight snapshot POST immediately
    listGeneration += 1; // G2-RPT-02: invalidate any in-flight pagination and clear its window
    listWindow = null;
    agents.clear();
    const startTask = activeStart;
    stopPromise = (async () => {
      if (releasingSubscription) {
        try {
          void Promise.resolve(releasingSubscription.release()).catch(() => {});
        } catch {
          // A disconnected SDK handle may throw synchronously during cleanup; it is swallowed.
        }
      }
      const waits: Promise<unknown>[] = [];
      if (closingDaemon) {
        waits.push((async () => {
          try {
            await closingDaemon.close();
          } catch {
            // Daemon/relay teardown already captures cleanup errors; never reject stop().
          }
        })());
      }
      if (startTask) waits.push(settleWithin(startTask, STOP_TEARDOWN_BUDGET_MS));
      await Promise.allSettled(waits);
    })().catch(() => {});
    return stopPromise;
  }

  return { start, stop };
}
