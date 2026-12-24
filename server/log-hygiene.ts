/**
 * log-hygiene.ts — the reporter repo's single authoritative error-log sanitizer (dispatch 65-B, C2).
 *
 * Every error-log exit in this repo (reporter.ts, relay-manager.ts, index.server.ts) must route
 * through `cappedDetail` (redact BEFORE cap) and `shouldLogFailure` (first + every 10th, reset on
 * success), never dumping a raw error object or unlimited `err.message`. Extracted from reporter.ts
 * so the relay manager and the plugin entry share the exact same redaction contract.
 *
 * C-03 (dispatch 207-A / audit-205-a): production SDK diagnostics now use the shared synced
 * template `createSanitizedSdkLogger` from local-daemon-connection.ts (daemon.ts injects it with
 * maxLength=200, minLevel=info, single-line console.warn sink). Both that shared logger and the
 * reporter-local `createSdkLogger`/`formatSdkLog` below are one-line redaction funnels over the
 * same shared `redactPrivateText` authority with `redactEmails: true`, never raw Error/stack, and
 * bounded per-key LRU throttling. `createSdkLogger` is retained as the reporter's stricter
 * compatibility/test funnel (mode "all" hides every absolute path, cap 200); no production path
 * uses it for SDK logging anymore, so there is a single production SDK logger implementation.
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

const RESIDUAL_EMAIL_PLACEHOLDER = "[邮箱已隐藏]";

function isResidualEmailLocalChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 46 || code === 95 || code === 37 || code === 43 || code === 45;
}

function isResidualEmailDomainChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 46 || code === 45;
}

/**
 * C-03 follow-up (dispatch 207-A): local idempotent residual-email guard. The shared synced
 * `redactPrivateText` linear masker treats "." as a domain character, so a normal address directly
 * followed by sentence punctuation (for example "mail alice@example.com.") fails its trailing-TLD
 * test and would survive verbatim. This reporter-local boundary guard (synced shared modules are
 * intentionally left untouched) trims trailing dots/hyphens from the candidate domain, masks the
 * address as `[邮箱已隐藏]`, and leaves the punctuation in place. It is linear, requires an "@" and
 * a 2+ letter alphabetic TLD, and is idempotent because the placeholder contains no "@".
 */
