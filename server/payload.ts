import type { IslandSession, SnapshotAttributes } from "../shared/types.ts";

export function buildSnapshotAttributes(
  serverId: string,
  hostLabel: string,
  sessions: readonly IslandSession[],
  updatedAt: string,
  alertToken = "",
): SnapshotAttributes {
  return {
    server_id: serverId,
    host_label: hostLabel,
    updated_at: updatedAt,
    alert_token: alertToken,
    sessions: sessions.map((s) => ({ id: s.id, title: s.title, state: s.state, since: s.since })),
  };
}
