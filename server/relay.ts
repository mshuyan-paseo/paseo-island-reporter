import type { PaseoApi } from "@getpaseo/client";
import { connectLocalDaemon, type LocalDaemon } from "./daemon.ts";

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
 * The local api owns the routed scope: local.close() cascades release, and the
 * explicit routed.dispose() first keeps the order deterministic. Both are
 * idempotent.
 *
 * R13 (0.22.0, dispatch 34-S5): the former MIGRATION(0.21.7 / R12) note is
 * resolved — hosts.client() keeps its signature and semantics in 0.22.0
 * (hosts/index.d.ts unchanged; the routed client only adds the
 * workspace_archive_warnings opt-in, irrelevant to this read-only reporter).
 * No routing-internal swap is needed; this function stays the single routing
 * entry point for relay instances.
 */
export async function connectRoutedDaemon(serverId: string, signal: AbortSignal): Promise<LocalDaemon> {
  const local = await connectLocalDaemon(signal);
  // 派单 143-A RPT01：relay 代报路径同样在获得 routed 句柄前就接入停止信号。hosts.client()
  // 等待 origin 打开远端路由期间若 stop 先到，必须立即拒绝并在路由迟到 resolved 时 dispose，
  // 不能留下 pending RPC/路由 scope；成功后信号仍接到 routed.dispose()+local.close()，close 移除监听。
  const abortError = () => Object.assign(new Error("Relay daemon connect aborted"), { name: "AbortError", code: "ABORT_ERR" });
  let routed: PaseoApi | null = null;
  let rejectPending: ((error: unknown) => void) | null = null;
  let listening = false;
  const detachAbort = () => {
    if (listening) {
      signal.removeEventListener("abort", onAbort);
      listening = false;
    }
  };
  const onAbort = () => {
    const reject = rejectPending;
    rejectPending = null;
    if (reject) reject(abortError());
    const current = routed;
    if (current) void current.dispose().catch(() => {});
    void local.close().catch(() => {});
  };
  if (signal.aborted) {
    await local.close().catch(() => {});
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
          void value.dispose().catch(() => {});
          return;
        }
        rejectPending = null;
        routed = value;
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
    await local.close().catch(() => {});
    if (signal.aborted) throw abortError();
    throw err;
  }
  if (signal.aborted) {
    detachAbort();
    await api.dispose().catch(() => {});
    await local.close().catch(() => {});
    throw abortError();
  }
  return {
    api,
    close: async () => {
      detachAbort();
      rejectPending = null;
      await api.dispose().catch(() => {});
      await local.close().catch(() => {});
    },
  };
}
