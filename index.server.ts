import type { PluginServerContext } from "@getpaseo/plugin/server";
import { reporterSettings } from "./shared/settings.ts";
import { createReporter } from "./server/reporter.ts";
import { createRelayManager } from "./server/relay-manager.ts";
import { PLUGIN_VERSION } from "./shared/version.ts";
import { cappedDetail, redactSensitive } from "./server/log-hygiene.ts";

export default function contribute(server: PluginServerContext) {
  // Every production log line from the entry, reporters and relay manager passes the single
  // redaction funnel (paths/credentials/ordinary emails such as alice@example.com are masked).
  const log = (message: string) => console.log(`[paseo-island-reporter] ${redactSensitive(message)}`);
  const settings = server.registerSettings(reporterSettings);
  const reporter = createReporter({ settings, log });
  const relays = createRelayManager({ settings, log });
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
