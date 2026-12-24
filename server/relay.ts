import type { PaseoApi } from "@getpaseo/client";
import {
  connectLocalDaemon,
  settleWithin,
  STOP_RELEASE_TIMEOUT_MS,
  type LocalDaemon,
} from "./daemon.ts";

export interface RelayHost {
  serverId: string;
  label: string;
}

const SERVER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Parses the `relayHosts` setting: comma-separated `serverId=displayName` entries.
 * Deterministic rules:
 * - entries are trimmed; empty entries are skipped;
 * - a missing `=` or an empty display name falls back to the serverId as label;
 * - serverIds must match [A-Za-z0-9_-]+ (slug safety); other entries are skipped;
 * - duplicate serverIds: the first entry wins.
 */
export function parseRelayHosts(raw: unknown): RelayHost[] {
  if (typeof raw !== "string") return [];
  const out: RelayHost[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    const serverId = (eq === -1 ? entry : entry.slice(0, eq)).trim();
    const label = (eq === -1 ? "" : entry.slice(eq + 1)).trim();
    if (!serverId || !SERVER_ID_PATTERN.test(serverId) || seen.has(serverId)) continue;
    seen.add(serverId);
    out.push({ serverId, label: label || serverId });
  }
  return out;
}

/**
 * Connects to a remote host's daemon THROUGH the local daemon's host route,
 * returning the same { api, close } shape as connectLocalDaemon so a relay
 * instance reuses createReporter unchanged.
 *
 * Reuses the SDK's public PaseoHostActions.client() (the createPaseoApi system
 * the reporter already uses): the origin stays the lean local client; the SDK
 * opens the host route (openHostRoute), builds the routed client with the
 * origin's frame codecs and createHostChannelTransport, acquires with reconnect
 * DISABLED (so an offline target / refused route surfaces as a connect failure
 * to the reporter's bounded attemptConnect backoff — no HA writes meanwhile),
 * then enables reconnect once established. The routed transport re-opens the
 * route on every reconnect attempt and closes when the origin connection drops,
 * giving the same loss/recovery semantics as the local instance (subscription
 * error → fallback tick → resubscribe; last known sessions retained, never 0).
 *
 * R13 (0.22.0, dispatch 34-S5): the former MIGRATION(0.21.7 / R12) note is
 * resolved — hosts.client() keeps its signature and semantics in 0.22.0
 * (hosts/index.d.ts unchanged; the routed client only adds the
 * workspace_archive_warnings opt-in, irrelevant to this read-only reporter).
 * No routing-internal swap is needed; this function stays the single routing
 * entry point for relay instances.
 *
 * A-01 (dispatch 207-A / audit-205-a) ordered teardown: the stop signal is only
 * wired while the route is still being acquired (RPT01 cancellation guard). As
 * soon as the routed API is delivered the signal is detached, so stop() can
 * never race-close the origin while the SDK is still releasing its routed
 * subscriptions. close() sequentially awaits routed API disposal (whose
 * directory subscription release is sent while the origin route is still open
 * and connected), then releases the origin API, then closes the origin lean
 * client. Every stage is bounded by STOP_RELEASE_TIMEOUT_MS /
 * STOP_CLIENT_CLOSE_TIMEOUT_MS and consumes rejections, including ones that
 * settle after a deadline. The SDK's internal owner.signal only fires when the
 * origin API is explicitly disposed after routed disposal already removed its
 * abort listener, so its naked console.error path is never triggered.
 */
export async function connectRoutedDaemon(serverId: string, signal: AbortSignal): Promise<LocalDaemon> {
  const local = await connectLocalDaemon(signal);
  const abortError = () => Object.assign(new Error("Relay daemon connect aborted"), { name: "AbortError", code: "ABORT_ERR" });
  let rejectPending: ((error: unknown) => void) | null = null;
  let listening = false;
  const detachAbort = () => {
    if (listening) {
      signal.removeEventListener("abort", onAbort);
      listening = false;
    }
  };
  const closeLocalQuietly = (): Promise<void> => {
    try {
      return Promise.resolve(local.close()).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  };
  const disposeLateRouted = (value: PaseoApi): void => {
    try {
      void Promise.resolve(value.dispose()).catch(() => {});
    } catch {
      // Disposing a late routed handle must never reject into the caller.
    }
  };
  // RPT01 cancellation guard, connect-phase only: while hosts.client() is still waiting for
  // hosts.route.open.response, abort rejects the pending acquisition and closes origin in order
  // (origin API dispose cancels the pending route via the SDK's owner.signal listener, then the
  // lean client closes). Once the routed API is delivered the listener is detached below.
  const onAbort = () => {
    const reject = rejectPending;
    rejectPending = null;
    if (reject) reject(abortError());
    void closeLocalQuietly();
  };
  if (signal.aborted) {
    await closeLocalQuietly();
    throw abortError();
  }
  signal.addEventListener("abort", onAbort, { once: true });
  listening = true;
  let api: PaseoApi;
  try {
    const connecting = local.api.hosts.client(serverId);
    api = await new Promise<PaseoApi>((resolve, reject) => {
      rejectPending = reject;
      void connecting.then((value) => {
        if (signal.aborted || rejectPending === null) {
          disposeLateRouted(value);
          return;
        }
        // Hand-off boundary: detach while still synchronous inside the fulfilled continuation so
        // no abort can ever observe a delivered routed handle and start an unordered close.
        rejectPending = null;
        detachAbort();
        resolve(value);
      }, (error) => {
        if (rejectPending === null) return;
        rejectPending = null;
        reject(error);
      });
    });
  } catch (err) {
    detachAbort();
    rejectPending = null;
    await closeLocalQuietly();
    if (signal.aborted) throw abortError();
    throw err;
  }
  if (signal.aborted) {
    // The signal fired after hosts.client() resolved but before this continuation resumed: the
    // ordered close below is still valid because origin has not been torn down by a racing abort.
    detachAbort();
    await disposeRoutedWithinBudget(api);
    await closeLocalQuietly();
    throw abortError();
  }
  detachAbort();
  const isConnected = (): boolean => {
    try {
      return local.isConnected ? local.isConnected() : true;
    } catch {
      return false;
    }
  };
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      detachAbort();
      rejectPending = null;
      // Transport already dropped: let the routed transport observe the origin loss (its
      // connection-status listener closes on a microtask) before disposal, so the routed SDK
      // releases its owned subscriptions locally instead of sending frames into a dead origin.
      if (local.isConnected && !local.isConnected()) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      // 1) Release the routed API while the origin is still open and connected. Its dispose()
      //    removes the SDK's owner.signal abort listener synchronously, so a later origin API
      //    dispose cannot trigger the SDK abort handler. A hung remote release is bounded; the
      //    still-pending disposal stays handled and the origin is closed afterwards regardless.
      await disposeRoutedWithinBudget(api);
      // 2) Bounded origin API release, then 3) origin lean client close (local.close() itself is
      //    idempotent and enforces STOP_RELEASE_TIMEOUT_MS + STOP_CLIENT_CLOSE_TIMEOUT_MS).
      await closeLocalQuietly();
    })().catch(() => {});
    return closing;
  };
  return {
    api,
    isConnected,
    close,
  };
}

async function disposeRoutedWithinBudget(api: PaseoApi): Promise<void> {
  let disposal: PromiseLike<unknown> | null = null;
  try {
    disposal = api.dispose();
  } catch {
    disposal = null;
  }
  await settleWithin(disposal, STOP_RELEASE_TIMEOUT_MS);
}
