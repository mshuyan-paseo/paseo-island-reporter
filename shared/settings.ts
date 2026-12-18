import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const reporterSettings = defineSettings({
  id: "reporter",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    haUrl: z.string().default(""),
    haToken: z.string().default(""),
    hostLabel: z.string().default(""),
  }),
});

export type ReporterSettingsValues = z.output<typeof reporterSettings.schema>;
