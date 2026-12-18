import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { PluginSettings } from "@getpaseo/plugin/server";
import type { OwnedSubscription, PaseoAgentListResult } from "@getpaseo/client";
import { reporterSettings } from "../shared/settings.ts";
import type { IslandSession } from "../shared/types.ts";
import type { AgentLike } from "./agent-fields.ts";
import { connectLocalDaemon, paseoHome, type LocalDaemon } from "./daemon.ts";
import { buildSnapshotAttributes, buildTransitionPayload } from "./payload.ts";
import { hostSlug } from "./slug.ts";
import { SessionTracker, type Transition } from "./transitions.ts";

const PAGE_LIMIT = 200;
const MAX_PAGES = 50;
export const DEBOUNCE_MS = 1000;
export const HEARTBEAT_MS = 60_000;
const FALLBACK_TICK_MS = 45_000;
export const SNAPSHOT_RETRY_DELAYS_MS = [3_000, 8_000, 15_000] as const;
export const TRANSITION_RETRY_MS = 3_000;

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
  readServerId?: () => Promise<string>;
}

interface Config {
  enabled: boolean;
  haUrl: string;
  haToken: string;
  hostLabel: string;
}

function entryAgent(entry: unknown): AgentLike | null {
  const wrapped = (entry as { agent?: AgentLike } | null)?.agent;
  const agent = wrapped ?? (entry as AgentLike | null);
  return agent && typeof agent.id === "string" ? agent : null;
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
  const readServerId = deps.readServerId ?? (async () => {
    try {
      return (await readFile(join(paseoHome(), "server-id"), "utf8")).trim();
    } catch {
      return "";
    }
  });

  const tracker = new SessionTracker();
  const agents = new Map<string, AgentLike>();
  let stopped = false;
  let daemon: LocalDaemon | null = null;
  let subscription: OwnedSubscription<PaseoAgentListResult> | null = null;
  let observerCleanup: (() => void) | null = null;
  let subHealthy = false;
  let serverId = "";
  let slug = "";
  let config: Config = { enabled: true, haUrl: "", haToken: "", hostLabel: "" };
  let currentSessions: IslandSession[] = [];
  let debounceTimer: unknown = null;
  let snapshotRetryTimer: unknown = null;
  let snapshotRetryAttempt = 0;
  const transitionRetryTimers = new Set<unknown>();
  let heartbeatTimer: unknown = null;
  let tickTimer: unknown = null;
  let nextResubAt = 0;
  let resubDelay = 5000;
  let warnedDisabled = false;
  let stopController: AbortController | null = null;

  const base = () => config.haUrl.replace(/\/+$/, "");
  const canReport = () => !stopped && config.enabled && !!base() && !!config.haToken && !!serverId;

  async function postJson(path: string, body: unknown): Promise<boolean> {
    const url = base() + path;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.haToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        log(`HA POST ${path} -> HTTP ${res.status}`);
        return false;
      }
      return true;
    } catch (err) {
      log(`HA POST ${path} failed: ${(err as Error)?.name ?? "error"}`);
      return false;
    }
  }

  async function postSnapshot(): Promise<void> {
    if (!canReport()) return;
    clearSnapshotRetry();
    const attributes = buildSnapshotAttributes(serverId, config.hostLabel, currentSessions, new Date(now()).toISOString());
    const ok = await postJson(`/api/states/sensor.paseo_island_${slug}`, { state: String(currentSessions.length), attributes });
    if (ok) {
      snapshotRetryAttempt = 0;
      clearSnapshotRetry();
      return;
    }
    // Fast bounded backoff; each retry re-reads currentSessions so a stale snapshot is never re-sent.
    // After the last attempt the 60s heartbeat remains the fallback.
    if (!stopped && canReport() && debounceTimer === null && snapshotRetryTimer === null && snapshotRetryAttempt < SNAPSHOT_RETRY_DELAYS_MS.length) {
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

  async function postTransition(t: Transition, allowRetry = true): Promise<void> {
    if (!canReport()) return;
    const ok = await postJson("/api/events/paseo_island_transition", buildTransitionPayload(serverId, config.hostLabel, t));
    if (!ok && allowRetry && !stopped && canReport()) {
      // One same-state retry: only re-send if the session is still in the exact target state,
      // so a recovered/already-read session never gets a late duplicate alert.
      const handle = timers.setTimeout(() => {
        transitionRetryTimers.delete(handle);
        if (stopped || !canReport()) return;
        if (!currentSessions.some((s) => s.id === t.agent_id && s.state === t.to)) return;
        void postTransition(t, false);
      }, TRANSITION_RETRY_MS);
      transitionRetryTimers.add(handle);
    }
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

  // Alert transitions (into waiting/error/completed) must reach HA on the same tick as a
  // fresh snapshot: cancel any pending debounce/backoff, POST the snapshot first, and only
  // then fire the transition events. Re-check each transition against the live sessions so a
  // session that was viewed or recovered while the snapshot was in flight never gets a late alert.
  async function flushWithTransitions(transitions: readonly Transition[]): Promise<void> {
    if (debounceTimer !== null) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    clearSnapshotRetry();
    snapshotRetryAttempt = 0;
    await postSnapshot();
    if (stopped || !canReport()) return;
    for (const t of transitions) {
      if (currentSessions.some((s) => s.id === t.agent_id && s.state === t.to)) {
        void postTransition(t);
      }
    }
  }

  function recompute(): void {
    if (stopped) return;
    const result = tracker.reconcile([...agents.values()], now());
    currentSessions = result.sessions;
    if (result.transitions.length > 0) {
      void flushWithTransitions(result.transitions);
    } else if (result.changed) {
      scheduleSnapshot();
    }
    if (!canReport() && !warnedDisabled) {
      warnedDisabled = true;
      log("Reporting idle: enabled/haUrl/haToken/serverId not all set");
    }
    if (canReport()) warnedDisabled = false;
  }

  async function fullList(): Promise<void> {
    if (!daemon || stopped) return;
    const collected = new Map<string, AgentLike>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (stopped) return;
      if (cursor !== undefined) seen.add(cursor);
      const result = await daemon.api.agents.list({
        page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        filter: { includeBackground: true },
      });
      for (const entry of result.entries) {
        const agent = entryAgent(entry);
        if (agent) collected.set(agent.id, agent);
      }
      const next = result.pageInfo.nextCursor;
      if (!result.pageInfo.hasMore || !next || seen.has(next)) break;
      cursor = next;
    }
    if (stopped) return;
    agents.clear();
    for (const [id, agent] of collected) agents.set(id, agent);
    recompute();
  }

  function applyUpdate(message: { type?: string; payload?: unknown }): void {
    if (stopped || message.type !== "agent_update") return;
    const payload = message.payload as { kind?: string; agent?: AgentLike; agentId?: string } | null;
    if (!payload) return;
    if (payload.kind === "upsert" && payload.agent && typeof payload.agent.id === "string") {
      agents.set(payload.agent.id, payload.agent);
      recompute();
    } else if (payload.kind === "remove" && typeof payload.agentId === "string") {
      if (agents.delete(payload.agentId)) recompute();
    }
  }

  async function subscribeDirectory(): Promise<void> {
    if (!daemon || stopped || subscription) return;
    try {
      const result = await daemon.api.agents.list({ subscribe: {}, filter: { includeBackground: true } });
      if (stopped) {
        void result.subscription?.release().catch(() => {});
        return;
      }
      if (!result.subscription) {
        subHealthy = false;
        return;
      }
      subscription = result.subscription;
      observerCleanup = result.subscription.subscribe({
        snapshot: () => {
          subHealthy = true;
          resubDelay = 5000;
          void fullList();
        },
        update: (message) => applyUpdate(message as { type?: string; payload?: unknown }),
        error: () => {
          subHealthy = false;
          observerCleanup?.();
          observerCleanup = null;
          subscription = null;
          nextResubAt = now() + resubDelay;
          resubDelay = Math.min(resubDelay * 2, 30_000);
          log("Directory subscription failed; falling back to periodic list");
        },
      });
      subHealthy = true;
    } catch {
      subHealthy = false;
      nextResubAt = now() + resubDelay;
      resubDelay = Math.min(resubDelay * 2, 30_000);
    }
  }

  async function readConfig(): Promise<void> {
    const state = await settings.read();
    if (state.status === "ready") {
      const v = state.values;
      config = {
        enabled: v.enabled !== false,
        haUrl: typeof v.haUrl === "string" ? v.haUrl.trim() : "",
        haToken: typeof v.haToken === "string" ? v.haToken.trim() : "",
        hostLabel: (typeof v.hostLabel === "string" && v.hostLabel.trim()) ? v.hostLabel.trim() : hostname(),
      };
    }
  }

  async function start(): Promise<void> {
    serverId = await readServerId();
    slug = serverId ? hostSlug(serverId) : "";
    await readConfig();
    const controller = new AbortController();
    stopController = controller;
    try {
      daemon = await connect(controller.signal);
    } catch (err) {
      log(`Daemon connect failed: ${(err as Error)?.name ?? "error"}`);
      return;
    }
    if (stopped) {
      await daemon.close().catch(() => {});
      daemon = null;
      return;
    }
    await fullList();
    await subscribeDirectory();
    heartbeatTimer = timers.setInterval(() => void postSnapshot(), HEARTBEAT_MS);
    tickTimer = timers.setInterval(() => {
      if (stopped || subHealthy) return;
      void fullList();
      if (now() >= nextResubAt) void subscribeDirectory();
    }, FALLBACK_TICK_MS);
    log(`Reporter started; server=${serverId || "unknown"} slug=${slug || "none"} sessions=${currentSessions.length}`);
  }

  const removeSettingsListener = settings.subscribe(() => {
    void readConfig().then(() => {
      if (canReport()) scheduleSnapshot();
    });
  });

  function stop(): void {
    stopped = true;
    removeSettingsListener();
    clearSnapshotRetry();
    for (const h of transitionRetryTimers) timers.clearTimeout(h);
    transitionRetryTimers.clear();
    if (debounceTimer !== null) timers.clearTimeout(debounceTimer);
    if (heartbeatTimer !== null) timers.clearInterval(heartbeatTimer);
    if (tickTimer !== null) timers.clearInterval(tickTimer);
    debounceTimer = heartbeatTimer = tickTimer = null;
    observerCleanup?.();
    observerCleanup = null;
    void subscription?.release().catch(() => {});
    subscription = null;
    stopController?.abort();
    void daemon?.close().catch(() => {});
    daemon = null;
    agents.clear();
  }

  return { start, stop };
}
