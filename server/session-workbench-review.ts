import { types } from "node:util";
import type { AgentLike } from "./agent-fields.ts";
import { isMainSession } from "./filter.ts";
import { SESSION_WORKBENCH_CHOICES_METADATA_KEY, summarizePendingChoices } from "./pending-choices.ts";

/**
 * R146 (paseo-island-reporter v0.2.0 integration): unified, strictly read-only projection of the
 * cross-plugin workbench review contract.
 *
 * Authority (CONTRACT-SUMMARY.md §1.6 / §3.1):
 * - When `agent.metadata` has an OWN `session-workbench-qa` key (including an explicit `null` or
 *   `undefined` value), that key is the only input. A valid, owned, unarchived v1 document is
 *   authoritative even when empty (empty means "no pending work"). Any malformed, foreign-owned,
 *   proxied, accessor-backed or otherwise hostile value fails closed to non-actionable and NEVER
 *   falls back to the legacy keys.
 * - Only when the new key is completely absent do the frozen legacy documents participate:
 *   R143 `session-workbench-choices` awaiting cards (orange, earliest expiry kept) and R122
 *   `session-workbench-qa-answers` items with `read: false` (pure blue, no expiry).
 *
 * The new QA document is validated structurally against §1.2/§1.3 before any status bit is used:
 * strict plain JSON objects, no accessors/Proxies/cycles, safe integers, code-point-bounded text,
 * strict identities (`version === 1`, `agentId === snapshot.id`, topic key === topicId, seq ===
 * suffix), unique topic/turn/card identities and the 40/30/10 capacity bounds. Persisted
 * `review.pendingCount` / `unreadCount` / `actionableCount` / `earliestExpiresAt` are only the
 * writer's `updatedAt` snapshot and are deliberately ignored for live evaluation: every call
 * recomputes them from `review.items + now` exactly as §1.3 specifies.
 *
 * Read-only guarantee: no input is mutated, no metadata is written and no exception escapes.
 */
export const SESSION_WORKBENCH_QA_METADATA_KEY = "session-workbench-qa";
/** Frozen legacy R122 answers key; consulted only while the new QA key is absent. */
export const SESSION_WORKBENCH_QA_ANSWERS_METADATA_KEY = "session-workbench-qa-answers";

export type WorkbenchReviewSource = "qa-v1" | "legacy" | "invalid";

export interface WorkbenchReview {
  /** `qa-v1`: valid owned, unarchived new contract parsed; `legacy`: new key absent; `invalid`: new key present but rejected (including archived/wrong-owner/malformed), or non-main input. */
  source: WorkbenchReviewSource;
  /** True when a syntactically parsed v1 document was archived (projected fail-closed as `source:"invalid"`). */
  archived: boolean;
  /** Trusted `review.alertRevision` of a valid owned, unarchived v1 document; null otherwise. */
  alertRevision: number | null;
  /** Live counts recomputed from `review.items + now` (or legacy card/answer counts). */
  pendingCount: number;
  unreadCount: number;
  actionableCount: number;
  actionable: boolean;
  /** Earliest still-effective orange `awaitingExpiresAt`, or null (pure blue / legacy answers never supply one). */
  earliestExpiresAt: number | null;
}

type UnknownRecord = Record<string, unknown>;
const MISSING = Symbol("r146.missing");

const QA_TOPIC_ID_RE = /^qa-[1-9]\d{0,8}$/;
const QA_CARD_ID_RE = /^c-[1-9]\d{0,8}$/;
const QA_AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
/** R145 qaTitleSchema / qaTurnIdSchema / qaCallIdSchema control set: ASCII C0 + DEL only. */
const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const HIGH_SURROGATE_RE = /[\uD800-\uDBFF]/;

const MAX_QA_AGENT_ID = 256;
const MAX_QA_TOPICS = 40;
const MAX_QA_SETTLED_TOPICS = 10;
const MAX_QA_REVIEW_ITEMS = 40;
const MAX_QA_NEXT_SEQ = 999_999_999;
/** R145 r2 D9 (ffd733b3): choices per-turn cap and per-topic awaiting.cardIds cap unified at 8. */
const MAX_QA_AWAITING_CARDS = 8;
/** R145 QA_LIMITS.maxMetadataBytes = 64 KiB UTF-8 JSON bytes (inclusive boundary). */
const MAX_QA_DOC_BYTES = 64 * 1024;

const QA_DOC_KEYS: ReadonlySet<string> = new Set([
  "version",
  "agentId",
  "revision",
  "nextSeq",
  "archivedAt",
  "updatedAt",
  "review",
  "topics",
]);
const QA_REVIEW_KEYS: ReadonlySet<string> = new Set([
  "alertRevision",
  "pendingCount",
  "unreadCount",
  "actionableCount",
  "earliestExpiresAt",
  "items",
]);
const QA_REVIEW_ITEM_KEYS: ReadonlySet<string> = new Set(["topicId", "unreadAssistant", "awaitingExpiresAt"]);
const QA_TOPIC_KEYS: ReadonlySet<string> = new Set([
  "topicId",
  "seq",
  "title",
  "createdAt",
  "updatedAt",
  "settledAt",
  "revision",
  "unreadAssistant",
  "awaiting",
  "turnCount",
  "turnIds",
  "lastAssistantTurnId",
  "cardBindings",
]);
const QA_AWAITING_KEYS: ReadonlySet<string> = new Set(["cardIds", "expiresAt"]);
const QA_CARD_BINDING_KEYS: ReadonlySet<string> = new Set(["cardId", "callId", "turnId", "attachedAt"]);

const LEGACY_QA_ANSWERS_KEYS: ReadonlySet<string> = new Set(["version", "agentId", "seq", "order", "items"]);
const LEGACY_QA_ANSWER_ITEM_KEYS: ReadonlySet<string> = new Set([
  "answerId",
  "question",
  "summary",
  "answer",
  "detail",
  "read",
  "readAt",
  "createdAt",
  "updatedAt",
]);

