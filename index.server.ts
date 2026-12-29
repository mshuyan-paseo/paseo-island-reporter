import type { PluginServerContext } from "@getpaseo/plugin/server";
import { reporterSettings } from "./shared/settings.ts";
import { createReporter } from "./server/reporter.ts";
import { createRelayManager } from "./server/relay-manager.ts";
import { PLUGIN_VERSION } from "./shared/version.ts";
import { cappedDetail, redactSensitive } from "./server/log-hygiene.ts";

export interface ServerHostIdentity {
  id: string;
  label: string;
}

/**
 * R227 S-B9 (Paseo 0.23.0): read the daemon-injected host identity from `server.host`.
 * The host contract types both fields as readonly non-empty strings; this runtime guard is
 * defense in depth for malformed/older contexts. A blank id yields null so the entry can
 * fail closed instead of guessing or reading host-internal files.
 */
export function resolveServerHostIdentity(server: Pick<PluginServerContext, "host"> | null | undefined): ServerHostIdentity | null {
  if (!server || typeof server !== "object") return null;
  const host: unknown = server.host;
  if (!host || typeof host !== "object") return null;
  const candidate = host as { id?: unknown; label?: unknown };
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (!id) return null;
  const label = typeof candidate.label === "string" ? candidate.label.trim() : "";
  return { id, label };
}

export default function contribute(server: PluginServerContext) {
  // Every production log line from the entry, reporters and relay manager passes the single
  // redaction funnel (paths/credentials/ordinary emails such as alice@example.com are masked).
  const log = (message: string) => console.log(`[paseo-island-reporter] ${redactSensitive(message)}`);
  const identity = resolveServerHostIdentity(server);
  if (!identity) {
    // R227 S-B9: no silent fallback to PASEO_HOME/server-id. Stay unloaded/deaf for reporting
    // and leave one sanitized warning for the daemon log.
    log("Missing server.host.id from Paseo host; reporting disabled (fail-closed)");
    return () => Promise.resolve();
  }
  const settings = server.registerSettings(reporterSettings);
  const reporter = createReporter({
    settings,
    log,
    serverId: identity.id,
    ...(identity.label ? { defaultHostLabel: identity.label } : {}),
  });
  const relays = createRelayManager({ settings, log, localServerId: identity.id });
  log(`v${PLUGIN_VERSION} loading`);
  // R2-G2-03 (dispatch 65-B, C4): defense-in-depth so no start-path rejection escapes as an
  // unhandledRejection (readConfig itself already degrades safely).
  void reporter.start().catch((err) => log(`Reporter start failed: ${cappedDetail(err)}`));
  relays.start();
  // A-01 (dispatch 207-A): unload returns the never-rejecting bounded teardown promise. Hosts that
  // ignore the return value still get zero unhandled rejections; hosts that await it wait until
  // every reporter/relay instance has released its routed API, released the origin API and
  // closed its lean client (or hit the bounded deadlines).
  return () => Promise.allSettled([relays.stop(), reporter.stop()]).then(() => undefined);
}
