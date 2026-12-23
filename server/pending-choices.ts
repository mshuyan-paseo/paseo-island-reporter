import type { AgentLike } from "./agent-fields.ts";
import { isMainSession } from "./filter.ts";

/**
 * R50 (dispatch 187): session-workbench choice cards live under the single authoritative
 * `agent.metadata["session-workbench-choices"]` key (shared with session-workbench dispatch 184
 * and remote-workspaces-sidebar dispatch 186). This module is a defensive read-only projection:
 * it never mutates metadata, never throws on malformed input, and only ever considers top-level
 * main sessions (child sessions are excluded by isMainSession and never roll up choices).
 */
export const SESSION_WORKBENCH_CHOICES_METADATA_KEY = "session-workbench-choices";

export interface PendingChoicesSummary {
  count: number;
  earliestExpiresAt: number | null;
}

function emptySummary(): PendingChoicesSummary {
  return { count: 0, earliestExpiresAt: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pure defensive summary of a raw `metadata["session-workbench-choices"]` value at time `now`.
 *
 * A card is awaiting the user only when ALL of:
 * - the document is a non-null non-array object with `archivedAt == null`;
 * - `doc.cards` is a non-null non-array object; each card value is itself such an object;
 * - `card.submission == null` (once submitted, even with `sendFailed: true`, it is no longer
 *   awaiting the user);
 * - `card.resolved == null` (withdrawn / answered_in_chat / superseded are resolved);
 * - `typeof card.expiresAt === "number" && Number.isFinite(card.expiresAt) && card.expiresAt > now`
 *   (strictly in the future: `expiresAt === now` is already expired).
 *
 * Legacy v0.4.1 cards without `resolved` and documents without newer optional fields parse
 * defensively. Malformed/missing values fail closed to zero without throwing.
 */
export function summarizePendingChoices(rawMetadataValue: unknown, now: number): PendingChoicesSummary {
  try {
    if (!isRecord(rawMetadataValue)) return emptySummary();
    const doc = rawMetadataValue;
    if (doc.archivedAt != null) return emptySummary();
    const cards = doc.cards;
    if (!isRecord(cards)) return emptySummary();
    let count = 0;
    let earliestExpiresAt: number | null = null;
    for (const card of Object.values(cards)) {
      if (!isRecord(card)) continue;
      if (card.submission != null) continue;
      if (card.resolved != null) continue;
      const expiresAt = card.expiresAt;
      if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || !(expiresAt > now)) continue;
      count += 1;
      if (earliestExpiresAt === null || expiresAt < earliestExpiresAt) earliestExpiresAt = expiresAt;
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
 * background, archived and closed sessions always yield zero. Never throws.
 */
export function pendingChoicesSummary(agent: AgentLike | null | undefined, now: number): PendingChoicesSummary {
  try {
    if (!agent || !isMainSession(agent)) return emptySummary();
    const metadata = agent.metadata;
    if (!isRecord(metadata)) return emptySummary();
    return summarizePendingChoices(metadata[SESSION_WORKBENCH_CHOICES_METADATA_KEY], now);
  } catch {
    return emptySummary();
  }
}

/** True when a top-level main session has at least one unanswered, unresolved, unexpired card. */
export function hasPendingUserChoices(agent: AgentLike | null | undefined, now: number = Date.now()): boolean {
  return pendingChoicesSummary(agent, now).count > 0;
}