/* ---------------------------------------------------------------------------------------------
 * Dependency-free strict JSON guards (no zod in the managed plugin runtime).
 * ------------------------------------------------------------------------------------------- */

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value) || types.isProxy(value)) return false;
  // R146 r2 F1: never read a live `.constructor` property and never call `isPrototypeOf` (both can
  // run hostile getters and a forged custom prototype can advertise Object as its constructor).
  // Only the actual prototype identity is authoritative: ordinary Object.prototype or null proto.
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Reads an OWN data property only: missing or accessor properties both yield MISSING. */
function ownData(record: UnknownRecord, key: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(record, key);
  if (!desc || !("value" in desc)) return MISSING;
  return desc.value;
}

function optionalOwnData(record: UnknownRecord, key: string): { ok: boolean; present: boolean; value: unknown } {
  const desc = Object.getOwnPropertyDescriptor(record, key);
  if (!desc) return { ok: true, present: false, value: undefined };
  if (!("value" in desc)) return { ok: false, present: true, value: undefined };
  return { ok: true, present: true, value: desc.value };
}

/**
 * R146 r3 R2-03: `for...in` never visits Symbols. Walk the actual prototype chain and reject any
 * enumerable Symbol property inherited from Object.prototype / Array.prototype / a custom
 * prototype. Non-enumerable Symbols are ordinary built-in metadata and are ignored here.
 */
function hasInheritedEnumerableSymbolKey(value: object): boolean {
  let proto = Object.getPrototypeOf(value);
  while (proto !== null) {
    for (const symbol of Object.getOwnPropertySymbols(proto)) {
      if (Object.prototype.propertyIsEnumerable.call(proto, symbol)) return true;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/**
 * R146 r3 R2-03: strict JSON-like entry records (metadata/doc) only carry enumerable string own
 * fields. Own Symbols (even non-enumerable) and own non-enumerable fields are hidden bypasses.
 */
function hasHiddenOwnOrInheritedSymbolKeys(value: object): boolean {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return true;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.enumerable !== true) return true;
  }
  return hasInheritedEnumerableSymbolKey(value);
}

function hasOnlyAllowedKeys(record: UnknownRecord, allowed: ReadonlySet<string>): boolean {
  // R146 r3 R2-03: also reject inherited enumerable Symbol keys (invisible to for...in).
  if (hasInheritedEnumerableSymbolKey(record)) return false;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string" || !allowed.has(key)) return false;
    // Every declared JSON field is an own enumerable data property; hidden non-enumerable own
    // fields (even with an allowed name) or own Symbols are never valid data.
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || !("value" in desc) || desc.enumerable !== true) return false;
  }
  // Inherited enumerable keys (prototype pollution / custom prototype) are rejected too.
  for (const key in record) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/**
 * Reads a dense, ordinary, non-Proxy array once into a detached snapshot. Any Proxy (revoked or
 * live, including stateful Proxy arrays that under-report `length`), holes, extra properties,
 * symbols or accessor elements reject the whole array. `minLength`/`maxLength` are inclusive.
 */
function readStrictArray(value: unknown, maxLength: number, minLength = 0): unknown[] | null {
  if (types.isProxy(value)) return null;
  if (!Array.isArray(value)) return null;
  // R146 r3 R2-03: inherited enumerable Symbol keys on Array.prototype or a custom prototype.
  if (hasInheritedEnumerableSymbolKey(value)) return null;
  const lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDesc || !("value" in lengthDesc)) return null;
  const length = lengthDesc.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > maxLength || length < minLength) return null;
  const out: unknown[] = new Array(length);
  const seen = new Set<number>();
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string") return null;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length || String(index) !== key) return null;
    if (seen.has(index)) return null;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    // Own Symbol/extra non-enumerable fields are already rejected above; a canonical own index
    // must itself be an enumerable data property like a real JSON array element.
    if (!desc || !("value" in desc) || desc.enumerable !== true) return null;
    out[index] = desc.value;
    seen.add(index);
  }
  if (seen.size !== length) return null;
  // R146 r2 F2: `for...in` walks own dense indices plus inherited enumerable properties. Any
  // inherited enumerable key that is not one of this array's own canonical indices is unknown and
  // rejects the whole array (Array.prototype / Object.prototype pollution included).
  for (const key in value) {
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length || String(index) !== key) return null;
  }
  return out;
}

/** Unicode code-point length (a surrogate pair counts once, a lone surrogate once). */
function codePointLength(value: string): number {
  const units = value.length;
  if (!HIGH_SURROGATE_RE.test(value)) return units;
  let count = units;
  for (let index = 0; index < units - 1; index += 1) {
    if ((value.charCodeAt(index) & 0xfc00) === 0xd800 && (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      count -= 1;
      index += 1;
    }
  }
  return count;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  // R145 safePosInt = int().positive().max(QA_LIMITS.maxTopicSeq).
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_QA_NEXT_SEQ;
}

function isQaAgentId(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= MAX_QA_AGENT_ID
    && value === value.trim()
    && QA_AGENT_ID_RE.test(value);
}

function isQaTitle(value: unknown): value is string {
  if (typeof value !== "string") return false;
  // R145 projectQaReview intentionally projects the review envelope without re-validating the
  // full topics schema (canonical `emoji-title-49-over-limit` is therefore still projected).
  // Keep the JSON-shape guard (non-empty trimmed single line) but do not re-impose maxTitleCodePoints.
  return value.length >= 1 && value === value.trim() && !ASCII_CONTROL_RE.test(value);
}

function isQaTurnId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value);
  // R145 qaTurnIdSchema: min1/max128 (code points) and s.trim().length > 0 without ASCII controls.
  // Leading/trailing ordinary spaces are legal around non-whitespace content.
  return length >= 1 && length <= 128 && value.trim().length > 0 && !ASCII_CONTROL_RE.test(value);
}

