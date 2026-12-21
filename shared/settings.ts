import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const reporterSettings = defineSettings({
  id: "reporter",
  scope: "host",
  // Version stays 1 when adding relayHosts: the Paseo 0.22.2 host settings store
  // (PluginSettingsStore.read) parses stored values with the CURRENT schema when
  // the stored version equals the definition version, so Zod defaults fill the
  // new field without a migration. Bumping the version would REQUIRE a migrate
  // function (the host refuses a version mismatch without one) — not needed here.
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    haUrl: z.string().default(""),
    haToken: z.string().default(""),
    hostLabel: z.string().default(""),
    // Comma-separated `serverId=displayName` entries. For each entry the plugin
    // runs a relay reporter instance that routes through the LOCAL daemon
    // (hosts.client / openHostRoute) and writes the target host's sensor.
    // Empty (default) = local reporting only.
    relayHosts: z.string().default(""),
  }),
});

export type ReporterSettingsValues = z.output<typeof reporterSettings.schema>;