export function redactResidualEmails(text: string): string {
  if (typeof text !== "string" || text.indexOf("@") < 0) return text;
  let out = "";
  let last = 0;
  let at = text.indexOf("@");
  while (at >= 0) {
    let start = at;
    while (start > last && isResidualEmailLocalChar(text.charCodeAt(start - 1))) start -= 1;
    let end = at + 1;
    while (end < text.length && isResidualEmailDomainChar(text.charCodeAt(end))) end += 1;
    let trimmedEnd = end;
    while (trimmedEnd > at + 1) {
      const code = text.charCodeAt(trimmedEnd - 1);
      if (code === 46 || code === 45) trimmedEnd -= 1;
      else break;
    }
    const domain = text.slice(at + 1, trimmedEnd);
    const lastDot = domain.lastIndexOf(".");
    let tldLength = 0;
    for (let index = lastDot + 1; index < domain.length; index += 1) {
      const code = domain.charCodeAt(index);
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) tldLength += 1;
      else { tldLength = -1; break; }
    }
    const valid = start < at && lastDot > 0 && tldLength >= 2;
    if (valid) {
      out += text.slice(last, start) + RESIDUAL_EMAIL_PLACEHOLDER;
      last = trimmedEnd;
      at = text.indexOf("@", trimmedEnd);
    } else {
      at = text.indexOf("@", at + 1);
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * Redacts private text (absolute paths, credential material and emails) from any log/diagnostic
 * value via the shared module. Accepts strings and Error objects so every caller/test shape is safe.
 */
export function redactSensitive(text: unknown): string {
  const input = text instanceof Error ? text.message : typeof text === "string" ? text : String(text ?? "");
  // Shared authority first (paths -> credentials -> emails), then catch only what its linear email
  // masker missed because of trailing sentence punctuation. Never pre-mask before shared URL/userinfo
  // redaction: "https://user:pw@host" must still become "https://[REDACTED]@host".
  return redactResidualEmails(redactPrivateText(input, LOG_REDACTION));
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
  // Redact fully (shared authority + residual sentence-final email guard) BEFORE capping so no
  // partial email can straddle the boundary, then apply the shared strict cap/marker contract to
  // the already-redacted text (redaction is idempotent).
  const redacted = redactResidualEmails(redactPrivateText(rawErrorDetail(err), LOG_REDACTION));
  return redactPrivateText(redacted, {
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
  /** Optional throttle predicate; defaults to shouldLogFailure (first + every 10th per level+stable message key). */
  shouldLog?: (streak: number) => boolean;
  /** Optional LRU bound for the per-(level+message key) counters; default 64, minimum 1. */
  maxKeys?: number;
}

/** Default upper bound of the per-key throttle table (bounded memory under adversarial unique messages). */
export const SDK_LOGGER_MAX_KEYS = 64;

/** SDK logger with a read-only diagnostic for its bounded key table (size only; never exposes messages). */
export interface ThrottledSdkLogger extends SdkLogger {
  trackedKeyCount(): number;
}

/**
 * 派单 146-A：把 SDK 的稳定日志消息归一为计数键。msg 是 SDK 源码里的固定消息标签（如
 * "Subscription failed"），绝不使用带 stack/error.message 的格式化输出。为防调用方在 msg
 * 内插入绝对路径/时间/UUID 造成易变键：路径/凭据/邮箱先经共享脱敏器，再折叠 ISO 时间、日期、
 * 时钟时间与 UUID；空白折叠。普通消息文字（含业务固定编号）保留原样。
 */
export function stableSdkMessageKey(msg: string): string {
  let key = redactResidualEmails(redactPrivateText(String(msg ?? ""), { ...LOG_REDACTION }));
  key = key
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<time>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\b/g, "<time>")
    .replace(/\s+/g, " ")
    .trim();
  return key;
}

interface SdkErrorIdentity {
  name?: string;
  code?: string;
}

/** Extract only stable error name/code (from Error or SDK `{err|error|cause}` wrapper), never message/path. */
function sdkErrorIdentity(obj: unknown, depth = 0): SdkErrorIdentity {
  if (depth > 3 || !obj || typeof obj !== "object") return {};
  const rec = obj as Record<string, unknown>;
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
  const rawCode = rec.code;
  const code = typeof rawCode === "string" && rawCode.trim()
    ? rawCode.trim()
    : typeof rawCode === "number" && Number.isFinite(rawCode) ? String(rawCode) : undefined;
  if (name || code) return { ...(name ? { name } : {}), ...(code ? { code } : {}) };
  for (const field of ["err", "error", "cause"] as const) {
    if (rec[field] && typeof rec[field] === "object") {
      const nested = sdkErrorIdentity(rec[field], depth + 1);
      if (nested.name || nested.code) return nested;
    }
  }
  return obj instanceof Error ? { name: "Error" } : {};
}

/** Stable throttle key: level + normalized SDK msg, or error name/code when msg is absent. */
function sdkThrottleKey(level: "info" | "warn" | "error", obj: unknown, msg?: string): string {
  const messageKey = typeof msg === "string" ? stableSdkMessageKey(msg) : "";
  let identity: string;
  if (messageKey) {
    identity = `msg:${messageKey}`;
  } else {
    const error = sdkErrorIdentity(obj);
    identity = `error:${error.name ?? "Error"}:${error.code ?? "no-code"}`;
  }
  return `${level}\u0000${identity}`;
}

/**
 * RPT03: reporter-local compatibility funnel for the @getpaseo/client Logger contract (production
 * daemon.ts injects the shared template createSanitizedSdkLogger instead; see module header). Every
 * accepted call becomes one cappedDetail line (paths/credentials/emails hidden, <=200 chars);
 * debug stays a no-op like the SDK default. 派单 146-A：info/warn/error 按“级别 + 稳定消息键”
 * 各自计数（首次 + 每第 10 次），不同错误互不吞首次线索；键表最多 maxKeys（默认 64）项，按
 * 最近最少使用（LRU）淘汰，任何消息洪水都不能让表无限增长。
 */
export function createSdkLogger(options: SdkLoggerOptions = {}): ThrottledSdkLogger {
  const emit = options.emit ?? ((line: string) => { console.warn(line); });
  const shouldLog = options.shouldLog ?? shouldLogFailure;
  const rawMaxKeys = options.maxKeys;
  const maxKeys = typeof rawMaxKeys === "number" && Number.isFinite(rawMaxKeys)
    ? Math.max(1, Math.floor(rawMaxKeys))
    : SDK_LOGGER_MAX_KEYS;
  // Map insertion order is the LRU order: touch = delete + set; eviction removes the first (oldest) key.
  const counters = new Map<string, number>();
  const record = (level: "info" | "warn" | "error") => (obj: object, msg?: string): void => {
    const key = sdkThrottleKey(level, obj, msg);
    const streak = (counters.get(key) ?? 0) + 1;
    counters.delete(key);
    counters.set(key, streak);
    while (counters.size > maxKeys) {
      const oldest = counters.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      counters.delete(oldest);
    }
    if (!shouldLog(streak)) return;
    emit(formatSdkLog(obj, msg));
  };
  return {
    debug: () => {},
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    trackedKeyCount: () => counters.size,
  };
}
