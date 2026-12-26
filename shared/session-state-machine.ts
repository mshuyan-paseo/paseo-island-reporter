/**
 * R165 — unified six-state session state machine (shared pure module).
 *
 * ONE authority for every Paseo plugin that renders a session state (remote-workspaces-sidebar
 * RN/Web client, paseo-island-reporter Node server, and any future consumer). The module has
 * ZERO imports: no Node builtin, no React / React Native, no @getpaseo/* runtime, no DOM, no
 * timers, no I/O and no global state. It is plain erasable TypeScript, safe in a browser bundle,
 * React Native, esbuild, the Paseo host compiler and `node --test`.
 *
 * Inputs (all authority stays upstream):
 *   - `officialBucket`: the output of Paseo's official `deriveAgentStateBucket(...)`
 *     (`"needs_input" | "failed" | "running" | "waiting" | "attention" | "done"`). This module
 *     NEVER re-derives, re-orders or invents an official bucket.
 *   - `isChild`: true for a child session / background subtask. Every consumer derives it through
 *     the SAME pure `isChildSessionSignals(...)` below instead of keeping private copies.
 *   - `hasPendingWorkbenchConfirmation`: true when the session-workbench QA panel has a pending
 *     confirmation card OR unread QA content for this session (derived by each consumer from the
 *     authoritative session-workbench contract at its own evaluation instant).
 *
 * The six mutually exclusive unified states, in strict priority order (c-27):
 *   needs_confirm(6) > error(5) > running(4) > waiting(3) > needs_review(2) > done(1)
 *
 * Axioms:
 *   1. MAIN session (`isChild === false`):
 *      - `hasPendingWorkbenchConfirmation === true` wins over EVERY official bucket and returns
 *        `needs_confirm`; once the workbench signal clears the result automatically falls back to
 *        the underlying official bucket.
 *      - otherwise: needs_input -> needs_confirm, failed -> error, running -> running,
 *        waiting -> waiting, attention -> needs_review, done -> done.
 *   2. CHILD / BACKGROUND subtask (`isChild === true`):
 *      - NEVER `needs_review`: official `attention` (finished unread) is forced to `done`.
 *      - The workbench QA signal is inert (forced ignored / false). Only the official
 *        `needs_input` bucket — a real permission-approval popup — can make a child
 *        `needs_confirm`.
 *      - Therefore a child only reaches needs_confirm (official permission only) | error |
 *        running | waiting | done, and every normally finished child is 100% `done`.
 *   3. Workspace aggregation: `aggregateUnifiedSessionState(states)` returns `"done"` for the
 *      empty set and otherwise the single highest-priority state. A just-finished child (`done`)
 *      can therefore never tint a workspace `needs_review` or `needs_confirm`.
 *
 * Pure, deterministic, total over the documented input domain. No function mutates its inputs.
 */

/** Official Paseo buckets — byte-identical to `@getpaseo/protocol` `WorkspaceStateBucket`. */
export type OfficialAgentStateBucket =
  | "needs_input"
  | "failed"
  | "running"
  | "waiting"
  | "attention"
  | "done";

/** The one and only six-state vocabulary shared by every surface. */
export type UnifiedSessionState =
  | "needs_confirm" // 1. 待确认（橙）: QA panel has content (interactive main only) OR official needs_input (permission approval)
  | "error" // 2. 出错（红）: official failed (unread error)
  | "running" // 3. 运行中（蓝）: official running
  | "waiting" // 4. 等待中（青）: official waiting (main suspended on child/background callback)
  | "needs_review" // 5. 待查看（绿）: interactive main only (!isChild) AND official attention (finished unread)
  | "done"; // 6. 已完成（灰）: finished+read / idle / closed, and EVERY normally finished child

/** Numeric priority rank; bigger outranks smaller. */
export const UNIFIED_SESSION_STATE_PRIORITY: Readonly<Record<UnifiedSessionState, number>> = Object.freeze({
  needs_confirm: 6,
  error: 5,
  running: 4,
  waiting: 3,
  needs_review: 2,
  done: 1,
});

/** Canonical order from strongest priority to weakest (also the display/group order). */
export const UNIFIED_SESSION_STATE_ORDER = Object.freeze([
  "needs_confirm",
  "error",
  "running",
  "waiting",
  "needs_review",
  "done",
] as const);