function isQaCallId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value);
  // R145 qaCallIdSchema: min1/max256 without ASCII C0/DEL controls; surrounding spaces are legal.
  return length >= 1 && length <= 256 && !ASCII_CONTROL_RE.test(value);
}

function isTrimmedBoundedText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value.trim());
  return length >= min && length <= max;
}

/* ---------------------------------------------------------------------------------------------
 * `session-workbench-qa` v1 structural mirror (CONTRACT-SUMMARY.md §1.2 / §1.3).
 * ------------------------------------------------------------------------------------------- */

interface ParsedReviewItem {
  topicId: string;
  unreadAssistant: boolean;
  awaitingExpiresAt: number | null;
}

interface ParsedQaReview {
  alertRevision: number;
  pendingCount: number;
  unreadCount: number;
  actionableCount: number;
  earliestExpiresAt: number | null;
  items: ParsedReviewItem[];
}

interface ParsedQaAwaiting {
  cardIds: string[];
  expiresAt: number;
}

interface ParsedQaTopic {
  topicId: string;
  seq: number;
  updatedAt: number;
  settledAt: number | null;
  unreadAssistant: boolean;
  awaiting: ParsedQaAwaiting | null;
}

interface ParsedQaEnvelope {
  agentId: string;
  archivedAt: number | null;
  updatedAt: number;
  nextSeq: number;
  review: ParsedQaReview;
  topics: ParsedQaTopic[];
}

function parseReviewItem(raw: unknown): ParsedReviewItem | null {
  if (!isPlainRecord(raw)) return null;
  const topicId = ownData(raw, "topicId");
  if (typeof topicId !== "string" || !QA_TOPIC_ID_RE.test(topicId)) return null;
  const unreadAssistant = ownData(raw, "unreadAssistant");
  if (typeof unreadAssistant !== "boolean") return null;
  const awaitingExpiresAt = ownData(raw, "awaitingExpiresAt");
  if (awaitingExpiresAt !== null && !isSafeNonNegativeInteger(awaitingExpiresAt)) return null;
  // R145 qaReviewItemSchema superRefine: at least one status bit must be present.
  if (unreadAssistant === false && awaitingExpiresAt === null) return null;
  if (!hasOnlyAllowedKeys(raw, QA_REVIEW_ITEM_KEYS)) return null;
  return { topicId, unreadAssistant, awaitingExpiresAt };
}

/**
 * R145 qaReviewSchema (real shared/qa-contract.ts):
 * strict six keys; alertRevision safe non-negative int; the three counts are safe non-negative
 * integers <= maxReviewItems (40); earliestExpiresAt null or safe non-negative int; items max40
 * with unique topicId and at least one status bit; actionableCount === pendingCount + unreadCount
 * === items.length; pendingCount === 0 requires earliestExpiresAt === null.
 */
function parseQaReview(raw: unknown): ParsedQaReview | null {
  if (!isPlainRecord(raw)) return null;
  const alertRevision = ownData(raw, "alertRevision");
  if (!isSafeNonNegativeInteger(alertRevision)) return null;
  const pendingCount = ownData(raw, "pendingCount");
  if (!isSafeNonNegativeInteger(pendingCount) || pendingCount > MAX_QA_REVIEW_ITEMS) return null;
  const unreadCount = ownData(raw, "unreadCount");
  if (!isSafeNonNegativeInteger(unreadCount) || unreadCount > MAX_QA_REVIEW_ITEMS) return null;
  const actionableCount = ownData(raw, "actionableCount");
  if (!isSafeNonNegativeInteger(actionableCount) || actionableCount > MAX_QA_REVIEW_ITEMS) return null;
  const earliestExpiresAt = ownData(raw, "earliestExpiresAt");
  if (earliestExpiresAt !== null && !isSafeNonNegativeInteger(earliestExpiresAt)) return null;
  const itemsRaw = ownData(raw, "items");
  const rawItems = readStrictArray(itemsRaw, MAX_QA_REVIEW_ITEMS);
  if (rawItems === null) return null;
  const items: ParsedReviewItem[] = [];
  const seen = new Set<string>();
  for (const rawItem of rawItems) {
    const item = parseReviewItem(rawItem);
    if (item === null || seen.has(item.topicId)) return null;
    seen.add(item.topicId);
    items.push(item);
  }
  if (!hasOnlyAllowedKeys(raw, QA_REVIEW_KEYS)) return null;
  if (actionableCount !== pendingCount + unreadCount) return null;
  if (actionableCount !== items.length) return null;
  if (pendingCount === 0 && earliestExpiresAt !== null) return null;
  return { alertRevision, pendingCount, unreadCount, actionableCount, earliestExpiresAt, items };
}

function parseQaAwaiting(raw: unknown, topicUpdatedAt: number): ParsedQaAwaiting | null {
  if (!isPlainRecord(raw)) return null;
  const rawCardIds = ownData(raw, "cardIds");
  const cardIds = readStrictArray(rawCardIds, MAX_QA_AWAITING_CARDS, 1);
  if (cardIds === null) return null;
  const seen = new Set<string>();
  const parsedCardIds: string[] = [];
  for (const cardId of cardIds) {
    if (typeof cardId !== "string" || !QA_CARD_ID_RE.test(cardId) || seen.has(cardId)) return null;
    seen.add(cardId);
    parsedCardIds.push(cardId);
  }
  const expiresAt = ownData(raw, "expiresAt");
  if (!isSafeNonNegativeInteger(expiresAt)) return null;
  // R145 qaTopicSchema superRefine: awaiting.expiresAt < topic.updatedAt is invalid.
  if (expiresAt < topicUpdatedAt) return null;
  if (!hasOnlyAllowedKeys(raw, QA_AWAITING_KEYS)) return null;
  return { cardIds: parsedCardIds, expiresAt };
}

