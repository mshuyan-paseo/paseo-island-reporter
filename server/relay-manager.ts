import type { PluginSettings } from "@getpaseo/plugin/server";
import { reporterSettings } from "../shared/settings.ts";
import type { LocalDaemon } from "./daemon.ts";
import { connectRoutedDaemon, parseRelayHosts, type RelayHost } from "./relay.ts";
import { createReporter, FALLBACK_TICK_MS, readLocalServerId } from "./reporter.ts";
import { cappedDetail, shouldLogFailure } from "./log-hygiene.ts";

type ReporterSettings = PluginSettings<typeof reporterSettings.schema>;

/** Only the periodic server-id re-read needs a timer; injectable for deterministic tests. */
type RelayTimers = {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

export interface RelayManagerDeps {
  settings: ReporterSettings;
  log: (message: string) => void;
  /** Test injection points; production uses the real routing / reporter / server-id read. */
  connectRouted?: (serverId: string, signal: AbortSignal) => Promise<LocalDaemon>;
  createReporterImpl?: typeof createReporter;
  readLocalServerIdImpl?: () => Promise<string>;
  timers?: RelayTimers;
}

interface RelayInstance {
  reporter: { start: () => Promise<void>; stop: () => void };
  label: string;
}

/**
 * Keeps one createReporter instance per configured relay host, in sync with the
 * `relayHosts` setting:
 * - added entries start a new instance (target serverId/slug, configured label,
 *   local haUrl/haToken/enabled, writer `reporter` attribute = local serverId);
 * - removed entries stop their instance; a label change restarts the instance;
 * - the local serverId is never relayed (single writer per sensor);
 * - stop() (plugin unload) stops every instance WITHOUT any HA write — the
 *   reporter's stop path issues no POST, so disabling/unloading never overwrites
 *   another writer's sensor state.
 * Reconciles are serialized so rapid settings changes cannot interleave.
 * A local server-id that was absent at boot is re-read on a periodic tick (O1,
 * symmetric with the local reporter's G2-9 fallback tick), so a late identity
 * un-deafens relay reporting even when no settings change ever arrives; the tick
 * is cleared as soon as the identity is known and on stop().
 */
export function createRelayManager(deps: RelayManagerDeps) {
  const { settings, log } = deps;
  const connectRouted = deps.connectRouted ?? connectRoutedDaemon;
  const createReporterImpl = deps.createReporterImpl ?? createReporter;
  const readLocal = deps.readLocalServerIdImpl ?? readLocalServerId;
  const timers = deps.timers ?? {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
  const instances = new Map<string, RelayInstance>();
  let stopped = false;
  let localServerId = "";
  let queue: Promise<void> = Promise.resolve();
  // R2-G2-04 (dispatch 65-B, C2): consecutive reconcile failures throttle their log (first + every
  // 10th); a successful reconcile resets the streak.
  let reconcileFailStreak = 0;
  // O1 (dispatch 137-D): periodic re-read of a local server-id that was absent at boot, symmetric
  // with the local reporter's G2-9 fallback tick (reporter.ts ensureServerId). Without it a late
  // server-id plus no settings change left relay reporting permanently deaf.
  let serverIdRetryTimer: unknown = null;
  // The idle notice is logged once per idle episode, not once per re-read tick (a 45s tick would
  // otherwise emit ~80 homogeneous lines/hour and evict the daemon's diagnostic buffer).
  let serverIdIdleLogged = false;
  // RPT-R2 (dispatch 140-B): the settings-not-ready notice follows the same episode contract —
  // once per failure episode (the O1 45s tick re-reconciles while the identity is absent, so an
  // unthrottled line per reconcile would flood under sustained invalid settings); a ready read
  // resets the episode so a later failure logs again.
  let settingsNotReadyLogged = false;
  // RPT-R2 (dispatch 140-B): the local-host skip notice is logged once per skip episode, not on
  // every reconcile while the config keeps the local entry. Removing the entry ends the episode;
  // re-adding it logs again.
  const localSkipLogged = new Set<string>();

  function clearServerIdRetry(): void {
    if (serverIdRetryTimer !== null) timers.clearInterval(serverIdRetryTimer);
    serverIdRetryTimer = null;
  }

  function armServerIdRetry(): void {
    if (stopped || localServerId || serverIdRetryTimer !== null) return;
    serverIdRetryTimer = timers.setInterval(() => {
      if (stopped) return;
      // Serialized like every other reconcile; the read itself happens inside reconcile().
      enqueue();
    }, FALLBACK_TICK_MS);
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
    if (!localServerId) localServerId = await readLocal();
    if (stopped) return;
    // O1: keep re-reading while the identity is absent, and stop polling once it is known.
    if (localServerId) {
      clearServerIdRetry();
      serverIdIdleLogged = false;
    } else {
      armServerIdRetry();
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
    if (!localServerId) {
      if (!serverIdIdleLogged) {
        log("Relay idle: local serverId unavailable");
        serverIdIdleLogged = true;
      }
      return;
    }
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
      instance.reporter.stop();
      instances.delete(serverId);
      log(next
        ? `Relay instance restarting (label changed): ${serverId}`
        : `Relay instance stopped: ${serverId}`);
    }
    for (const [serverId, entry] of wanted) {
      if (instances.has(serverId)) continue;
      const reporter = createReporterImpl({
        settings: labelSettings(entry.label),
        log: (message) => log(`[relay ${serverId}] ${message}`),
        connect: (signal) => connectRouted(serverId, signal),
        readServerId: async () => serverId,
        reporterServerId: localServerId,
      });
      instances.set(serverId, { reporter, label: entry.label });
      log(`Relay instance starting: server=${serverId} label=${entry.label}`);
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

  return {
    start: enqueue,
    stop(): void {
      stopped = true;
      clearServerIdRetry();
      removeSettingsListener();
      for (const [, instance] of instances) instance.reporter.stop();
      instances.clear();
    },
    /** Inspection helper (tests): currently managed relay serverIds. */
    list: (): string[] => [...instances.keys()],
  };
}
