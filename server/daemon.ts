import { connect as netConnect } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostTransportFactory, createLeanHostClient } from "@getpaseo/client/node/lean";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { DaemonTransportFactory, WebSocketLike } from "@getpaseo/client/internal/daemon-client-transport-types";
import { createSdkLogger } from "./log-hygiene.ts";
import {
  assertResolutionReady,
  resolveLocalDaemonCandidates,
  resolvePaseoHome,
  strictOwnerValidator,
} from "./local-daemon-connection.ts";

type DaemonTransport = ReturnType<DaemonTransportFactory>;
type TransportAttemptOptions = Parameters<DaemonTransportFactory>[0];

/** PASEO_HOME resolution (shared local-daemon-connection module; host paseo-home.js formula). */
export function paseoHome(): string {
  return resolvePaseoHome(process.env);
}

function createIpcTransportFactory(socketPath: string): DaemonTransportFactory {
  return (attemptOptions) => {
    const base = createWebSocketTransportFactory((_url, options) => {
      const socket = new NodeWebSocket("ws://localhost/ws", options?.protocols, {
        headers: options?.headers,
        createConnection: () => netConnect(socketPath),
        maxPayload: 100 * 1024 * 1024,
      });
      // Release the Windows named pipe / Unix socket handle even if the peer
      // never answers the close frame (parity with archived-session-cleanup).
      socket.once("close", () => socket.terminate());
      return socket as unknown as WebSocketLike;
    })(attemptOptions);
    return {
      ...base,
      onError: (handler) => base.onError((event) => handler((event as { error?: unknown } | null)?.error ?? event)),
    };
  };
}

function openTransport(address: string, isOwner: boolean, attemptOptions: TransportAttemptOptions): DaemonTransport {
  if (isOwner) return createIpcTransportFactory(address)(attemptOptions);
  return createHostTransportFactory(address)(attemptOptions);
}

/**
 * Wraps the owner IPC transport with a one-shot pre-open fallback to the
 * validated local loopback listen. Once the primary opens, Drops/errors pass
 * straight through to DaemonClientCore's reconnect loop (which calls
 * createLocalDaemonTransportFactory again and re-reads paseo.pid).
 */
