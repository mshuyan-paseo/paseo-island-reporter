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
  /** `qa-v1`: valid owned new contract parsed (possibly archived); `legacy`: new key absent; `invalid`: new key present but rejected, or non-main input. */
  source: WorkbenchReviewSource;
  /** True only for a valid owned v1 document whose `archivedAt !== null` (never actionable). */
  archived: boolean;
  /** Trusted `review.alertRevision` of a valid owned v1 document (even when archived); null otherwise. */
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
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const HIGH_SURROGATE_RE = /[\uD800-\uDBFF]/;

const MAX_QA_AGENT_ID = 256;
const MAX_QA_TOPICS = 40;
const MAX_QA_ACTIVE_TOPICS = 30;
const MAX_QA_SETTLED_TOPICS = 10;
const MAX_QA_REVIEW_ITEMS = 40;
const MAX_QA_NEXT_SEQ = 999_999_999;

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
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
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
  const length = codePointLength(value);
  return length >= 1 && length <= 48 && value === value.trim() && !CONTROL_RE.test(value);
}

function isQaTurnId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value);
  return length >= 1 && length <= 128 && value === value.trim() && !CONTROL_RE.test(value);
}

function isQaCallId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value);
  return length >= 1 && length <= 256 && !CONTROL_RE.test(value);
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
  items: ParsedReviewItem[];
}

interface ParsedQaEnvelope {
  agentId: string;
  archivedAt: number | null;
  review: ParsedQaReview;
}

function parseReviewItem(raw: unknown): ParsedReviewItem | null {
  if (!isPlainRecord(raw)) return null;
  const topicId = ownData(raw, "topicId");
  if (typeof topicId !== "string" || !QA_TOPIC_ID_RE.test(topicId)) return null;
  const unreadAssistant = ownData(raw, "unreadAssistant");
  if (typeof unreadAssistant !== "boolean") return null;
  const awaitingExpiresAt = ownData(raw, "awaitingExpiresAt");
  if (awaitingExpiresAt !== null && !isSafeNonNegativeInteger(awaitingExpiresAt)) return null;
  // At least one status bit must be structurally present for an item to be listed.
  if (unreadAssistant === false && awaitingExpiresAt === null) return null;
  if (!hasOnlyAllowedKeys(raw, QA_REVIEW_ITEM_KEYS)) return null;
  return { topicId, unreadAssistant, awaitingExpiresAt };
}

function parseQaReview(raw: unknown): ParsedQaReview | null {
  if (!isPlainRecord(raw)) return null;
  const alertRevision = ownData(raw, "alertRevision");
  if (!isSafeNonNegativeInteger(alertRevision)) return null;
  const pendingCount = ownData(raw, "pendingCount");
  if (!isSafeNonNegativeInteger(pendingCount)) return null;
  const unreadCount = ownData(raw, "unreadCount");
  if (!isSafeNonNegativeInteger(unreadCount)) return null;
  const actionableCount = ownData(raw, "actionableCount");
  if (!isSafeNonNegativeInteger(actionableCount)) return null;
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
  return { alertRevision, items };
}

function isValidQaAwaiting(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  const rawCardIds = ownData(raw, "cardIds");
  const cardIds = readStrictArray(rawCardIds, 4, 1);
  if (cardIds === null) return false;
  const seen = new Set<string>();
  for (const cardId of cardIds) {
    if (typeof cardId !== "string" || !QA_CARD_ID_RE.test(cardId) || seen.has(cardId)) return false;
    seen.add(cardId);
  }
  const expiresAt = ownData(raw, "expiresAt");
  if (!isSafeNonNegativeInteger(expiresAt)) return false;
  return hasOnlyAllowedKeys(raw, QA_AWAITING_KEYS);
}

function isValidQaCardBinding(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  const cardId = ownData(raw, "cardId");
  if (typeof cardId !== "string" || !QA_CARD_ID_RE.test(cardId)) return false;
  const callId = ownData(raw, "callId");
  if (!isQaCallId(callId)) return false;
  const turnId = ownData(raw, "turnId");
  if (!isQaTurnId(turnId)) return false;
  const attachedAt = ownData(raw, "attachedAt");
  if (!isSafeNonNegativeInteger(attachedAt)) return false;
  return hasOnlyAllowedKeys(raw, QA_CARD_BINDING_KEYS);
}

