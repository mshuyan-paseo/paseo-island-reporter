/**
 * Minimal structural view of the agent fields this plugin reads. R107：真实 Paseo 0.22.4 的
 * 目录订阅 agent_update.upsert 与分页 agents.list 条目均为完整 AgentSnapshotPayload
 * （必填 pendingPermissions 等）；reporter.fullList 直接采用完整列表条目后交给官方
 * deriveAgentStateBucket，不再逐会话 refresh。可选/nullable 只是防御缺字段，不代表可以
 * 接受旧精简 AgentListItemPayload 或将其当作完整快照上报。
 */
export interface AgentLike {
  id: string;
  title?: string | null;
  status?: string | null;
  labels?: Record<string, string> | null;
  parentAgentId?: string | null;
  /**
   * R165: additional parent pointers recognised by the shared child-session predicate (sidebar ref
   * objects or direct pointer strings, and the nested `parent.id` form). Optional defensive fields.
   */
  parentAgent?: unknown;
  parent?: unknown;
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
   * Full agent metadata carried by complete AgentSnapshotPayload entries on both agent_update and
   * fullList (optional per protocol schema; present when the host has stored metadata). Read
   * defensively; session-workbench goal state lives under metadata["session-workbench-goal"].
   */
  metadata?: Readonly<Record<string, unknown>> | null;
}