interface ParsedQaCardBinding {
  cardId: string;
  callId: string;
}

function parseQaCardBinding(raw: unknown): ParsedQaCardBinding | null {
  if (!isPlainRecord(raw)) return null;
  const cardId = ownData(raw, "cardId");
  if (typeof cardId !== "string" || !QA_CARD_ID_RE.test(cardId)) return null;
  const callId = ownData(raw, "callId");
  if (!isQaCallId(callId)) return null;
  const turnId = ownData(raw, "turnId");
  if (!isQaTurnId(turnId)) return null;
  const attachedAt = ownData(raw, "attachedAt");
  if (!isSafeNonNegativeInteger(attachedAt)) return null;
  if (!hasOnlyAllowedKeys(raw, QA_CARD_BINDING_KEYS)) return null;
  return { cardId, callId };
}

/**
 * R145 qaTopicSchema mirror (real shared/qa-contract.ts). Every field/bound/superRefine is
 * enforced except the projection-lenient cases locked by the 34 canonical vectors: the real
 * `projectQaReview` only validates the envelope/review and derives from topics, so a 49-code-point
 * emoji title (`emoji-title-49-over-limit`) is still projected rather than rejected here.
 */
function parseQaTopic(raw: unknown, expectedTopicId: string): ParsedQaTopic | null {
  if (!isPlainRecord(raw)) return null;
  const topicId = ownData(raw, "topicId");
  if (typeof topicId !== "string" || topicId !== expectedTopicId || !QA_TOPIC_ID_RE.test(topicId)) return null;
  const seq = ownData(raw, "seq");
  if (!isSafePositiveInteger(seq) || seq !== Number(topicId.slice(3))) return null;
  const title = ownData(raw, "title");
  if (!isQaTitle(title)) return null;
  const createdAt = ownData(raw, "createdAt");
  if (!isSafeNonNegativeInteger(createdAt)) return null;
  const updatedAt = ownData(raw, "updatedAt");
  if (!isSafeNonNegativeInteger(updatedAt)) return null;
  const settledAt = ownData(raw, "settledAt");
  if (settledAt !== null && !isSafeNonNegativeInteger(settledAt)) return null;
  const revision = ownData(raw, "revision");
  if (!isSafePositiveInteger(revision)) return null;
  const unreadAssistant = ownData(raw, "unreadAssistant");
  if (typeof unreadAssistant !== "boolean") return null;
  const awaitingRaw = ownData(raw, "awaiting");
  let awaiting: ParsedQaAwaiting | null = null;
  if (awaitingRaw !== null) {
    awaiting = parseQaAwaiting(awaitingRaw, updatedAt);
    if (awaiting === null) return null;
  }
  const turnCount = ownData(raw, "turnCount");
  if (!isSafePositiveInteger(turnCount)) return null;
  const rawTurnIds = ownData(raw, "turnIds");
  const turnIds = readStrictArray(rawTurnIds, 8);
  if (turnIds === null) return null;
  const seenTurns = new Set<string>();
  for (const turnId of turnIds) {
    if (!isQaTurnId(turnId) || seenTurns.has(turnId)) return null;
    seenTurns.add(turnId);
  }
  const lastAssistantTurnId = ownData(raw, "lastAssistantTurnId");
  if (lastAssistantTurnId !== null && !isQaTurnId(lastAssistantTurnId)) return null;
  if (unreadAssistant === true && lastAssistantTurnId === null) return null;
  const rawBindings = ownData(raw, "cardBindings");
  const bindings = readStrictArray(rawBindings, 64);
  if (bindings === null) return null;
  // R145 qaTopicSchema superRefine: cardBinding.cardId and callId must each be unique.
  const seenBindingCards = new Set<string>();
  const seenBindingCalls = new Set<string>();
  for (const bindingRaw of bindings) {
    const binding = parseQaCardBinding(bindingRaw);
    if (binding === null) return null;
    if (seenBindingCards.has(binding.cardId) || seenBindingCalls.has(binding.callId)) return null;
    seenBindingCards.add(binding.cardId);
    seenBindingCalls.add(binding.callId);
  }
  if (!hasOnlyAllowedKeys(raw, QA_TOPIC_KEYS)) return null;
  return { topicId, seq, updatedAt, settledAt, unreadAssistant, awaiting };
}

/**
 * Parses the topics record. Document-level maxTopics/processed limits remain enforced, while the
 * active<=30 cap is intentionally NOT re-imposed here: real `projectQaReview` only validates the
 * review envelope and projects canonical `too-many-active-topics` (31 active) just like any other
 * review-consistent document. Every topic key/structure is still validated strictly.
 */
function parseQaTopicsRecord(raw: unknown): ParsedQaTopic[] | null {
  if (!isPlainRecord(raw)) return null;
  if (hasInheritedEnumerableSymbolKey(raw)) return null;
  const topics: ParsedQaTopic[] = [];
  let processed = 0;
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !QA_TOPIC_ID_RE.test(key)) return null;
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !("value" in desc) || desc.enumerable !== true) return null;
    const topic = parseQaTopic(desc.value, key);
    if (topic === null) return null;
    topics.push(topic);
    if (topic.settledAt !== null) processed += 1;
    if (topics.length > MAX_QA_TOPICS || processed > MAX_QA_SETTLED_TOPICS) return null;
  }
  // R146 r2 F2: reject inherited enumerable unknown keys on the topics record as well.
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) return null;
  }
  return topics;
}

/**
 * R145 deriveReview over the already-validated topics, sorted by numeric seq ascending, at the
 * document's updatedAt snapshot. Used only to verify the persisted review projection is exact.
 */
