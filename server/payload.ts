import type { IslandSession, SnapshotAttributes, TransitionPayload } from "../shared/types.ts";
import type { Transition } from "./transitions.ts";

export function buildSnapshotAttributes(
  serverId: string,
  hostLabel: string,
  sessions: readonly IslandSession[],
  updatedAt: string,
): SnapshotAttributes {
  return {
    server_id: serverId,
    host_label: hostLabel,
    updated_at: updatedAt,
    sessions: sessions.map((s) => ({ id: s.id, title: s.title, state: s.state, since: s.since })),
  };
}

export function buildTransitionPayload(serverId: string, hostLabel: string, t: Transition): TransitionPayload {
  return {
    server_id: serverId,
    host_label: hostLabel,
    agent_id: t.agent_id,
    title: t.title,
    from: t.from,
    to: t.to,
    at: t.at,
  };
}
