import { types } from "node:util";
import type { AgentLike } from "./agent-fields.ts";
import { isMainSession } from "./filter.ts";

/**
 * R50 (dispatch 187): session-workbench choice cards live under the single authoritative
 * `agent.metadata["session-workbench-choices"]` key (shared with session-workbench dispatch 184
 * and remote-workspaces-sidebar dispatch 186).
 *
 * R143 (2026-12-26): this module is a defensive read-only projection of the authoritative
 * `session-workbench v0.7.4` (`shared/choices.ts`) choices document schema. The workbench already
 * rejects a damaged document or a document owned by another session as a whole; the reporter must
 * apply the exact same gate before counting anything, otherwise metadata residue copied from
 * another session (or left behind by a corrupt write) lights a phantom orange "waiting" island.
 *
 * The validators below mirror every field, bound, literal, enum, strict-object key set, integer
 * constraint and legacy compatibility boundary of `choicesDocSchema` / `storedChoiceCardSchema`
 * (zod is a devDependency only and is not installed into the managed runtime, so the projection is
 * implemented with dependency-free runtime guards). A document is validated completely into a
 * detached snapshot before any card is counted, so hostile getters/proxies cannot mutate the
 * outcome between validation and projection. Any malformed input fails closed to zero.
 *
 * R143 r2 (242-IR-r143-rev) exact zod@4.6.7 parity hardening:
 * - D1: string min/max length is measured in Unicode code points (surrogate pairs count once, lone
 *   surrogates count once), not UTF-16 code units; all 17 bounded string fields use this helper.
 * - D2: the `cards` record uses zod `util.isPlainObject` semantics (Date/Map/Set/RegExp/class
 *   instances/arrays/TypedArrays/rejected), rejects any own enumerable symbol key, ignores
 *   non-enumerable own keys, and skips own `"__proto__"` before reading its value (so a
 *   `__proto__` card is never validated and never counted, while valid real siblings still count).
 * - D3: every strict object reads its known fields first and then checks own + inherited
 *   enumerable string keys via `for...in`; inherited unknowns, `Object.prototype` pollution and
 *   unknown keys injected while getters/traps run all fail closed.
 * - D4: every array is snapshotted once (one length read, one read per index, frozen plain copy);
 *   validation only consumes that immutable snapshot. R143 r3: metadata is JSON pure data where
 *   JS Proxies cannot exist, so `snapshotArray` uses `node:util` `types.isProxy` at entry and
 *   rejects ANY JS Proxy array fail-closed before reading length/indices — stateful Proxies such
 *   as length schedules [0,0,1]/[0,1]/[1,2,2] can no longer under-report length and light a
 *   phantom orange. Ordinary non-Proxy arrays keep the single immutable snapshot path.
 * - R143 r3 N1: all seven zod strict objects read ONE declared field at a time in the exact
 *   `shared/choices.ts` shape order and validate it (including nested structures) before touching
 *   the next field; unknown keys are checked via `for...in` only after every field was read and
 *   validated. Getter side effects therefore observe the same order as real zod@4.6.7.
 *
 * Legacy compatibility boundary (same as the workbench schema): a complete v1 document may still
 * carry v0.4.1 cards without `resolved`, old submissions without `delivery`, and omitted
 * `mode`/`allowNote` defaults; the document envelope itself (`version`, `agentId`, `nextSeq`,
 * `archivedAt`, `updatedAt`, `cards`) is mandatory. Documents missing the envelope (for example
 * the old minimal `{ archivedAt: null, cards }` shape) are invalid and fail closed.
 */
export const SESSION_WORKBENCH_CHOICES_METADATA_KEY = "session-workbench-choices";

export interface PendingChoicesSummary {
  count: number;
  earliestExpiresAt: number | null;
}