function deriveExpectedReview(topics: readonly ParsedQaTopic[], at: number, alertRevision: number): ParsedQaReview {
  const sorted = [...topics].sort((a, b) => a.seq - b.seq);
  let pendingCount = 0;
  let unreadCount = 0;
  let earliestExpiresAt: number | null = null;
  const items: ParsedReviewItem[] = [];
  for (const topic of sorted) {
    const pending = topic.awaiting !== null && topic.awaiting.expiresAt > at;
    if (pending && topic.awaiting !== null) {
      pendingCount += 1;
      const expiresAt = topic.awaiting.expiresAt;
      if (earliestExpiresAt === null || expiresAt < earliestExpiresAt) earliestExpiresAt = expiresAt;
      items.push({ topicId: topic.topicId, unreadAssistant: topic.unreadAssistant, awaitingExpiresAt: expiresAt });
    } else if (topic.unreadAssistant) {
      unreadCount += 1;
      items.push({ topicId: topic.topicId, unreadAssistant: true, awaitingExpiresAt: null });
    }
  }
  return {
    alertRevision,
    pendingCount,
    unreadCount,
    actionableCount: pendingCount + unreadCount,
    earliestExpiresAt,
    items,
  };
}

function sameReviewProjection(a: ParsedQaReview, b: ParsedQaReview): boolean {
  if (a.pendingCount !== b.pendingCount || a.unreadCount !== b.unreadCount
    || a.actionableCount !== b.actionableCount || a.earliestExpiresAt !== b.earliestExpiresAt
    || a.items.length !== b.items.length) return false;
  for (let index = 0; index < a.items.length; index += 1) {
    const left = a.items[index];
    const right = b.items[index];
    if (!left || !right) return false;
    if (left.topicId !== right.topicId || left.unreadAssistant !== right.unreadAssistant
      || left.awaitingExpiresAt !== right.awaitingExpiresAt) return false;
  }
  return true;
}

/* ---------------------------------------------------------------------------------------------
 * R146 r5 R4-01 + r6 R5-01: 64 KiB UTF-8 byte guard over a sanitized descriptor-only copy.
 *
 * NEVER use the native JSON serializer on raw or clean data: it executes own getters and inherited
 * `*.prototype.toJSON` accessors (F1/R5-01). After every schema/descriptor check above has passed,
 * materialize a brand-new pure value using only own data-property descriptors. A cumulative UTF-8
 * lower-bound budget rejects huge strings/structures during that walk before they can be copied.
 * The final exact byte count is computed by our own RFC 8259 measurer below (no native serializer).
 * ------------------------------------------------------------------------------------------- */

type CleanJsonValue = string | number | boolean | null | CleanJsonValue[] | { [key: string]: CleanJsonValue };
const CLEAN_COPY_FAILED = Symbol("r146.clean-copy-failed");

interface Utf8ByteBudget {
  used: number;
  readonly limit: number;
}

/** Consumes an ASCII JSON token (quotes, punctuation, keyword, safe integer). */
function chargeAsciiToken(budget: Utf8ByteBudget, token: string): boolean {
  if (token.length > budget.limit - budget.used) {
    budget.used = budget.limit + 1;
    return false;
  }
  budget.used += token.length;
  return true;
}

/**
 * Charges a JSON string body's raw UTF-8 bytes. Standard JSON encoding never uses fewer bytes
 * than the raw UTF-8 body (quotes/escapes only add), so this is a safe lower bound for early
 * rejection; the exact measurer below performs the final boundary check.
 */
function chargeStringBody(budget: Utf8ByteBudget, value: string): boolean {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > budget.limit - budget.used) {
    budget.used = budget.limit + 1;
    return false;
  }
  budget.used += bytes;
  return true;
}

function materializeCleanJson(value: unknown, budget: Utf8ByteBudget): CleanJsonValue | typeof CLEAN_COPY_FAILED {
  if (value === null) {
    return chargeAsciiToken(budget, "null") ? null : CLEAN_COPY_FAILED;
  }
  if (typeof value === "string") {
    // Opening/closing quotes plus the raw body bytes (escapes can only make the final JSON larger).
    if (!chargeAsciiToken(budget, "\"\"") || !chargeStringBody(budget, value)) return CLEAN_COPY_FAILED;
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return CLEAN_COPY_FAILED;
    return chargeAsciiToken(budget, String(value)) ? value : CLEAN_COPY_FAILED;
  }
  if (typeof value === "boolean") {
    return chargeAsciiToken(budget, value ? "true" : "false") ? value : CLEAN_COPY_FAILED;
  }
  if (typeof value !== "object") return CLEAN_COPY_FAILED;
  if (Array.isArray(value)) {
    if (!chargeAsciiToken(budget, "[]")) return CLEAN_COPY_FAILED;
    const clean: CleanJsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0 && !chargeAsciiToken(budget, ",")) return CLEAN_COPY_FAILED;
      const desc = Object.getOwnPropertyDescriptor(value, String(index));
      if (!desc || !("value" in desc) || desc.enumerable !== true) return CLEAN_COPY_FAILED;
      const child = materializeCleanJson(desc.value, budget);
      if (child === CLEAN_COPY_FAILED) return CLEAN_COPY_FAILED;
      clean.push(child);
    }
    return clean;
  }
  // Already proven to be a strict ordinary record; re-check defensively without invoking getters.
  if (!isPlainRecord(value)) return CLEAN_COPY_FAILED;
  if (!chargeAsciiToken(budget, "{}")) return CLEAN_COPY_FAILED;
  const clean: { [key: string]: CleanJsonValue } = {};
  let first = true;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "symbol") {
      // Only own enumerable data properties were accepted by validation; never read accessors.
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !("value" in desc) || desc.enumerable !== true) return CLEAN_COPY_FAILED;
      if (!first && !chargeAsciiToken(budget, ",")) return CLEAN_COPY_FAILED;
      first = false;
      // Key + quotes + colon is a lower bound on an object member's serialized bytes.
      if (!chargeAsciiToken(budget, "\"\":") || !chargeStringBody(budget, key)) return CLEAN_COPY_FAILED;
      const child = materializeCleanJson(desc.value, budget);
      if (child === CLEAN_COPY_FAILED) return CLEAN_COPY_FAILED;
      Object.defineProperty(clean, key, { value: child, enumerable: true, writable: true, configurable: true });
    } else {
      return CLEAN_COPY_FAILED;
    }
  }
  return clean;
}

