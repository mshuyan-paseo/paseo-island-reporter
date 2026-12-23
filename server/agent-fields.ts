/**
 * Minimal structural view of the agent fields this plugin reads. R64：目录订阅的
 * agent_update.upsert 是完整 AgentSnapshotPayload；分页 list entry 是精简
 * AgentListItemPayload（无 pendingPermissions/metadata）。reporter.fullList 必须经公开
 * PaseoAgentHandle.refresh() 补齐完整快照后才交给官方 deriveAgentStateBucket。
 * 可选/nullable 只是防御旧宿主缺字段，不代表可以用精简项替代完整快照。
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
