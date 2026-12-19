import type { PluginServerContext } from "@getpaseo/plugin/server";
import { reporterSettings } from "./shared/settings.ts";
import { createReporter } from "./server/reporter.ts";
import { createRelayManager } from "./server/relay-manager.ts";
import { PLUGIN_VERSION } from "./shared/version.ts";

export default function contribute(server: PluginServerContext) {
  const log = (message: string) => console.log(`[paseo-island-reporter] ${message}`);
  const settings = server.registerSettings(reporterSettings);
  const reporter = createReporter({ settings, log });
  const relays = createRelayManager({ settings, log });
  log(`v${PLUGIN_VERSION} loading`);
  void reporter.start();
  relays.start();
  return () => {
    relays.stop();
    reporter.stop();
  };
}
