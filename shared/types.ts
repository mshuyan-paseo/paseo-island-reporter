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
  sessions: IslandSession[];
}

export interface TransitionPayload {
  server_id: string;
  host_label: string;
  agent_id: string;
  title: string;
  from: string;
  to: string;
  at: string;
}

export const ALERT_STATES: readonly IslandState[] = ["waiting", "error", "completed"];
export const STATE_ORDER: readonly IslandState[] = ["waiting", "error", "completed", "running"];
