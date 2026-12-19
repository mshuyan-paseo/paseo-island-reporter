/**
 * log-hygiene.ts — the reporter repo's single authoritative error-log sanitizer (dispatch 65-B, C2).
 *
 * Every error-log exit in this repo (reporter.ts, relay-manager.ts, index.server.ts) must route
 * through `cappedDetail` (redact BEFORE cap) and `shouldLogFailure` (first + every 10th, reset on
 * success), never dumping a raw error object or unlimited `err.message`. Extracted from reporter.ts
 * so the relay manager and the plugin entry share the exact same redaction contract.
 */

/**
 * Redacts credential material from any error text: Bearer tokens, `token=`/`password=` style pairs,
 * URL userinfo and query strings. The HA token lives in the Authorization header and never appears
 * in fetch errors, but this keeps the guarantee explicit so a future cause message can never leak it.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(token|password|secret|authorization|api[_-]?key)\s*[=:]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, "$1?[REDACTED]");
}

/**
 * Structural error detail for logs: name + message + the undici `cause` code and message (the real
 * network reason behind a bare `TypeError: fetch failed`), with credential material redacted. Never
 * logs the request body or headers.
 */
export function errorDetail(err: unknown): string {
  const e = err as (Error & { cause?: unknown; code?: string }) | null;
  const name = e?.name ?? "error";
  const message = typeof e?.message === "string" ? e.message : "";
  const cause = e?.cause as (Error & { code?: string }) | undefined;
  const causeCode = cause?.code ?? e?.code;
  const causeMessage = typeof cause?.message === "string" ? cause.message : "";
  const parts = [name];
  if (message) parts.push(message);
  if (causeCode) parts.push(`code=${causeCode}`);
  if (causeMessage) parts.push(`cause=${causeMessage}`);
  return redactSensitive(parts.join(": "));
}

/** Redact first, then cap to `cap` chars (default 200) so no partial secret survives the boundary. */
export function cappedDetail(err: unknown, cap = 200): string {
  const d = errorDetail(err);
  return d.length > cap ? `${d.slice(0, cap)}…` : d;
}

/** Consecutive-failure log throttle: first + every 10th; a success resets the streak. */
export function shouldLogFailure(streak: number): boolean {
  return streak === 1 || streak % 10 === 0;
}