/** The single Chinese visible label source for the six unified states. */
export const UNIFIED_SESSION_STATE_LABELS: Readonly<Record<UnifiedSessionState, string>> = Object.freeze({
  needs_confirm: "待确认",
  error: "出错",
  running: "运行中",
  waiting: "等待中",
  needs_review: "待查看",
  done: "已完成",
});

/** Safe, never-throwing rendering for error messages (BigInt/circular/hostile values included). */
function describeUnsupportedValue(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    // BigInt, circular structures and throwing toJSON fall through to String().
  }
  try {
    return String(value);
  } catch {
    return "<unprintable>";
  }
}

/**
 * R165 r2 REQ-2 — the one fail-fast guard shared by every rank-aware public helper. A state is
 * legal only when it is a primitive string that is an OWN key of UNIFIED_SESSION_STATE_PRIORITY.
 * Prototype-chain members ("toString", "constructor", "__proto__", "hasOwnProperty", ...),
 * unknown strings, undefined, null, BigInt, numbers, booleans, arrays, boxed Strings, objects
 * and symbols all throw RangeError; nothing leaks a Function, undefined, NaN or a silent
 * boolean. The typeof gate prevents property-key coercion from disguising dirty values (for
 * example `["done"]` or an object whose toString() returns "done") as valid keys, and also
 * guarantees hostile objects surface as RangeError instead of TypeError.
 */
export function assertUnifiedSessionState(state: unknown): asserts state is UnifiedSessionState {
  let isOwnState = false;
  if (typeof state === "string") {
    try {
      isOwnState = Object.prototype.hasOwnProperty.call(UNIFIED_SESSION_STATE_PRIORITY, state);
    } catch {
      isOwnState = false;
    }
  }
  if (!isOwnState) {
    throw new RangeError(`R165 session-state-machine: unsupported unified session state ${describeUnsupportedValue(state)}`);
  }
}

/** Highest-priority numeric rank of a unified state; anything but an own valid state throws RangeError. */
export function unifiedSessionStatePriority(state: UnifiedSessionState): number {
  assertUnifiedSessionState(state);
  return UNIFIED_SESSION_STATE_PRIORITY[state];
}

/**
 * Total-order comparator, strongest priority first: returns a negative number when `left`
 * outranks `right`, 0 when equal, positive when `left` ranks lower. Drop-in for
 * `Array.prototype.sort` (`states.sort(compareUnifiedSessionState)` leads with needs_confirm)
 * and mirror of the sidebar's `compareIndicatorSeverity`.
 */
export function compareUnifiedSessionState(left: UnifiedSessionState, right: UnifiedSessionState): number {
  assertUnifiedSessionState(left);
  assertUnifiedSessionState(right);
  return UNIFIED_SESSION_STATE_PRIORITY[right] - UNIFIED_SESSION_STATE_PRIORITY[left];
}

/** True for every valid unified state except the terminal `done` (gray); dirty inputs throw RangeError. */
export function isActiveUnifiedSessionState(state: UnifiedSessionState): boolean {
  assertUnifiedSessionState(state);
  return state !== "done";
}

/**
 * Workspace roll-up over any number of session states: `"done"` for the empty set, otherwise the
 * strictly highest-priority member. Idempotent, commutative, associative, with `"done"` as the
 * identity element. Finished children contribute only `"done"` and are therefore invisible to
 * the workspace's active tint. An empty input list returns `"done"`; any invalid member throws
 * RangeError through the shared own-state guard (never silently ignored or coerced).
 */
export function aggregateUnifiedSessionState(states: readonly UnifiedSessionState[]): UnifiedSessionState {
  let highest: UnifiedSessionState = "done";
  for (const state of states) {
    assertUnifiedSessionState(state);
    if (UNIFIED_SESSION_STATE_PRIORITY[state] > UNIFIED_SESSION_STATE_PRIORITY[highest]) highest = state;
  }
  return highest;
}

/* ---------------------------------------------------------------------------------------------
 * Child / background subtask classification — the single pure authority.
 * ------------------------------------------------------------------------------------------- */

/** Paseo's own child-session label; same key as sidebar R72 and island R146 filter. */
export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
/** Paseo's cross-host parent-server label; an own key still marks a child (frozen R72/R146 rule). */
export const PARENT_SERVER_LABEL = "paseo.parent-server-id";