function isValidQaTopic(raw: unknown, expectedTopicId: string): boolean {
  if (!isPlainRecord(raw)) return false;
  const topicId = ownData(raw, "topicId");
  if (typeof topicId !== "string" || topicId !== expectedTopicId || !QA_TOPIC_ID_RE.test(topicId)) return false;
  const seq = ownData(raw, "seq");
  if (!isSafePositiveInteger(seq) || seq !== Number(topicId.slice(3))) return false;
  const title = ownData(raw, "title");
  if (!isQaTitle(title)) return false;
  const createdAt = ownData(raw, "createdAt");
  if (!isSafeNonNegativeInteger(createdAt)) return false;
  const updatedAt = ownData(raw, "updatedAt");
  if (!isSafeNonNegativeInteger(updatedAt)) return false;
  const settledAt = ownData(raw, "settledAt");
  if (settledAt !== null && !isSafeNonNegativeInteger(settledAt)) return false;
  const revision = ownData(raw, "revision");
  if (!isSafePositiveInteger(revision)) return false;
  const unreadAssistant = ownData(raw, "unreadAssistant");
  if (typeof unreadAssistant !== "boolean") return false;
  const awaiting = ownData(raw, "awaiting");
  if (awaiting !== null && !isValidQaAwaiting(awaiting)) return false;
  const turnCount = ownData(raw, "turnCount");
  if (!isSafePositiveInteger(turnCount)) return false;
  const rawTurnIds = ownData(raw, "turnIds");
  const turnIds = readStrictArray(rawTurnIds, 8);
  if (turnIds === null) return false;
  const seenTurns = new Set<string>();
  for (const turnId of turnIds) {
    if (!isQaTurnId(turnId) || seenTurns.has(turnId)) return false;
    seenTurns.add(turnId);
  }
  const lastAssistantTurnId = ownData(raw, "lastAssistantTurnId");
  if (lastAssistantTurnId !== null && !isQaTurnId(lastAssistantTurnId)) return false;
  if (unreadAssistant === true && lastAssistantTurnId === null) return false;
  const rawBindings = ownData(raw, "cardBindings");
  const bindings = readStrictArray(rawBindings, 64);
  if (bindings === null) return false;
  for (const binding of bindings) {
    if (!isValidQaCardBinding(binding)) return false;
  }
  return hasOnlyAllowedKeys(raw, QA_TOPIC_KEYS);
}

function isValidQaTopicsRecord(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  if (hasInheritedEnumerableSymbolKey(raw)) return false;
  let total = 0;
  let active = 0;
  let settled = 0;
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !QA_TOPIC_ID_RE.test(key)) return false;
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !("value" in desc) || desc.enumerable !== true) return false;
    if (!isValidQaTopic(desc.value, key)) return false;
    total += 1;
    const topic = desc.value as UnknownRecord;
    if (topic.settledAt === null) active += 1;
    else settled += 1;
    if (total > MAX_QA_TOPICS || active > MAX_QA_ACTIVE_TOPICS || settled > MAX_QA_SETTLED_TOPICS) return false;
  }
  // R146 r2 F2: reject inherited enumerable unknown keys on the topics record as well (own keys
  // were already checked above). `for...in` observes own + inherited enumerable string keys.
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) return false;
  }
  return true;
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
  if (!isValidQaTopicsRecord(ownData(raw, "topics"))) return null;
  if (!hasOnlyAllowedKeys(raw, QA_DOC_KEYS)) return null;
  return { agentId, archivedAt, review };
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
        return emptyReview("qa-v1", true, parsed.review.alertRevision);
      }
      let pendingCount = 0;
      let unreadCount = 0;
      let earliestExpiresAt: number | null = null;
      for (const item of parsed.review.items) {
        const awaitingExpiresAt = item.awaitingExpiresAt;
        const pending = awaitingExpiresAt !== null && awaitingExpiresAt > now;
        if (pending) {
          pendingCount += 1;
          if (earliestExpiresAt === null || awaitingExpiresAt < earliestExpiresAt) earliestExpiresAt = awaitingExpiresAt;
        } else if (item.unreadAssistant) {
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
