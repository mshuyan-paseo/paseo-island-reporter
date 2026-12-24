import { connect as netConnect } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostTransportFactory, createLeanHostClient } from "@getpaseo/client/node/lean";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { DaemonTransportFactory, WebSocketLike } from "@getpaseo/client/internal/daemon-client-transport-types";
import { redactResidualEmails } from "./log-hygiene.ts";
import {
  createSanitizedSdkLogger,
  assertResolutionReady,
  resolveLocalDaemonCandidates,
  resolvePaseoHome,
  strictOwnerValidator,
} from "./local-daemon-connection.ts";

type DaemonTransport = ReturnType<DaemonTransportFactory>;
type TransportAttemptOptions = Parameters<DaemonTransportFactory>[0];

/**
 * A-01 (dispatch 207-A / audit-205-a): explicit, bounded teardown budgets. SDK subscription
 * release may wait on a remote host route that never answers, so every await is capped. A timeout
 * never aborts the SDK scope (createPaseoApi gets no scope signal); the still-in-flight promise
 * stays handled by settleWithin and the transport is closed afterwards.
 */
export const STOP_RELEASE_TIMEOUT_MS = 1500;
export const STOP_CLIENT_CLOSE_TIMEOUT_MS = 1000;
/** Outer bound for reporter.stop() waiting on an in-flight start/connect cleanup. */
export const STOP_TEARDOWN_BUDGET_MS = STOP_RELEASE_TIMEOUT_MS * 2 + STOP_CLIENT_CLOSE_TIMEOUT_MS + 500;

/**
 * Awaits `promise` for at most `timeoutMs`. Never rejects: a rejection is consumed (so a late
 * SDK dispose rejection past the deadline can never become an unhandledRejection). Returns true
 * when the work settled before the deadline, false when the deadline won.
 */
export async function settleWithin(promise: PromiseLike<unknown> | null | undefined, timeoutMs: number): Promise<boolean> {
  if (promise === null || promise === undefined) return true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race<boolean>([
      Promise.resolve(promise).then(() => true, () => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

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
  /**
   * Whether the origin lean transport currently reports "connected". Used by relay teardown to
   * skip meaningless remote unsubscribes after the transport has already dropped; optional only
   * for legacy test doubles that implement neither real connection.
   */
  isConnected?: () => boolean;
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
    // RPT03（派单 144-A）/ A-01（派单 207-A）：自有 lean client 统一使用共享模板
    // createSanitizedSdkLogger（脱敏限流漏斗）——每条 SDK 诊断只输出一行脱敏、限长、节流文本，
    // 绝不裸打 Error/stack/邮箱；sink 统一走 console.warn，并在出口再套本地幂等
    // redactResidualEmails，兜住共享线性遮罩对句末标点邮箱（如 alice@example.com.）的漏网。
    logger: createSanitizedSdkLogger({
      maxLength: 200,
      minLevel: "info",
      sink: (line) => { console.warn(redactResidualEmails(line)); },
    }),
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
  // A-01：connect 已交付。停止信号只用于「连接尚未完成」阶段的取消保护（RPT01）；交付后必须
  // 立即解绑，绝不能让同一个 signal 在 reporter.stop() 里抢跑关闭 origin。随后 createPaseoApi
  // 不接收任何 scope signal：SDK 的 abort 回调会用裸 console.error 打印两份 AggregateError 整栈，
  // API 生命周期改由下方 close() 显式按序 dispose 并吞掉断连清理异常。
  detachAbort();
  const api = createPaseoApi(client);
  const isConnected = (): boolean => {
    try {
      return client.getConnectionState().status === "connected";
    } catch {
      return false;
    }
  };
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      detachAbort();
      // Ordered teardown: bounded release of the origin API handles first (while the lean client
      // is still open; if the transport already dropped, SDK OwnedSubscriptions.release returns
      // locally without any network frame), then close the lean client. Errors are swallowed and
      // the dispose promise stays handled even when it settles after the deadline.
      let disposal: PromiseLike<unknown> | null = null;
      try {
        disposal = api.dispose();
      } catch {
        disposal = null;
      }
      await settleWithin(disposal, STOP_RELEASE_TIMEOUT_MS);
      let closingClient: PromiseLike<unknown> | null = null;
      try {
        closingClient = client.close();
      } catch {
        closingClient = null;
      }
      await settleWithin(closingClient, STOP_CLIENT_CLOSE_TIMEOUT_MS);
    })().catch(() => {});
    return closing;
  };
  return {
    api,
    isConnected,
    close,
  };
}
