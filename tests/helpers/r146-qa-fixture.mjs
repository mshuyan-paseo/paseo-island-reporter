/**
 * R146 shared fixtures for the frozen `session-workbench-qa` v1 read model and the two legacy
 * fallback documents (`session-workbench-choices` R143 / `session-workbench-qa-answers` R122).
 * Everything is plain JSON-shaped data so the fixtures can be cloned and mutated per vector.
 */
export const QA_KEY = 'session-workbench-qa';
export const QA_ANSWERS_KEY = 'session-workbench-qa-answers';
export const CHOICES_KEY = 'session-workbench-choices';
export const NOW = 1_000_000;

export function qaTopic(over = {}) {
  const topicId = over.topicId ?? 'qa-1';
  return {
    topicId,
    seq: Number(topicId.slice(3)),
    title: 'Review topic',
    createdAt: NOW - 1000,
    updatedAt: NOW,
    settledAt: null,
    revision: 1,
    unreadAssistant: false,
    awaiting: null,
    turnCount: 1,
    turnIds: ['turn-1'],
    lastAssistantTurnId: 'turn-1',
    cardBindings: [],
    ...over,
  };
}

/** Orange: a formally committed unanswered choice card whose group expires at `expiresAt`. */
export function orangeTopic(topicId = 'qa-1', expiresAt = NOW + 5000, over = {}) {
  const seq = Number(String(topicId).slice(3)) || 1;
  return qaTopic({
    topicId,
    awaiting: { cardIds: [`c-${seq}`], expiresAt },
    ...over,
  });
}

/** Pure blue: a new unread assistant reply with no choice card. */
export function blueTopic(topicId = 'qa-1', over = {}) {
  return qaTopic({ topicId, unreadAssistant: true, awaiting: null, ...over });
}

export function reviewItem(topic) {
  return {
    topicId: topic.topicId,
    unreadAssistant: topic.unreadAssistant,
    awaitingExpiresAt: topic.awaiting === null ? null : topic.awaiting.expiresAt,
  };
}

/** Independent projection of the contract §1.3 evaluation at `at`, used only to build valid fixtures. */
export function projectAt(items, at) {
  let pendingCount = 0;
  let unreadCount = 0;
  let earliestExpiresAt = null;
  for (const item of items) {
    const pending = item.awaitingExpiresAt !== null && item.awaitingExpiresAt > at;
    if (pending) {
      pendingCount += 1;
      if (earliestExpiresAt === null || item.awaitingExpiresAt < earliestExpiresAt) earliestExpiresAt = item.awaitingExpiresAt;
    } else if (item.unreadAssistant) {
      unreadCount += 1;
    }
  }
  return { pendingCount, unreadCount, actionableCount: pendingCount + unreadCount, earliestExpiresAt };
}

export function makeQaDoc(options = {}) {
  const {
    topics = [],
    agentId = 'main',
    updatedAt = NOW,
    alertRevision = 1,
    revision = 7,
    nextSeq,
    archivedAt = null,
    reviewOver = {},
  } = options;
  const items = topics.filter((topic) => topic.unreadAssistant === true || topic.awaiting !== null).map(reviewItem);
  const counts = projectAt(items, updatedAt);
  return {
    version: 1,
    agentId,
    revision,
    nextSeq: nextSeq ?? topics.reduce((max, topic) => Math.max(max, topic.seq), 0),
    archivedAt,
    updatedAt,
    review: {
      alertRevision,
      pendingCount: counts.pendingCount,
      unreadCount: counts.unreadCount,
      actionableCount: counts.actionableCount,
      earliestExpiresAt: counts.earliestExpiresAt,
      items,
      ...reviewOver,
    },
    topics: Object.fromEntries(topics.map((topic) => [topic.topicId, topic])),
  };
}

export function mainAgent(over = {}) {
  return { id: 'main', title: 'Main', status: 'running', labels: {}, pendingPermissions: [], ...over };
}

export function withQa(agent, qaValue) {
  return { ...agent, metadata: { ...(agent.metadata ?? {}), [QA_KEY]: qaValue } };
}

export function withMeta(agent, extra) {
  return { ...agent, metadata: { ...(agent.metadata ?? {}), ...extra } };
}

export function legacyChoicesDoc(over = {}) {
  const card = {
    cardId: 'c1',
    inputKey: 'k1',
    title: 'Legacy card',
    mode: 'multi',
    allowNote: false,
    groups: [],
    items: [{ id: 'a', label: 'A' }],
    actions: [{ id: 'ok', label: 'OK', submitsSelections: true }],
    createdAt: NOW - 1000,
    expiresAt: NOW + 5000,
    submission: null,
    resolved: null,
  };
  return {
    version: 1,
    agentId: 'main',
    nextSeq: 2,
    archivedAt: null,
    updatedAt: NOW,
    cards: { [card.cardId]: card },
    ...over,
  };
}

export function legacyAnswer(over = {}) {
  return {
    answerId: 'qa-1',
    question: 'Question?',
    answer: 'Answer.',
    read: false,
    readAt: null,
    createdAt: NOW - 1000,
    updatedAt: NOW - 500,
    ...over,
  };
}

export function legacyAnswersDoc(items = [legacyAnswer()], over = {}) {
  return {
    version: 1,
    agentId: 'main',
    seq: items.reduce((max, item) => Math.max(max, Number(String(item.answerId).slice(3)) || 0), 0),
    order: items.map((item) => item.answerId),
    items: Object.fromEntries(items.map((item) => [item.answerId, item])),
    ...over,
  };
}

export function clone(value) {
  return structuredClone(value);
}
