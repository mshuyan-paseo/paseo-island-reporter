/**
 * log-hygiene.ts — the reporter repo's single authoritative error-log sanitizer (dispatch 65-B, C2).
 *
 * Every error-log exit in this repo (reporter.ts, relay-manager.ts, index.server.ts) must route
 * through `cappedDetail` (redact BEFORE cap) and `shouldLogFailure` (first + every 10th, reset on
 * success), never dumping a raw error object or unlimited `err.message`. Extracted from reporter.ts
 * so the relay manager and the plugin entry share the exact same redaction contract.
 *
 * Dispatch 144-A (RPT03/RPT04, audit-142-z1 §3.4): the single redaction authority is the shared
 * private-text-redaction module. Local path/credential/email regexes were removed; structural
 * Error/cause extraction still happens on raw values BEFORE redaction, then all paths, credentials
 * and emails are hidden, and only then is the strict cap applied.
 */
import { redactPrivateText, type RedactPrivateTextOptions } from "../shared/private-text-redaction.ts";

const TRUNCATION_MARKER = "…";
const LOG_REDACTION: RedactPrivateTextOptions = {
  mode: "all",
  // Logs are visible to the host daemon ring and support bundles: emails are private text too.
  redactEmails: true,
};

/**
 * Redacts private text (absolute paths, credential material and emails) from any log/diagnostic
 * value via the shared module. Accepts strings and Error objects so every caller/test shape is safe.
 */
export function redactSensitive(text: unknown): string {
  const input = text instanceof Error ? text.message : typeof text === "string" ? text : String(text ?? "");
  return redactPrivateText(input, LOG_REDACTION);
}

/** Raw structural error detail (name + message + undici cause code/message) before redaction. */
function rawErrorDetail(err: unknown): string {
  if (typeof err === "string") return err;
  if (err === null || err === undefined) return "error";
  const e = err as (Error & { cause?: unknown; code?: string }) | null;
  const name = typeof e?.name === "string" && e.name ? e.name : "error";
  const message = typeof e?.message === "string" ? e.message : typeof err === "string" ? err : "";
  const cause = e?.cause as (Error & { code?: string }) | undefined;
  const causeCode = typeof cause?.code === "string" ? cause.code : typeof e?.code === "string" ? e.code : "";
  const causeMessage = typeof cause?.message === "string" ? cause.message : "";
  const parts = [name];
  if (message) parts.push(message);
  if (causeCode) parts.push(`code=${causeCode}`);
  if (causeMessage) parts.push(`cause=${causeMessage}`);
  return parts.join(": ");
}

/**
 * Structural error detail for logs: name + message + the undici `cause` code and message (the real
 * network reason behind a bare `TypeError: fetch failed`), with path/credential/email redaction.
 * Never logs the request body or headers.
 */
export function errorDetail(err: unknown): string {
  return redactSensitive(rawErrorDetail(err));
}

/**
 * Redact first, then cap to STRICTLY <= `cap` chars (default 200) so no partial secret survives the
 * boundary. O2 (dispatch 137-D) / G1-14 parity: the truncation marker is counted within the cap.
 */
export function cappedDetail(err: unknown, cap = 200): string {
  if (cap <= 0) return "";
  return redactPrivateText(rawErrorDetail(err), {
    ...LOG_REDACTION,
    maxLength: cap,
    truncationMarker: TRUNCATION_MARKER,
  });
}

/** Consecutive-failure log throttle: first + every 10th; a success resets the streak. */
export function shouldLogFailure(streak: number): boolean {
  return streak === 1 || streak % 10 === 0;
}

/** SDK logger shape (structural copy of @getpaseo/client Logger; no runtime dependency). */
export interface SdkLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

function sdkValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return rawErrorDetail(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value === null || value === undefined) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "[unserializable]";
  }
}

/**
 * Formats one SDK logger call into a single sanitized <= cap line. Raw object/Error text is only
 * read in memory; paths/credentials/emails are redacted via cappedDetail before return.
 */
export function formatSdkLog(obj: unknown, msg?: string, cap = 200): string {
  let raw = typeof msg === "string" && msg ? msg : "SDK";
  if (obj instanceof Error) {
    raw += ` ${rawErrorDetail(obj)}`;
  } else if (obj && typeof obj === "object") {
    const parts = Object.entries(obj as Record<string, unknown>).map(([key, value]) => `${key}=${sdkValue(value)}`);
    if (parts.length > 0) raw += ` ${parts.join(" ")}`;
  } else if (typeof obj === "string" || typeof obj === "number" || typeof obj === "boolean") {
    raw += ` ${String(obj)}`;
  }
  return cappedDetail(raw, cap);
}

export interface SdkLoggerOptions {
  /** Output sink; production defaults to console.warn. Tests inject a recorder. */
  emit?: (line: string) => void;
  /** Optional throttle predicate; defaults to shouldLogFailure (first + every 10th per level). */
  shouldLog?: (streak: number) => boolean;
}

/**
 * RPT03: adapts the real @getpaseo/client Logger to the reporter's single hygiene funnel. Every
 * accepted call becomes one cappedDetail line (paths/credentials/emails hidden, <=200 chars);
 * debug stays a no-op like the SDK default; info/warn/error are throttled first + every 10th per
 * level so high-frequency subscription/reconnect failures cannot flood the host's 500-line ring.
 */
export function createSdkLogger(options: SdkLoggerOptions = {}): SdkLogger {
  const emit = options.emit ?? ((line: string) => { console.warn(line); });
  const shouldLog = options.shouldLog ?? shouldLogFailure;
  const streaks = { info: 0, warn: 0, error: 0 };
  const record = (level: "info" | "warn" | "error") => (obj: object, msg?: string): void => {
    streaks[level] += 1;
    if (!shouldLog(streaks[level])) return;
    emit(formatSdkLog(obj, msg));
  };
  return {
    debug: () => {},
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
}