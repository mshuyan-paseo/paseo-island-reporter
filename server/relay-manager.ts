import type { PluginSettings } from "@getpaseo/plugin/server";
import { reporterSettings } from "../shared/settings.ts";
import type { LocalDaemon } from "./daemon.ts";
import { connectRoutedDaemon, parseRelayHosts, type RelayHost } from "./relay.ts";
import { createReporter, readLocalServerId } from "./reporter.ts";
import { cappedDetail, shouldLogFailure } from "./log-hygiene.ts";

type ReporterSettings = PluginSettings<typeof reporterSettings.schema>;

export interface RelayManagerDeps {
  settings: ReporterSettings;
  log: (message: string) => void;
  /** Test injection points; production uses the real routing / reporter / server-id read. */
  connectRouted?: (serverId: string, signal: AbortSignal) => Promise<LocalDaemon>;
  createReporterImpl?: typeof createReporter;
  readLocalServerIdImpl?: () => Promise<string>;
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
 */
export function createRelayManager(deps: RelayManagerDeps) {
  const { settings, log } = deps;
  const connectRouted = deps.connectRouted ?? connectRoutedDaemon;
  const createReporterImpl = deps.createReporterImpl ?? createReporter;
  const readLocal = deps.readLocalServerIdImpl ?? readLocalServerId;
  const instances = new Map<string, RelayInstance>();
  let stopped = false;
  let localServerId = "";
  let queue: Promise<void> = Promise.resolve();
  // R2-G2-04 (dispatch 65-B, C2): consecutive reconcile failures throttle their log (first + every
  // 10th); a successful reconcile resets the streak.
  let reconcileFailStreak = 0;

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
    const state = await settings.read();
    if (stopped) return;
    if (state.status !== "ready") {
      log("Relay reconcile skipped: settings not ready");
      return;
    }
    if (!localServerId) {
      log("Relay idle: local serverId unavailable");
      return;
    }
    const wanted = new Map<string, RelayHost>();
    for (const entry of parseRelayHosts(state.values.relayHosts)) {
      if (entry.serverId === localServerId) {
        log(`Relay skip: ${entry.serverId} is the local host (single writer per sensor)`);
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
      removeSettingsListener();
      for (const [, instance] of instances) instance.reporter.stop();
      instances.clear();
    },
    /** Inspection helper (tests): currently managed relay serverIds. */
    list: (): string[] => [...instances.keys()],
  };
}