function withOwnerFallback(
  primary: DaemonTransport,
  fallbackAddress: string,
  attemptOptions: TransportAttemptOptions,
): DaemonTransport {
  const opens = new Set<() => void>();
  const closes = new Set<(event?: unknown) => void>();
  const errors = new Set<(event?: unknown) => void>();
  const messages = new Set<(data: unknown, isBinary: boolean) => void>();
  let active: DaemonTransport | null = null;
  let closed = false;
  let opened = false;
  let fallbackStarted = false;

  const startFallback = (): void => {
    if (fallbackStarted || closed) return;
    fallbackStarted = true;
    try {
      primary.close();
    } catch {
      // The failed primary may already be gone.
    }
    let next: DaemonTransport;
    try {
      next = openTransport(fallbackAddress, false, attemptOptions);
    } catch (error) {
      for (const handler of errors) handler(error);
      for (const handler of closes) handler(undefined);
      return;
    }
    wire(next, false);
  };

  const wire = (transport: DaemonTransport, isPrimary: boolean): void => {
    active = transport;
    transport.onOpen(() => {
      opened = true;
      if (!closed) for (const handler of opens) handler();
    });
    transport.onClose((event) => {
      if (closed) return;
      if (!opened && isPrimary) {
        startFallback();
        return;
      }
      for (const handler of closes) handler(event);
    });
    transport.onError((error) => {
      if (closed) return;
      if (!opened && isPrimary) {
        startFallback();
        return;
      }
      for (const handler of errors) handler(error);
    });
    transport.onMessage((data, isBinary) => {
      if (!closed) for (const handler of messages) handler(data, isBinary);
    });
  };

  wire(primary, true);

  return {
    get supportsDrain() {
      return active?.supportsDrain;
    },
    get maxFrameBytes() {
      return active?.maxFrameBytes;
    },
    local: true,
    send(data) {
      if (closed || !active) throw new Error("Host transport is unavailable");
      return active.send(data);
    },
    close(code, reason) {
      if (closed) return;
      closed = true;
      try {
        active?.close(code, reason);
      } catch {
        // Ignore teardown errors.
      }
    },
    onOpen(handler) {
      opens.add(handler);
      return () => opens.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
      return () => closes.delete(handler);
    },
    onError(handler) {
      errors.add(handler);
      return () => errors.delete(handler);
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
  };
}

/**
 * Re-resolving local daemon transport factory (G1-RPT-04, parity with
 * archived-session-cleanup/server/paseo/local-transport.ts). Every initial
 * connect and every auto-reconnect attempt re-reads `<home>/paseo.pid` so a
 * Windows daemon restart's rotated random named pipe is picked up automatically.
 */
export function createLocalDaemonTransportFactory(home: string): DaemonTransportFactory {
  return (attemptOptions) => {
    const resolution = resolveLocalDaemonCandidates(home, strictOwnerValidator);
    if (resolution.owner) {
      const primary = openTransport(resolution.owner.address, true, attemptOptions);
      if (!resolution.fallbackListen) return primary;
      return withOwnerFallback(primary, resolution.fallbackListen, attemptOptions);
    }
    if (!resolution.fallbackListen) {
      assertResolutionReady(resolution);
    }
    return openTransport(resolution.fallbackListen as string, false, attemptOptions);
  };
}

export interface LocalDaemon {
  api: PaseoApi;
  close: () => Promise<void>;
}

/**
 * Owner-IPC-first local daemon connection. Address resolution, multi-listen
 * comma-split, wildcard mapping and local-only filtering all live in the
 * shared local-daemon-connection module (sync-gates template); this file keeps
 * only the reporter-specific dialer. Paseo 0.22.0+ daemons no longer write a
 * local credential file and owner IPC is pre-admitted, so the reporter connects
 * auth-free on both tracks and re-reads paseo.pid on every reconnect attempt.
 */
export async function connectLocalDaemon(signal: AbortSignal): Promise<LocalDaemon> {
  const home = paseoHome();
  const resolution = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  if (!resolution.owner && !resolution.fallbackListen) {
    assertResolutionReady(resolution);
  }
  const endpoint = resolution.owner?.address ?? (resolution.fallbackListen as string);
  const client = createLeanHostClient(endpoint, {
    clientId: `paseo-island-reporter-${process.pid}`,
    clientType: "cli",
    connectTimeoutMs: 8000,
    reconnect: { enabled: true },
    // RPT03（派单 144-A）：自有 lean client 注入统一脱敏/节流适配器，SDK 默认 console logger
    // 会绕过 cappedDetail/失败节流把带栈原始 Error 直写宿主 stderr 环；所有 SDK 级别都经此出口。
    logger: createSdkLogger(),
    // G1-09 (dispatch 100-B): opt into projectless workspaces on the reporter's OWN lean
    // connection so future projectless main sessions enter the snapshot/count/alert surface.
    // Public capability path: the lean hello merges {...DEFAULT_CLIENT_CAPABILITIES,
    // ...config.capabilities}; without the opt-in the host filters projectless entries and
    // downgrades their agent_update upserts to remove (COMPAT v0.22.0, verified on 0.22.2).
    // All reporter reads (fullList + directory subscription) go through this one connection,
    // so the opt-in has no observe/read asymmetry. Relay instances route via hosts.client
    // (remote connection capabilities are host-controlled) and remain an upstream boundary.
    capabilities: { projectless_workspaces: true },
    transportFactory: createLocalDaemonTransportFactory(home),
  });
  // 派单 143-A RPT01（audit-142-z1 必修）：真实 SDK 0.22.2 在 reconnect.enabled 下首次 connect()
  // 遇到传输错误/握手超时只会调度内建退避重连，永不 reject；stop 时 reporter 尚未持有 daemon
  // 句柄，无法关闭。创建 client 后、connect() 之前就把停止信号接到 client.close()：close() 会
  // 同步 rejectConnect、清除 reconnectTimeout 与连接尝试定时器；监听保留到连接 close 时移除。
  const abortError = () => Object.assign(new Error("Daemon connect aborted"), { name: "AbortError", code: "ABORT_ERR" });
  const onAbort = () => { void client.close().catch(() => {}); };
  let abortListenerActive = false;
  const detachAbort = () => {
    if (abortListenerActive) {
      signal.removeEventListener("abort", onAbort);
      abortListenerActive = false;
    }
  };
  if (signal.aborted) {
    await client.close().catch(() => {});
    throw abortError();
  }
  signal.addEventListener("abort", onAbort, { once: true });
  abortListenerActive = true;
  try {
    await client.connect();
  } catch (err) {
    detachAbort();
    await client.close().catch(() => {});
    if (signal.aborted) throw abortError();
    throw err;
  }
  if (signal.aborted) {
    detachAbort();
    await client.close().catch(() => {});
    throw abortError();
  }
  const api = createPaseoApi(client, { signal });
  return {
    api,
    close: async () => {
      detachAbort();
      await api.dispose().catch(() => {});
      await client.close().catch(() => {});
    },
  };
}
