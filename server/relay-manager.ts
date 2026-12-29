import type { PluginSettings } from "@getpaseo/plugin/server";
import { reporterSettings } from "../shared/settings.ts";
import type { LocalDaemon } from "./daemon.ts";
import { connectRoutedDaemon, parseRelayHosts, type RelayHost } from "./relay.ts";
import { createReporter } from "./reporter.ts";
import { cappedDetail, redactSensitive, shouldLogFailure } from "./log-hygiene.ts";

type ReporterSettings = PluginSettings<typeof reporterSettings.schema>;

export interface RelayManagerDeps {
  settings: ReporterSettings;
  log: (message: string) => void;
  /**
   * R227 S-B9 (Paseo 0.23.0): the local daemon identity injected as `server.host.id`. Relay
   * targets are never relayed when they equal this id; a missing/blank id is fail-closed.
   */
  localServerId?: string;
  /** Test injection points; production uses the real routing / reporter implementations. */
  connectRouted?: (serverId: string, signal: AbortSignal) => Promise<LocalDaemon>;
  createReporterImpl?: typeof createReporter;
}

interface RelayInstance {
  /** A-01: reporter.stop() is an idempotent never-rejecting Promise<void>; legacy void is accepted. */
  reporter: { start: () => Promise<void>; stop: () => void | Promise<void> };
  label: string;
}

/**
 * Keeps one createReporter instance per configured relay host, in sync with the
 * `relayHosts` setting:
 * - added entries start a new instance (target serverId/slug, configured label,
 *   local haUrl/haToken/enabled, writer `reporter` attribute = local serverId);
 * - removed entries stop their instance; a label change restarts the instance;
 * - the local host id (server.host.id) is never relayed (single writer per sensor);
 * - stop() (plugin unload) stops every instance WITHOUT any HA write — the
 *   reporter's stop path issues no POST, so disabling/unloading never overwrites
 *   another writer's sensor state.
 * Reconciles are serialized so rapid settings changes cannot interleave.
 * R227 S-B9: the local identity is injected synchronously by the entry from
 * `server.host.id`. There is no host file read, no late-identity re-read and no
 * identity polling timer: an absent id fails closed with one sanitized warning
 * per instance and zero relay instances.
 */
