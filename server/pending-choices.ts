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
 * Authoritative schema mirror (session-workbench v0.7.4 shared/choices.ts).
 * Every property is read once at its validation site; the caller never re-reads raw metadata.
 * ------------------------------------------------------------------------------------------- */

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ACTION_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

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

/** Zod strict object: only own enumerable string keys are inspected and unknown keys reject. */
function hasOnlyKeys(record: UnknownRecord, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/** Zod `z.number().int().nonnegative()` (zod 4 int also requires a safe integer; -0 is accepted). */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Zod `z.number().int().positive()` (safe integer). */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Zod `z.string().min(min).max(max)` with no trim transform. */
function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

/** Zod `z.string().trim().min(min).max(max)`: trim happens before the length checks. */
function isTrimmedBoundedString(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string") return false;
  const length = value.trim().length;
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

function isValidChoiceGroup(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, GROUP_KEYS)) return false;
  const { id, label } = value;
  return isId(id) && isTrimmedBoundedString(label, 1, 80);
}

function isValidChoiceItem(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ITEM_KEYS)) return false;
  const { id, label, description, recommended, detail, groupId, defaultChecked } = value;
  if (!isId(id)) return false;
  if (!isTrimmedBoundedString(label, 1, 160)) return false;
  if (!isOptionalTrimmedString(description, 300)) return false;
  if (!isOptionalBoolean(recommended)) return false;
  if (!isOptionalTrimmedString(detail, 600)) return false;
  if (groupId !== undefined && !isId(groupId)) return false;
  if (!isOptionalBoolean(defaultChecked)) return false;
  return true;
}

function isValidChoiceAction(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ACTION_KEYS)) return false;
  const { id, label, kind, submitsSelections } = value;
  if (typeof id !== "string" || !ACTION_ID_RE.test(id)) return false;
  if (!isTrimmedBoundedString(label, 1, 40)) return false;
  if (!isOptionalEnum(kind, ACTION_KINDS)) return false;
  if (!isOptionalBoolean(submitsSelections)) return false;
  return true;
}

function isValidChoiceSubmission(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, SUBMISSION_KEYS)) return false;
  const { action, selectedIds, note, messageId, submittedAt, sendFailed, delivery } = value;
  if (!isBoundedString(action, 1, 32)) return false;
  if (!Array.isArray(selectedIds) || selectedIds.length > 50) return false;
  for (let index = 0; index < selectedIds.length; index += 1) {
    if (!isBoundedString(selectedIds[index], 1, 32)) return false;
  }
  if (note !== undefined && !isBoundedString(note, 1, 4000)) return false;
  if (!isBoundedString(messageId, 1, 256)) return false;
  if (!isNonNegativeInteger(submittedAt)) return false;
  if (typeof sendFailed !== "boolean") return false;
  if (delivery !== undefined) {
    if (typeof delivery !== "string" || !DELIVERY_STATES.has(delivery)) return false;
    // superRefine: explicit delivery and legacy sendFailed must agree.
    if (sendFailed !== (delivery === "failed")) return false;
  }
  return true;
}

function isValidChoiceResolved(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, RESOLVED_KEYS)) return false;
  const { at, reason, note } = value;
  if (!isNonNegativeInteger(at)) return false;
  if (typeof reason !== "string" || !RESOLVE_REASONS.has(reason)) return false;
  if (note !== undefined && !isBoundedString(note, 1, 300)) return false;
  return true;
}

/** Detached card facts derived only from a fully validated stored card. */
interface ValidatedCard {
  expiresAt: number;
  hasSubmission: boolean;
  hasResolved: boolean;
}

function parseStoredChoiceCard(value: unknown): ValidatedCard | null {
  if (!isRecord(value) || !hasOnlyKeys(value, CARD_KEYS)) return null;
  const {
    cardId,
    inputKey,
    title,
    hint,
    detail,
    mode,
    allowNote,
    notePlaceholder,
    noteRequired,
    groups,
    items,
    actions,
    createdAt,
    expiresAt,
    submission,
    resolved,
  } = value;
  if (!isBoundedString(cardId, 1, 64)) return null;
  if (!isBoundedString(inputKey, 1, 8000)) return null;
  if (!isBoundedString(title, 1, 120)) return null;
  if (!isOptionalBoundedString(hint, 300)) return null;
  if (!isOptionalBoundedString(detail, 2000)) return null;
  if (!isOptionalEnum(mode, CHOICE_MODES)) return null; // omitted -> default "multi"
  if (!isOptionalBoolean(allowNote)) return null; // omitted -> default false
  if (!isOptionalBoundedString(notePlaceholder, 200)) return null;
  if (!isOptionalBoolean(noteRequired)) return null;
  if (!Array.isArray(groups) || groups.length > 8) return null;
  for (let index = 0; index < groups.length; index += 1) {
    if (!isValidChoiceGroup(groups[index])) return null;
  }
  if (!Array.isArray(items) || items.length > 50) return null;
  for (let index = 0; index < items.length; index += 1) {
    if (!isValidChoiceItem(items[index])) return null;
  }
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 4) return null;
  for (let index = 0; index < actions.length; index += 1) {
    if (!isValidChoiceAction(actions[index])) return null;
  }
  if (!isNonNegativeInteger(createdAt)) return null;
  if (!isNonNegativeInteger(expiresAt)) return null;
  // `submission` is required nullable; undefined/missing is invalid, null is "not submitted".
  if (submission !== null && !isValidChoiceSubmission(submission)) return null;
  // `resolved` is nullable().optional(): undefined/null mean unresolved; any other value validates.
  if (resolved !== undefined && resolved !== null && !isValidChoiceResolved(resolved)) return null;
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

function parseChoicesDoc(rawMetadataValue: unknown): ValidatedChoicesDoc | null {
  if (!isRecord(rawMetadataValue) || !hasOnlyKeys(rawMetadataValue, DOC_KEYS)) return null;
  const { version, agentId, nextSeq, archivedAt, updatedAt, cards } = rawMetadataValue;
  if (version !== 1) return null;
  if (!isBoundedString(agentId, 1, 256)) return null;
  if (!isPositiveInteger(nextSeq)) return null;
  if (archivedAt !== null && !isNonNegativeInteger(archivedAt)) return null;
  if (!isNonNegativeInteger(updatedAt)) return null;
  if (!isRecord(cards)) return null;
  const validatedCards: ValidatedCard[] = [];
  for (const key of Object.keys(cards)) {
    const card = parseStoredChoiceCard(cards[key]);
    if (card === null) return null; // one invalid card invalidates the whole document
    validatedCards.push(card);
  }
  return { agentId, archivedAt, cards: validatedCards };
}

/**
 * Pure defensive summary of a raw `metadata["session-workbench-choices"]` value at time `now`.
 *
 * A document counts only when the whole value passes the strict v0.7.4 `choicesDocSchema`:
 * - strict version-1 envelope (`version`, `agentId`, `nextSeq`, `archivedAt`, `updatedAt`, `cards`)
 *   with no unknown keys and safe-integer timestamps/counters;
 * - every card in `cards` passes `storedChoiceCardSchema` (including all nested groups/items/
 *   actions/submission/resolved strict objects and bounds); one malformed card rejects the whole
 *   document;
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