function emptySummary(): PendingChoicesSummary {
  return { count: 0, earliestExpiresAt: null };
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ---------------------------------------------------------------------------------------------
 * Authoritative schema mirror (session-workbench v0.7.4 shared/choices.ts + zod@4.6.7).
 * Every property is read once at its validation site; the caller never re-reads raw metadata.
 * ------------------------------------------------------------------------------------------- */

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ACTION_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;
const HIGH_SURROGATE_RE = /[\uD800-\uDBFF]/;

const CHOICE_MODES: ReadonlySet<string> = new Set(["multi", "single", "text"]);
const ACTION_KINDS: ReadonlySet<string> = new Set(["primary", "secondary", "danger"]);
const DELIVERY_STATES: ReadonlySet<string> = new Set(["pending", "sent", "failed"]);
const RESOLVE_REASONS: ReadonlySet<string> = new Set(["answered_in_chat", "withdrawn", "superseded"]);

const DOC_KEYS: ReadonlySet<string> = new Set(["version", "agentId", "nextSeq", "archivedAt", "updatedAt", "cards"]);
const GROUP_KEYS: ReadonlySet<string> = new Set(["id", "label"]);
const ITEM_KEYS: ReadonlySet<string> = new Set(["id", "label", "description", "recommended", "detail", "groupId", "defaultChecked"]);
const ACTION_KEYS: ReadonlySet<string> = new Set(["id", "label", "kind", "submitsSelections"]);
const SUBMISSION_KEYS: ReadonlySet<string> = new Set(["action", "selectedIds", "note", "messageId", "submittedAt", "sendFailed", "delivery"]);
const RESOLVED_KEYS: ReadonlySet<string> = new Set(["at", "reason", "note"]);
const CARD_KEYS: ReadonlySet<string> = new Set([
  "cardId",
  "inputKey",
  "title",
  "hint",
  "detail",
  "mode",
  "allowNote",
  "notePlaceholder",
  "noteRequired",
  "groups",
  "items",
  "actions",
  "createdAt",
  "expiresAt",
  "submission",
  "resolved",
]);

/**
 * D3: zod strict object checks keys only after its shape fields were validated, using one
 * `for...in` over own AND inherited enumerable string keys. Unknown keys (including an enumerable
 * `__proto__` or prototype pollution) reject the whole object; symbol keys are not seen by
 * `for...in` and are ignored by zod strict objects. Must be called after all known fields have
 * been read and validated so dynamically injected keys are observed too.
 */
function hasOnlyDeclaredEnumerableKeys(record: UnknownRecord, allowed: ReadonlySet<string>): boolean {
  for (const key in record) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/** D2: exact mirror of zod@4.6.7 util.isPlainObject for the `cards` record schema. */
function isPlainObjectRecord(value: unknown): value is UnknownRecord {
  if (!isRecord(value)) return false;
  const ctor = value.constructor;
  if (ctor === undefined) return true;
  if (typeof ctor !== "function") return true;
  const prot = (ctor as { prototype?: unknown }).prototype;
  if (typeof prot !== "object" || prot === null || Array.isArray(prot)) return false;
  if (!Object.prototype.hasOwnProperty.call(prot, "isPrototypeOf")) return false;
  return true;
}

/**
 * D1: zod@4.6.7 util.codePointLength — a surrogate pair counts as one code point, a lone
 * surrogate as one. Equivalent to zod's optimized scanner (and to [...str].length).
 */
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

/** Zod `z.number().int().nonnegative()` (zod 4 int also requires a safe integer; -0 is accepted). */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Zod `z.number().int().positive()` (safe integer). */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** D1: Zod `z.string().min(min).max(max)` measured in Unicode code points, no trim transform. */
function isBoundedString(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value);
  return length >= min && length <= max;
}

/** D1: Zod `z.string().trim().min(min).max(max)`: trim first, then count code points. */
function isTrimmedBoundedString(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value.trim());
  return length >= min && length <= max;
}

/** Zod `z.string().max(max).optional()` with no trim transform. */
function isOptionalBoundedString(value: unknown, max: number): boolean {
  return value === undefined || isBoundedString(value, 0, max);
}

/** Zod `z.string().trim().max(max).optional()`. */
function isOptionalTrimmedString(value: unknown, max: number): boolean {
  return value === undefined || isTrimmedBoundedString(value, 0, max);
}

/** Zod `z.boolean().optional()`. */
function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

/** Zod `z.enum(values).optional()`. */
function isOptionalEnum(value: unknown, values: ReadonlySet<string>): boolean {
  return value === undefined || (typeof value === "string" && values.has(value));
}

function isId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

/**
 * D4: take a one-time, immutable plain-array snapshot. R143 r3: any JS Proxy array is rejected
 * fail-closed immediately via `node:util` `types.isProxy`, before reading length or any index;
 * this decouples safety from zod's private read counts and closes stateful-Proxy TOCTOU phantom
 * orange for good. For ordinary (non-Proxy) arrays the length is read exactly once and each index
 * is read exactly once into a fresh frozen array; every later check consumes only the snapshot.
 */
function snapshotArray(value: unknown, maxLength: number): readonly unknown[] | null {
  if (types.isProxy(value)) return null;
  if (!Array.isArray(value)) return null;
  const length: unknown = value.length;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > maxLength) return null;
  const snapshot = new Array<unknown>(length);
  for (let index = 0; index < length; index += 1) {
    snapshot[index] = value[index];
  }
  return Object.freeze(snapshot);
}