export function createRelayManager(deps: RelayManagerDeps) {
  const { settings, log } = deps;
  const connectRouted = deps.connectRouted ?? connectRoutedDaemon;
  const createReporterImpl = deps.createReporterImpl ?? createReporter;
  const localServerId = typeof deps.localServerId === "string" ? deps.localServerId.trim() : "";
  const instances = new Map<string, RelayInstance>();
  /** A-01: teardown promises already started by reconcile removals/restarts, awaited by stop(). */
  const stopping = new Set<Promise<void>>();
  let stopPromise: Promise<void> | null = null;
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();
  // R2-G2-04 (dispatch 65-B, C2): consecutive reconcile failures throttle their log (first + every
  // 10th); a successful reconcile resets the streak.
  let reconcileFailStreak = 0;
  // The missing-identity notice is logged once per manager instance (never per reconcile); the
  // identity is static for the lifetime of the daemon, so there is no idle episode to reset.
  let localIdentityIdleLogged = false;
  // RPT-R2 (dispatch 140-B): the settings-not-ready notice follows an episode contract —
  // once per failure episode while settings remain invalid; a ready read resets the episode so a
  // later failure logs again.
  let settingsNotReadyLogged = false;
  // RPT-R2 (dispatch 140-B): the local-host skip notice is logged once per skip episode, not on
  // every reconcile while the config keeps the local entry. Removing the entry ends the episode;
  // re-adding it logs again.
  const localSkipLogged = new Set<string>();

  /**
   * A-01: starts one instance teardown synchronously (preserving legacy event ordering for sync
   * test doubles) and tracks it. The returned promise never rejects even if a custom reporter.stop
   * throws/rejects; it resolves only after that reporter's own bounded ordered cleanup settles.
   */
  function stopInstance(instance: RelayInstance): Promise<void> {
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(instance.reporter.stop()).then(() => undefined, () => undefined);
    } catch {
      pending = Promise.resolve();
    }
    stopping.add(pending);
    void pending.finally(() => { stopping.delete(pending); });
    return pending;
  }

  // Relay instances share the local settings document (enabled/haUrl/haToken gate
  // them exactly like the local instance); only hostLabel is overridden with the
  // configured display name.
  function labelSettings(label: string): ReporterSettings {
    return {
      read: async () => {
        const state = await settings.read();
        return state.status === "ready"
          ? { ...state, values: { ...state.values, hostLabel: label } }
          : state;
      },
      subscribe: (listener) => settings.subscribe(listener),
    };
  }

  async function reconcile(): Promise<void> {
    if (stopped) return;
    // R227 S-B9: fail-closed. No host-internal file read and no periodic re-read: the identity is
    // supplied once by the entry point from server.host.id.
    if (!localServerId) {
      if (!localIdentityIdleLogged) {
        log(redactSensitive("Relay idle: local host identity unavailable (server.host.id missing, fail-closed)"));
        localIdentityIdleLogged = true;
      }
      return;
    }
    const state = await settings.read();
    if (stopped) return;
    if (state.status !== "ready") {
      if (!settingsNotReadyLogged) {
        log("Relay reconcile skipped: settings not ready");
        settingsNotReadyLogged = true;
      }
      return;
    }
    settingsNotReadyLogged = false;
    const wanted = new Map<string, RelayHost>();
    const entries = parseRelayHosts(state.values.relayHosts);
    const present = new Set(entries.map((entry) => entry.serverId));
    for (const id of [...localSkipLogged]) {
      if (!present.has(id)) localSkipLogged.delete(id);
    }
    for (const entry of entries) {
      if (entry.serverId === localServerId) {
        if (!localSkipLogged.has(entry.serverId)) {
          log(`Relay skip: ${entry.serverId} is the local host (single writer per sensor)`);
          localSkipLogged.add(entry.serverId);
        }
        continue;
      }
      wanted.set(entry.serverId, entry);
    }
    for (const [serverId, instance] of [...instances]) {
      const next = wanted.get(serverId);
      if (next && next.label === instance.label) continue;
      instances.delete(serverId);
      const pendingStop = stopInstance(instance);
      log(next
        ? `Relay instance restarting (label changed): ${serverId}`
        : `Relay instance stopped: ${serverId}`);
      // A-01: serialize removal/restart with the instance's own ordered bounded teardown
      // (routed API release -> origin API release -> origin lean client close) before starting
      // any replacement instance or resolving this reconcile.
      await pendingStop;
      if (stopped) return;
    }
    if (stopped) return;
    for (const [serverId, entry] of wanted) {
      if (instances.has(serverId)) continue;
      if (stopped) break;
      const reporter = createReporterImpl({
        settings: labelSettings(entry.label),
        log: (message) => log(`[relay ${serverId}] ${message}`),
        connect: (signal) => connectRouted(serverId, signal),
        serverId,
        reporterServerId: localServerId,
      });
      instances.set(serverId, { reporter, label: entry.label });
      log(`Relay instance starting: server=${serverId} label=${redactSensitive(entry.label)}`);
      void reporter.start().catch((err) =>
        log(`[relay ${serverId}] start failed: ${cappedDetail(err)}`));
    }
  }

  function enqueue(): void {
    queue = queue.then(reconcile).then(() => { reconcileFailStreak = 0; }).catch((err) => {
      reconcileFailStreak += 1;
      if (shouldLogFailure(reconcileFailStreak)) log(`Relay reconcile failed (x${reconcileFailStreak}): ${cappedDetail(err)}`);
    });
  }

  const removeSettingsListener = settings.subscribe(() => enqueue());

  /**
   * A-01: asynchronous bounded stop. Synchronously marks stopped, clears the settings
   * subscription and initiates every active instance's stop; returns a memoized never-rejecting
   * Promise<void> that settles after all instances (and any reconcile-initiated removal already
   * in flight) finish their own bounded ordered cleanup. Legacy sync callers ignoring the
   * returned promise see no unhandledRejection.
   */
  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopped = true;
    removeSettingsListener();
    const active = [...instances.values()];
    instances.clear();
    const closing: Promise<void>[] = [];
    for (const instance of active) closing.push(stopInstance(instance));
    for (const pending of stopping) closing.push(pending);
    stopPromise = Promise.allSettled(closing).then(() => undefined);
    return stopPromise;
  }

  return {
    start: enqueue,
    stop,
    /** Inspection helper (tests): currently managed relay serverIds. */
    list: (): string[] => [...instances.keys()],
  };
}
