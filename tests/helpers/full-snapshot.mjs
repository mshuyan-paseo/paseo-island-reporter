// R107-r2 共享完整快照测试工厂：对齐 @getpaseo/protocol@0.22.4 AgentSnapshotPayloadSchema
// 的必填核心字段。旧测试替身统一经 withFullSnapshot 归一化，避免再以精简对象冒充列表条目。
export const DEFAULT_SNAPSHOT_TIMESTAMP = '2026-12-25T08:00:00.000Z';
export const VALID_AGENT_STATUSES = Object.freeze(['running', 'initializing', 'idle', 'error', 'closed']);
const DEFAULT_CAPABILITIES = Object.freeze({
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: true,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
});

/** Builds a complete AgentSnapshotPayload-shaped object with valid id/status/updatedAt/pendingPermissions. */
export function fullSnapshot(id, over = {}) {
  if (typeof id !== 'string' || id.length === 0) throw new TypeError('fullSnapshot requires a non-empty string id');
  return {
    id,
    title: id,
    provider: 'dsh',
    cwd: 'C:/workspace/demo',
    model: null,
    status: 'idle',
    labels: {},
    createdAt: DEFAULT_SNAPSHOT_TIMESTAMP,
    updatedAt: DEFAULT_SNAPSHOT_TIMESTAMP,
    lastUserMessageAt: null,
    capabilities: { ...DEFAULT_CAPABILITIES },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    ...over,
  };
}

/**
 * Normalizes an existing test agent into the complete-snapshot contract while preserving every
 * explicit field the test supplied (pendingPermissions metadata labels waitingOn etc.).
 */
export function withFullSnapshot(agent = {}) {
  const id = typeof agent.id === 'string' && agent.id.length > 0 ? agent.id : 'synthetic';
  const merged = { ...fullSnapshot(id, { title: id }), ...agent, id };
  if (!VALID_AGENT_STATUSES.includes(merged.status)) merged.status = 'idle';
  if (typeof merged.updatedAt !== 'string' || merged.updatedAt.length === 0) merged.updatedAt = DEFAULT_SNAPSHOT_TIMESTAMP;
  if (!Array.isArray(merged.pendingPermissions)) merged.pendingPermissions = [];
  return merged;
}

/** Wraps agents into the real fetch_agents_response entries ({ agent, project }) + pageInfo shape. */
export function snapshotPage(agentsOrEntries, pageInfo = {}) {
  const entries = agentsOrEntries.map((item) => (
    item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'agent') && !Array.isArray(item.pendingPermissions)
      ? item
      : { agent: item, project: null }
  ));
  return {
    entries,
    pageInfo: { hasMore: false, nextCursor: null, prevCursor: null, ...pageInfo },
  };
}