/**
 * R146 r6 R5-01: pure RFC 8259 JSON UTF-8 byte measurer, completely independent of the native
 * serializer and every prototype. It walks only own data-property descriptors (never reads
 * `.toJSON`, getters, `toJSON` methods or inherited members), counts `{ } [ ] : ,`, keywords,
 * finite number text, and JSON string escapes exactly (`\"`, `\\`, `\b\f\n\r\t`, `\u00XX`, lone
 * surrogates as `\uXXXX`, UTF-8 widths 1/2/3/4 for valid scalar sequences). Returns the exact
 * byte count when it is <= maxBytes and `null` immediately once the running total exceeds it.
 */
export function measureExactJsonUtf8Bytes(value: unknown, maxBytes: number): number | null {
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes < 0) return null;
  let bytes = 0;
  const add = (count: number): boolean => {
    if (count < 0 || count > maxBytes - bytes) {
      bytes = maxBytes + 1;
      return false;
    }
    bytes += count;
    return true;
  };
  const addAscii = (token: string): boolean => add(token.length);
  const addJsonString = (text: string): boolean => {
    if (!add(1)) return false; // opening quote
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      let width: number;
      if (code === 0x22 || code === 0x5c) {
        width = 2; // \" or \\
      } else if (code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
        width = 2; // \b \f \n \r \t
      } else if (code < 0x20) {
        width = 6; // \u00xx
      } else if (code < 0x80) {
        width = 1; // printable ASCII (including DEL, solidus and single quote: never escaped)
      } else if (code < 0x800) {
        width = 2; // UTF-8 2-byte scalar
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          width = 4; // valid surrogate pair => one 4-byte UTF-8 scalar
          index += 1;
        } else {
          width = 6; // lone high surrogate => well-formed \udXXX escape
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        width = 6; // lone low surrogate => \udXXX escape
      } else {
        width = 3; // remaining BMP scalar, including literal U+2028/U+2029 (not escaped by JSON)
      }
      if (!add(width)) return false;
    }
    return add(1); // closing quote
  };
  const visit = (node: unknown): boolean => {
    if (node === null) return addAscii("null");
    if (typeof node === "string") return addJsonString(node);
    if (typeof node === "number") {
      if (!Number.isFinite(node)) return false;
      return addAscii(String(node));
    }
    if (typeof node === "boolean") return addAscii(node ? "true" : "false");
    if (typeof node !== "object") return false;
    if (Array.isArray(node)) {
      if (!add(1)) return false; // [
      for (let index = 0; index < node.length; index += 1) {
        if (index > 0 && !add(1)) return false; // ,
        const desc = Object.getOwnPropertyDescriptor(node, String(index));
        if (!desc || !("value" in desc) || desc.enumerable !== true) return false;
        if (!visit(desc.value)) return false;
      }
      return add(1); // ]
    }
    if (!isPlainRecord(node)) return false;
    if (!add(1)) return false; // {
    let first = true;
    for (const key of Reflect.ownKeys(node)) {
      if (typeof key === "symbol") return false;
      const desc = Object.getOwnPropertyDescriptor(node, key);
      if (!desc || !("value" in desc) || desc.enumerable !== true) return false;
      if (!first && !add(1)) return false; // ,
      first = false;
      if (!addJsonString(key) || !add(1)) return false; // "key":
      if (!visit(desc.value)) return false;
    }
    return add(1); // }
  };
  return visit(value) ? bytes : null;
}

/**
 * Exact 64 KiB UTF-8 budget guard over the sanitized pure copy. 65536 bytes is accepted; anything
 * greater fails the whole document closed. No native serializer / prototype method is consulted.
 */
function cleanDocFitsUtf8Budget(rawValidated: UnknownRecord): boolean {
  const budget: Utf8ByteBudget = { used: 0, limit: MAX_QA_DOC_BYTES };
  const cleanDoc = materializeCleanJson(rawValidated, budget);
  if (cleanDoc === CLEAN_COPY_FAILED) return false;
  return measureExactJsonUtf8Bytes(cleanDoc, MAX_QA_DOC_BYTES) !== null;
}

function parseQaDocument(raw: unknown): ParsedQaEnvelope | null {
  if (!isPlainRecord(raw)) return null;
  const version = ownData(raw, "version");
  if (version !== 1) return null;
  const agentId = ownData(raw, "agentId");
  if (!isQaAgentId(agentId)) return null;
  const revision = ownData(raw, "revision");
  if (!isSafeNonNegativeInteger(revision)) return null;
  const nextSeq = ownData(raw, "nextSeq");
  if (!isSafeNonNegativeInteger(nextSeq) || nextSeq > MAX_QA_NEXT_SEQ) return null;
  const archivedAt = ownData(raw, "archivedAt");
  if (archivedAt !== null && !isSafeNonNegativeInteger(archivedAt)) return null;
  const updatedAt = ownData(raw, "updatedAt");
  if (!isSafeNonNegativeInteger(updatedAt)) return null;
  const review = parseQaReview(ownData(raw, "review"));
  if (review === null) return null;
  const topics = parseQaTopicsRecord(ownData(raw, "topics"));
  if (topics === null) return null;
  if (!hasOnlyAllowedKeys(raw, QA_DOC_KEYS)) return null;
  // R145 qaDocSchema document-level superRefine (projection-relevant consistency rules).
  for (const topic of topics) {
    if (topic.seq > nextSeq) return null;
    if (topic.updatedAt > updatedAt) return null;
    const pending = topic.awaiting !== null && topic.awaiting.expiresAt > updatedAt;
    if ((pending || topic.unreadAssistant) ? topic.settledAt !== null : topic.settledAt === null) return null;
    if (topic.awaiting !== null && topic.awaiting.expiresAt <= updatedAt) return null;
  }
  const expected = deriveExpectedReview(topics, updatedAt, review.alertRevision);
  if (!sameReviewProjection(review, expected)) return null;
  // R146 r5 R4-01: only after the full descriptor-only validation above, check the exact UTF-8
  // JSON size of a freshly materialized pure copy. Over 65536 bytes rejects the whole document.
  if (!cleanDocFitsUtf8Budget(raw)) return null;
  return { agentId, archivedAt, updatedAt, nextSeq, review, topics };
}