function isValidChoiceGroup(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // R143 r3 N1: zod shape order — id, label; read + validate each before reading the next.
  const id = value.id;
  if (!isId(id)) return false;
  const label = value.label;
  if (!isTrimmedBoundedString(label, 1, 80)) return false;
  return hasOnlyDeclaredEnumerableKeys(value, GROUP_KEYS);
}

function isValidChoiceItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // R143 r3 N1: zod shape order — id, label, description, recommended, detail, groupId, defaultChecked.
  const id = value.id;
  if (!isId(id)) return false;
  const label = value.label;
  if (!isTrimmedBoundedString(label, 1, 160)) return false;
  const description = value.description;
  if (!isOptionalTrimmedString(description, 300)) return false;
  const recommended = value.recommended;
  if (!isOptionalBoolean(recommended)) return false;
  const detail = value.detail;
  if (!isOptionalTrimmedString(detail, 600)) return false;
  const groupId = value.groupId;
  if (groupId !== undefined && !isId(groupId)) return false;
  const defaultChecked = value.defaultChecked;
  if (!isOptionalBoolean(defaultChecked)) return false;
  return hasOnlyDeclaredEnumerableKeys(value, ITEM_KEYS);
}

function isValidChoiceAction(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // R143 r3 N1: zod shape order — id, label, kind, submitsSelections.
  const id = value.id;
  if (typeof id !== "string" || !ACTION_ID_RE.test(id)) return false;
  const label = value.label;
  if (!isTrimmedBoundedString(label, 1, 40)) return false;
  const kind = value.kind;
  if (!isOptionalEnum(kind, ACTION_KINDS)) return false;
  const submitsSelections = value.submitsSelections;
  if (!isOptionalBoolean(submitsSelections)) return false;
  return hasOnlyDeclaredEnumerableKeys(value, ACTION_KEYS);
}

function isValidChoiceSubmission(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // R143 r3 N1: zod shape order — action, selectedIds, note, messageId, submittedAt, sendFailed,
  // delivery; each field is read and fully validated before the next field is touched.
  const action = value.action;
  if (!isBoundedString(action, 1, 32)) return false;
  const selectedIds = value.selectedIds;
  const selectedIdsSnapshot = snapshotArray(selectedIds, 50);
  if (selectedIdsSnapshot === null) return false;
  for (let index = 0; index < selectedIdsSnapshot.length; index += 1) {
    if (!isBoundedString(selectedIdsSnapshot[index], 1, 32)) return false;
  }
  const note = value.note;
  if (note !== undefined && !isBoundedString(note, 1, 4000)) return false;
  const messageId = value.messageId;
  if (!isBoundedString(messageId, 1, 256)) return false;
  const submittedAt = value.submittedAt;
  if (!isNonNegativeInteger(submittedAt)) return false;
  const sendFailed = value.sendFailed;
  if (typeof sendFailed !== "boolean") return false;
  const delivery = value.delivery;
  if (delivery !== undefined) {
    if (typeof delivery !== "string" || !DELIVERY_STATES.has(delivery)) return false;
  }
  if (!hasOnlyDeclaredEnumerableKeys(value, SUBMISSION_KEYS)) return false;
  // superRefine runs after the strict shape parse: explicit delivery and legacy sendFailed agree.
  if (delivery !== undefined && sendFailed !== (delivery === "failed")) return false;
  return true;
}

function isValidChoiceResolved(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // R143 r3 N1: zod shape order — at, reason, note.
  const at = value.at;
  if (!isNonNegativeInteger(at)) return false;
  const reason = value.reason;
  if (typeof reason !== "string" || !RESOLVE_REASONS.has(reason)) return false;
  const note = value.note;
  if (note !== undefined && !isBoundedString(note, 1, 300)) return false;
  return hasOnlyDeclaredEnumerableKeys(value, RESOLVED_KEYS);
}

/** Detached card facts derived only from a fully validated stored card. */
interface ValidatedCard {
  expiresAt: number;
  hasSubmission: boolean;
  hasResolved: boolean;
}

