import type { PluginServerContext } from "@getpaseo/plugin/server";
import { reporterSettings } from "./shared/settings.ts";
import { createReporter } from "./server/reporter.ts";
import { createRelayManager } from "./server/relay-manager.ts";
import { PLUGIN_VERSION } from "./shared/version.ts";
import { cappedDetail } from "./server/log-hygiene.ts";

export default function contribute(server: PluginServerContext) {
  const log = (message: string) => console.log(`[paseo-island-reporter] ${message}`);
  const settings = server.registerSettings(reporterSettings);
  const reporter = createReporter({ settings, log });
  const relays = createRelayManager({ settings, log });
  log(`v${PLUGIN_VERSION} loading`);
  // R2-G2-03 (dispatch 65-B, C4): defense-in-depth so no start-path rejection escapes as an
  // unhandledRejection (readConfig itself already degrades safely).
  void reporter.start().catch((err) => log(`Reporter start failed: ${cappedDetail(err)}`));
  relays.start();
  return () => {
    relays.stop();
    reporter.stop();
  };
}