/* ---------------------------------------------------------------------------------------------
 * Frozen legacy R122 `session-workbench-qa-answers` v1 strict reader (read:false => pure blue).
 * Mirrors shared/qa-answers.ts `qaAnswersDocSchema` / `qaAnswerItemSchema`.
 * ------------------------------------------------------------------------------------------- */

interface ParsedLegacyAnswerItem {
  answerId: string;
  read: boolean;
}

function parseLegacyAnswerItem(raw: unknown): ParsedLegacyAnswerItem | null {
  if (!isPlainRecord(raw)) return null;
  const answerId = ownData(raw, "answerId");
  if (typeof answerId !== "string" || !QA_TOPIC_ID_RE.test(answerId)) return null;
  const question = ownData(raw, "question");
  if (!isTrimmedBoundedText(question, 1, 200)) return null;
  const summary = optionalOwnData(raw, "summary");
  if (!summary.ok) return null;
  if (summary.present && summary.value !== undefined) {
    if (typeof summary.value !== "string" || codePointLength(summary.value.trim()) > 300) return null;
  }
  const answer = ownData(raw, "answer");
  if (!isTrimmedBoundedText(answer, 1, 6000)) return null;
  const detail = optionalOwnData(raw, "detail");
  if (!detail.ok) return null;
  if (detail.present && detail.value !== undefined) {
    if (typeof detail.value !== "string" || codePointLength(detail.value.trim()) > 4000) return null;
  }
  const read = ownData(raw, "read");
  if (typeof read !== "boolean") return null;
  const readAt = ownData(raw, "readAt");
  if (readAt !== null && !isSafeNonNegativeInteger(readAt)) return null;
  if (read === true) {
    if (typeof readAt !== "number") return null;
  } else if (readAt !== null) {
    return null;
  }
  const createdAt = ownData(raw, "createdAt");
  if (!isSafeNonNegativeInteger(createdAt)) return null;
  const updatedAt = ownData(raw, "updatedAt");
  if (!isSafeNonNegativeInteger(updatedAt)) return null;
  if (!hasOnlyAllowedKeys(raw, LEGACY_QA_ANSWER_ITEM_KEYS)) return null;
  return { answerId, read };
}

/** Returns the unread count for a fully valid, owned R122 v1 doc, or null (fail closed). */
function parseLegacyQaAnswers(raw: unknown, expectedAgentId: string): { unreadCount: number } | null {
  if (!isPlainRecord(raw)) return null;
  const version = ownData(raw, "version");
  if (version !== 1) return null;
  const agentId = ownData(raw, "agentId");
  if (!isQaAgentId(agentId)) return null;
  const seq = ownData(raw, "seq");
  if (!isSafeNonNegativeInteger(seq)) return null;
  const rawOrder = ownData(raw, "order");
  const order = readStrictArray(rawOrder, 500);
  if (order === null) return null;
  const itemsRaw = ownData(raw, "items");
  if (!isPlainRecord(itemsRaw)) return null;
  if (hasInheritedEnumerableSymbolKey(itemsRaw)) return null;
  const items = new Map<string, ParsedLegacyAnswerItem>();
  for (const key of Reflect.ownKeys(itemsRaw)) {
    if (typeof key !== "string" || !QA_TOPIC_ID_RE.test(key)) return null;
    const desc = Object.getOwnPropertyDescriptor(itemsRaw, key);
    if (!desc || !("value" in desc) || desc.enumerable !== true) return null;
    const item = parseLegacyAnswerItem(desc.value);
    if (item === null || item.answerId !== key) return null;
    items.set(key, item);
  }
  // R146 r2 F2: legacy R122 items record also rejects inherited enumerable unknown keys.
  for (const key in itemsRaw) {
    if (!Object.hasOwn(itemsRaw, key)) return null;
  }
  if (!hasOnlyAllowedKeys(raw, LEGACY_QA_ANSWERS_KEYS)) return null;
  const seen = new Set<string>();
  for (const id of order) {
    if (typeof id !== "string" || !QA_TOPIC_ID_RE.test(id) || seen.has(id) || !items.has(id)) return null;
    seen.add(id);
  }
  if (seen.size !== items.size || order.length !== items.size) return null;
  for (const key of items.keys()) {
    if (!seen.has(key)) return null;
  }
  if (agentId !== expectedAgentId) return null;
  let unreadCount = 0;
  for (const item of items.values()) {
    if (!item.read) unreadCount += 1;
  }
  return { unreadCount };
}

/* ---------------------------------------------------------------------------------------------
 * Public projection.
 * ------------------------------------------------------------------------------------------- */

function emptyReview(source: WorkbenchReviewSource, archived = false, alertRevision: number | null = null): WorkbenchReview {
  return {
    source,
    archived,
    alertRevision,
    pendingCount: 0,
    unreadCount: 0,
    actionableCount: 0,
    actionable: false,
    earliestExpiresAt: null,
  };
}