function parseStoredChoiceCard(value: unknown): ValidatedCard | null {
  if (!isRecord(value)) return null;
  // R143 r3 N1: exact storedChoiceCardSchema shape order; never destructure/read a later field
  // before the current field (including its nested arrays/objects) has been fully validated.
  const cardId = value.cardId;
  if (!isBoundedString(cardId, 1, 64)) return null;
  const inputKey = value.inputKey;
  if (!isBoundedString(inputKey, 1, 8000)) return null;
  const title = value.title;
  if (!isBoundedString(title, 1, 120)) return null;
  const hint = value.hint;
  if (!isOptionalBoundedString(hint, 300)) return null;
  const detail = value.detail;
  if (!isOptionalBoundedString(detail, 2000)) return null;
  const mode = value.mode;
  if (!isOptionalEnum(mode, CHOICE_MODES)) return null; // omitted -> default "multi"
  const allowNote = value.allowNote;
  if (!isOptionalBoolean(allowNote)) return null; // omitted -> default false
  const notePlaceholder = value.notePlaceholder;
  if (!isOptionalBoundedString(notePlaceholder, 200)) return null;
  const noteRequired = value.noteRequired;
  if (!isOptionalBoolean(noteRequired)) return null;
  const groups = value.groups;
  const groupsSnapshot = snapshotArray(groups, 8);
  if (groupsSnapshot === null) return null;
  for (let index = 0; index < groupsSnapshot.length; index += 1) {
    if (!isValidChoiceGroup(groupsSnapshot[index])) return null;
  }
  const items = value.items;
  const itemsSnapshot = snapshotArray(items, 50);
  if (itemsSnapshot === null) return null;
  for (let index = 0; index < itemsSnapshot.length; index += 1) {
    if (!isValidChoiceItem(itemsSnapshot[index])) return null;
  }
  const actions = value.actions;
  const actionsSnapshot = snapshotArray(actions, 4);
  if (actionsSnapshot === null || actionsSnapshot.length < 1) return null;
  for (let index = 0; index < actionsSnapshot.length; index += 1) {
    if (!isValidChoiceAction(actionsSnapshot[index])) return null;
  }
  const createdAt = value.createdAt;
  if (!isNonNegativeInteger(createdAt)) return null;
  const expiresAt = value.expiresAt;
  if (!isNonNegativeInteger(expiresAt)) return null;
  // `submission` is required nullable; undefined/missing is invalid, null is "not submitted".
  const submission = value.submission;
  if (submission !== null && !isValidChoiceSubmission(submission)) return null;
  // `resolved` is nullable().optional(): undefined/null mean unresolved; any other value validates.
  const resolved = value.resolved;
  if (resolved !== undefined && resolved !== null && !isValidChoiceResolved(resolved)) return null;
  // D3: strict check runs after all known fields/nested values have been read and validated.
  if (!hasOnlyDeclaredEnumerableKeys(value, CARD_KEYS)) return null;
  return {
    expiresAt,
    hasSubmission: submission !== null,
    hasResolved: resolved !== undefined && resolved !== null,
  };
}

interface ValidatedChoicesDoc {
  agentId: string;
  archivedAt: number | null;
  cards: ValidatedCard[];
}

/**
 * D2: mirror zod's z.record(z.string(), storedChoiceCardSchema) iteration on a plain record:
 * - Reflect.ownKeys + enumerable filter (own non-enumerable keys ignored; inherited keys ignored);
 * - own enumerable symbol keys fail the key schema and reject the whole record;
 * - own enumerable "__proto__" is skipped before its value is read or validated, so it never
 *   counts as a card and never invalidates valid real siblings.
 */
function parseCardsRecord(value: unknown): ValidatedCard[] | null {
  if (!isPlainObjectRecord(value)) return null;
  const validatedCards: ValidatedCard[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (key === "__proto__") continue;
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    if (typeof key !== "string") return null;
    const card = parseStoredChoiceCard(value[key]);
    if (card === null) return null; // one invalid card invalidates the whole document
    validatedCards.push(card);
  }
  return validatedCards;
}

function parseChoicesDoc(rawMetadataValue: unknown): ValidatedChoicesDoc | null {
  if (!isRecord(rawMetadataValue)) return null;
  // R143 r3 N1: exact choicesDocSchema shape order — version, agentId, nextSeq, archivedAt,
  // updatedAt, cards; read + validate each before touching the next.
  const version = rawMetadataValue.version;
  if (version !== 1) return null;
  const agentId = rawMetadataValue.agentId;
  if (!isBoundedString(agentId, 1, 256)) return null;
  const nextSeq = rawMetadataValue.nextSeq;
  if (!isPositiveInteger(nextSeq)) return null;
  const archivedAt = rawMetadataValue.archivedAt;
  if (archivedAt !== null && !isNonNegativeInteger(archivedAt)) return null;
  const updatedAt = rawMetadataValue.updatedAt;
  if (!isNonNegativeInteger(updatedAt)) return null;
  const cards = rawMetadataValue.cards;
  const validatedCards = parseCardsRecord(cards);
  if (validatedCards === null) return null;
  // D3: for...in check after the declared fields (including cards) were read and validated.
  if (!hasOnlyDeclaredEnumerableKeys(rawMetadataValue, DOC_KEYS)) return null;
  return { agentId, archivedAt, cards: validatedCards };
}