/**
 * Loose, defensive view of every signal the fleet has ever used to mark a child/background
 * subtask. Every field is `unknown` on purpose: real SDK snapshots, sidebar rows and island
 * `AgentLike` objects are all assignable without casts, while malformed/hostile values are
 * rejected at runtime instead of trusted.
 */
export interface ChildSessionSignals {
  /** Snapshot parent field (`PluginAgentSnapshot.parentAgentId`). */
  readonly parentAgentId?: unknown;
  /** Sidebar parent pointer (`PluginAgentSnapshot.parentAgent` ref, or a direct pointer string). */
  readonly parentAgent?: unknown;
  /** Alternative nested pointer whose `parent.id` names the parent session. */
  readonly parent?: unknown;
  /** Own label map (`PluginAgentSnapshot.labels`); only OWN `paseo.parent-*` keys count. */
  readonly labels?: unknown;
  /** Background subtask flag: only the literal boolean `true` counts. */
  readonly background?: unknown;
}

const CHILD_SIGNAL_FIELDS = ["parentAgentId", "parentAgent", "parent", "labels", "background"] as const;

function isNonBlankString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** A parent pointer is a non-blank id string, or a ref-like object carrying a non-blank `.id`. */
function pointerIndicatesParent(value: unknown): boolean {
  if (isNonBlankString(value)) return true;
  if (typeof value !== "object" || value === null) return false;
  try {
    return isNonBlankString((value as { readonly id?: unknown }).id);
  } catch {
    return false;
  }
}

/**
 * THE unified child/background-subtask predicate. Returns true when ANY authoritative signal
 * holds:
 *   1. `parentAgentId` is a non-blank string (`parentAgentId` itself, not an object);
 *   2. `parentAgent` is a non-blank pointer string or a ref-like object with a non-blank `.id`;
 *   3. `parent` is a non-blank pointer string or a ref-like object with a non-blank `.id`
 *      (the `parent.id` form);
 *   4. `background === true` (strict literal boolean; `"true"`, `1`, boxed Booleans do not count);
 *   5. `labels` has an OWN key `paseo.parent-agent-id` or `paseo.parent-server-id`. Presence is
 *      authoritative and the value is irrelevant (frozen R72/R146 `hasOwn` semantics: an own key
 *      with `""`/whitespace/`undefined` still marks a child); inherited prototype keys NEVER count.
 *
 * Empty strings, whitespace-only pointers, non-strings, plain `{}` refs and other illegal types
 * are not parents. `null`/`undefined`/non-object inputs are not child signals. The function never
 * throws, never mutates its input and fails closed to `false` on hostile getters or proxies.
 */