function readLegacyReview(metadata: object, agentId: unknown, now: number): WorkbenchReview {
  let pendingCount = 0;
  let unreadCount = 0;
  let earliestExpiresAt: number | null = null;
  if (typeof agentId === "string" && agentId.length > 0) {
    try {
      const rawChoices = (metadata as UnknownRecord)[SESSION_WORKBENCH_CHOICES_METADATA_KEY];
      const summary = summarizePendingChoices(rawChoices, now, agentId);
      pendingCount = summary.count;
      earliestExpiresAt = summary.earliestExpiresAt;
    } catch {
      pendingCount = 0;
      earliestExpiresAt = null;
    }
    try {
      const rawAnswers = (metadata as UnknownRecord)[SESSION_WORKBENCH_QA_ANSWERS_METADATA_KEY];
      if (rawAnswers !== undefined && rawAnswers !== null) {
        const parsed = parseLegacyQaAnswers(rawAnswers, agentId);
        if (parsed !== null) unreadCount = parsed.unreadCount;
      }
    } catch {
      unreadCount = 0;
    }
  }
  const actionableCount = pendingCount + unreadCount;
  return {
    source: "legacy",
    archived: false,
    alertRevision: null,
    pendingCount,
    unreadCount,
    actionableCount,
    actionable: actionableCount > 0,
    earliestExpiresAt,
  };
}

/**
 * Pure read-only evaluation of one agent at `now` (CONTRACT-SUMMARY.md §1.3 / §1.6 / §3.1).
 * Never throws. Only top-level main sessions participate. The returned counts are live values
 * recomputed from `review.items + now`; `alertRevision` is exposed only for a valid owned v1 doc.
 */
export function readWorkbenchReview(agent: AgentLike | null | undefined, now: number = Date.now()): WorkbenchReview {
  try {
    if (!agent || typeof agent !== "object" || types.isProxy(agent)) return emptyReview("invalid");
    if (!isMainSession(agent)) return emptyReview("invalid");

    // Read `metadata` once. A getter/accessor on the snapshot itself is never trusted.
    const metadataDesc = Object.getOwnPropertyDescriptor(agent, "metadata");
    if (metadataDesc && !("value" in metadataDesc)) return emptyReview("invalid");
    const metadata: unknown = metadataDesc ? metadataDesc.value : (agent as { metadata?: unknown }).metadata;
    if (metadata === undefined || metadata === null) return emptyReview("legacy");
    // R146 r2 F1: metadata itself must be a strict ordinary JSON-like record (Object.prototype or
    // null prototype, never a Proxy/array/custom prototype/class instance/exotic object). Anything
    // else fails closed before any key lookup or legacy fallback.
    if (!isPlainRecord(metadata)) return emptyReview("invalid");
    // R146 r3 R2-03: metadata is the strict JSON entry record too: no hidden non-enumerable own
    // fields, no own Symbols (enumerable or not) and no inherited enumerable Symbol pollution.
    if (hasHiddenOwnOrInheritedSymbolKeys(metadata)) return emptyReview("invalid");

    // R146 r2 F1: the `in` operator sees own AND inherited keys. A new QA key inherited through
    // the prototype chain is still authoritative presence: never fall back to legacy. Only an own
    // data property is trusted; inherited/accessor values fail closed as invalid.
    if (SESSION_WORKBENCH_QA_METADATA_KEY in metadata) {
      const qaDesc = Object.getOwnPropertyDescriptor(metadata, SESSION_WORKBENCH_QA_METADATA_KEY);
      if (!qaDesc || !("value" in qaDesc)) return emptyReview("invalid");
      const parsed = parseQaDocument(qaDesc.value);
      if (parsed === null) return emptyReview("invalid");
      const agentId = agent.id;
      if (typeof agentId !== "string" || agentId.length === 0 || parsed.agentId !== agentId) {
        return emptyReview("invalid");
      }
      if (parsed.archivedAt !== null) {
        // R145 projectQaReview returns null for archivedAt !== null; project fail-closed here:
        // archived documents are not a trusted qa-v1 generation (no actionable/count/token carry).
        return emptyReview("invalid", true);
      }
      let pendingCount = 0;
      let unreadCount = 0;
      let earliestExpiresAt: number | null = null;
      // R145 effectiveReviewOfDoc derives from topics at `now` (pending = awaiting.expiresAt > now,
      // else blue if unreadAssistant). At parse time review was verified identical to this
      // derivation at updatedAt, so both always agree for a trusted document.
      for (const topic of parsed.topics) {
        const pending = topic.awaiting !== null && topic.awaiting.expiresAt > now;
        if (pending) {
          pendingCount += 1;
          const expiresAt = topic.awaiting!.expiresAt;
          if (earliestExpiresAt === null || expiresAt < earliestExpiresAt) earliestExpiresAt = expiresAt;
        } else if (topic.unreadAssistant) {
          unreadCount += 1;
        }
      }
      const actionableCount = pendingCount + unreadCount;
      return {
        source: "qa-v1",
        archived: false,
        alertRevision: parsed.review.alertRevision,
        pendingCount,
        unreadCount,
        actionableCount,
        actionable: actionableCount > 0,
        earliestExpiresAt,
      };
    }

    // New key completely absent: frozen legacy fallback only.
    return readLegacyReview(metadata, agent.id, now);
  } catch {
    // Hostile getters/proxies/cycles in arbitrary metadata never crash classification/reporting.
    return emptyReview("invalid");
  }
}

/** Convenience boolean: unified review is actionable for a top-level main session at `now`. */
export function hasActionableWorkbenchReview(agent: AgentLike | null | undefined, now: number = Date.now()): boolean {
  return readWorkbenchReview(agent, now).actionable;
}