/**
 * Pure defensive summary of a raw `metadata["session-workbench-choices"]` value at time `now`.
 *
 * A document counts only when the whole value passes the strict v0.7.4 `choicesDocSchema`:
 * - strict version-1 envelope (`version`, `agentId`, `nextSeq`, `archivedAt`, `updatedAt`, `cards`)
 *   with no unknown enumerable own/inherited keys and safe-integer timestamps/counters;
 * - `cards` is a plain record (zod `isPlainObject`), with own enumerable symbol keys rejected and
 *   own enumerable `__proto__` skipped exactly like zod's record parser;
 * - every card in `cards` passes `storedChoiceCardSchema` (including all nested groups/items/
 *   actions/submission/resolved strict objects and bounds); one malformed card rejects the whole
 *   document;
 * - string bounds are measured in Unicode code points (zod@4.6.7), and arrays are immutable
 *   one-read snapshots (no stateful Proxy length TOCTOU);
 * - when `expectedAgentId` is provided it must be a non-empty string exactly equal to `doc.agentId`
 *   (an empty/non-string owner or a mismatch fails closed; omitting the third argument preserves the
 *   original owner-agnostic pure-helper signature);
 * - `doc.archivedAt === null`.
 *
 * Within a valid unarchived document a card is awaiting the user only when ALL of:
 * - `card.submission === null` (once submitted, even with `sendFailed: true`, it is not awaiting);
 * - `card.resolved == null` (withdrawn / answered_in_chat / superseded are resolved; v0.4.1 cards
 *   may omit `resolved` entirely and are treated as unresolved);
 * - `expiresAt > now` (strictly in the future: `expiresAt === now` is already expired).
 *
 * Malformed/missing/hostile values (throwing getters, revoked or trapping proxies, cycles) fail
 * closed to zero without throwing.
 */
export function summarizePendingChoices(
  rawMetadataValue: unknown,
  now: number,
  expectedAgentId?: string,
): PendingChoicesSummary {
  try {
    if (rawMetadataValue === undefined || rawMetadataValue === null) return emptySummary();
    const doc = parseChoicesDoc(rawMetadataValue);
    if (doc === null || doc.archivedAt !== null) return emptySummary();
    if (expectedAgentId !== undefined) {
      if (typeof expectedAgentId !== "string" || expectedAgentId.length === 0 || doc.agentId !== expectedAgentId) {
        return emptySummary();
      }
    }
    let count = 0;
    let earliestExpiresAt: number | null = null;
    for (const card of doc.cards) {
      if (card.hasSubmission || card.hasResolved) continue;
      if (!(card.expiresAt > now)) continue;
      count += 1;
      if (earliestExpiresAt === null || card.expiresAt < earliestExpiresAt) earliestExpiresAt = card.expiresAt;
    }
    if (count === 0 || earliestExpiresAt === null) return emptySummary();
    return { count, earliestExpiresAt };
  } catch {
    // Hostile getters/proxies in arbitrary metadata must never crash classification/reporting.
    return emptySummary();
  }
}

/**
 * Defensive summary for one agent. Only top-level main sessions participate; children,
 * background, archived and closed sessions always yield zero. R143: ownership is mandatory —
 * the current `agent.id` is passed to the strict document validator, so a missing/empty/non-string
 * id or a document whose `agentId` belongs to another session fails closed to zero. Never throws.
 */
export function pendingChoicesSummary(agent: AgentLike | null | undefined, now: number): PendingChoicesSummary {
  try {
    if (!agent || !isMainSession(agent)) return emptySummary();
    const metadata = agent.metadata;
    if (!isRecord(metadata)) return emptySummary();
    const agentId = agent.id;
    if (typeof agentId !== "string" || agentId.length === 0) return emptySummary();
    return summarizePendingChoices(metadata[SESSION_WORKBENCH_CHOICES_METADATA_KEY], now, agentId);
  } catch {
    return emptySummary();
  }
}

/** True when a top-level main session has at least one unanswered, unresolved, unexpired card in a valid document it owns. */
export function hasPendingUserChoices(agent: AgentLike | null | undefined, now: number = Date.now()): boolean {
  return pendingChoicesSummary(agent, now).count > 0;
}
