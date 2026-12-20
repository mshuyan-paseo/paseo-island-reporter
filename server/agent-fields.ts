/**
 * Minimal structural view of the agent fields this plugin reads. The official directory
 * subscription upsert carries the full agent snapshot (protocol AgentSnapshotPayload), while a
 * paginated list entry is AgentListItemPayload; both expose the fields below. Reading defensively
 * (optional/nullable) keeps the classifier correct across either shape. Field provenance is
 * recorded in impl-04-report.md (SDK file:line).
 */
export interface AgentLike {
  id: string;
  title?: string | null;
  status?: string | null;
  labels?: Record<string, string> | null;
  parentAgentId?: string | null;
  background?: boolean | null;
  archivedAt?: string | null;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  waitingOn?: number | null;
  /** Protocol AgentBackgroundWorkSummary; getAgentWaitingOn falls back to it on daemons without waitingOn. */
  backgroundWork?: {
    count?: number | null;
    runningCount?: number | null;
    heartbeatCount?: number | null;
  } | null;
  pendingPermissions?: readonly unknown[] | null;
  updatedAt?: string | null;
  /**
   * Full agent metadata (protocol AgentSnapshotPayload / AgentListItemPayload both carry it on
   * agent_update and fullList). Read defensively; session-workbench goal state lives under
   * metadata["session-workbench-goal"] (dispatch 73-B).
   */
  metadata?: Readonly<Record<string, unknown>> | null;
}