export function isChildSessionSignals(signals: ChildSessionSignals | null | undefined): boolean {
  if (typeof signals !== "object" || signals === null || Array.isArray(signals)) return false;
  try {
    // Read each field once so hostile getters cannot produce inconsistent answers.
    const view = signals as Record<(typeof CHILD_SIGNAL_FIELDS)[number], unknown>;
    const parentAgentId = view.parentAgentId;
    const parentAgent = view.parentAgent;
    const parent = view.parent;
    const labels = view.labels;
    const background = view.background;
    // `parentAgentId` is a string field only: an object placed here is an illegal type, not a ref.
    if (isNonBlankString(parentAgentId)) return true;
    if (pointerIndicatesParent(parentAgent)) return true;
    if (pointerIndicatesParent(parent)) return true;
    if (background === true) return true;
    if (typeof labels === "object" && labels !== null && !Array.isArray(labels)) {
      if (Object.prototype.hasOwnProperty.call(labels, PARENT_AGENT_LABEL)) return true;
      if (Object.prototype.hasOwnProperty.call(labels, PARENT_SERVER_LABEL)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------------------------
 * State derivation.
 * ------------------------------------------------------------------------------------------- */

/** The three orthogonal authoritative inputs of one session's unified state. */
export interface UnifiedSessionStateInput {
  readonly officialBucket: OfficialAgentStateBucket;
  readonly isChild: boolean;
  readonly hasPendingWorkbenchConfirmation: boolean;
}

/**
 * Effective workbench confirmation signal after the child-isolation axiom: a child/background
 * subtask ALWAYS yields false, even when a stale or misrouted QA signal claims otherwise. Only a
 * main session with a literal `true` pending signal yields true.
 */
export function hasEffectiveWorkbenchConfirmation(
  input: Pick<UnifiedSessionStateInput, "isChild" | "hasPendingWorkbenchConfirmation">,
): boolean {
  return input.isChild !== true && input.hasPendingWorkbenchConfirmation === true;
}

/**
 * R165 r2 REQ-1: the single invalid-value exit. Error formatting must never replace the
 * RangeError with a TypeError: JSON.stringify is attempted first (inside try/catch), and any
 * failure (BigInt, circular structures, throwing toJSON) falls back to safe String(value).
 */
function unreachable(value: never): never {
  throw new RangeError(`R165 session-state-machine: unsupported value ${describeUnsupportedValue(value)}`);
}

/**
 * The one transition function: (officialBucket, isChild, hasPendingWorkbenchConfirmation) ->
 * exactly one UnifiedSessionState. Pure and deterministic. See the file header for the axioms;
 * the exhaustive 24-row truth table is locked by session-state-machine-selftest.mjs.
 */
export function deriveUnifiedSessionState(input: UnifiedSessionStateInput): UnifiedSessionState {
  // R165 r2 REQ-1: validate the official bucket FIRST and compute the official-derived base
  // state. An illegal bucket always throws RangeError here — never needs_confirm, never a
  // TypeError from error formatting — regardless of isChild or the QA pending signal.
  const isChild = input.isChild === true;
  let baseState: UnifiedSessionState;
  switch (input.officialBucket) {
    case "needs_input":
      // Pending permission approval: orange for a main session and for a child alike.
      baseState = "needs_confirm";
      break;
    case "failed":
      baseState = "error";
      break;
    case "running":
      baseState = "running";
      break;
    case "waiting":
      baseState = "waiting";
      break;
    case "attention":
      // Finished unread: only an interactive main session gets the green review state; a
      // finished child is plain done.
      baseState = isChild ? "done" : "needs_review";
      break;
    case "done":
      baseState = "done";
      break;
    default:
      return unreachable(input.officialBucket);
  }
  // Main-session QA pending outranks every VALIDATED official bucket (orange first). Child
  // signals are normalized away by hasEffectiveWorkbenchConfirmation, so a child can only become
  // needs_confirm through official needs_input; clearing QA falls back to baseState.
  return hasEffectiveWorkbenchConfirmation(input) ? "needs_confirm" : baseState;
}

/** Alias of `deriveUnifiedSessionState` for adapter call sites that read better as "resolve". */
export const resolveUnifiedSessionState = deriveUnifiedSessionState;

/* ---------------------------------------------------------------------------------------------
 * Thin adapter projection for paseo-island-reporter.
 * ------------------------------------------------------------------------------------------- */

/** The four existing island states — identical to paseo-island-reporter `shared/types.ts`. */
export type UnifiedIslandState = "waiting" | "error" | "completed" | "running";

export interface IslandProjectionOptions {
  /** True while the session has a live, unstalled workbench goal (`readActiveUnstalledGoal`). */
  readonly goalActive?: boolean;
}

/**
 * Thin, pure projection of a unified state onto the island's existing four-state grammar. No new
 * island state, no extra payload field, no second label source:
 *   needs_confirm -> "waiting"   (orange alert, highest priority)
 *   error         -> "error"
 *   running       -> "running"
 *   waiting       -> "running"   (island has no separate waiting category: placeholder running)
 *   needs_review  -> "completed" (green)
 *   done          -> goalActive ? "completed" : null (off the island unless a goal keeps a green placeholder)
 * `goalActive` never changes any other state. `goalActive` only counts when literally `true`.
 */
export function projectUnifiedStateForIsland(
  state: UnifiedSessionState,
  options: IslandProjectionOptions = {},
): UnifiedIslandState | null {
  switch (state) {
    case "needs_confirm":
      return "waiting";
    case "error":
      return "error";
    case "running":
      return "running";
    case "waiting":
      return "running";
    case "needs_review":
      return "completed";
    case "done":
      return options?.goalActive === true ? "completed" : null;
    default:
      return unreachable(state);
  }
}
