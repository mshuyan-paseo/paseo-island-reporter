export type IslandState = "waiting" | "error" | "completed" | "running";

export interface IslandSession {
  id: string;
  title: string;
  state: IslandState;
  since: string;
}

export interface SnapshotAttributes {
  server_id: string;
  host_label: string;
  updated_at: string;
  alert_token: string;
  /** serverId of the WRITING host (the plugin's own daemon), for single-writer verification. */
  reporter: string;
  sessions: IslandSession[];
}

export const ALERT_STATES: readonly IslandState[] = ["waiting", "error", "completed"];
export const STATE_ORDER: readonly IslandState[] = ["waiting", "error", "completed", "running"];
