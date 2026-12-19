import { connect as netConnect } from "node:net";
import { WebSocket as NodeWebSocket } from "ws";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createLeanHostClient } from "@getpaseo/client/node/lean";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { DaemonTransportFactory, WebSocketLike } from "@getpaseo/client/internal/daemon-client-transport-types";
import {
  readLocalCredentialText,
  resolveLocalDaemonCandidates,
  resolvePaseoHome,
  strictOwnerValidator,
} from "./local-daemon-connection.ts";

/** PASEO_HOME resolution (shared local-daemon-connection module; host paseo-home.js formula). */
export function paseoHome(): string {
  return resolvePaseoHome(process.env);
}

function ipcTransport(socketPath: string): DaemonTransportFactory {
  return (attemptOptions) => {
    const base = createWebSocketTransportFactory((_url, options) =>
      new NodeWebSocket("ws://localhost/ws", options?.protocols, {
        headers: options?.headers,
        createConnection: () => netConnect(socketPath),
        maxPayload: 100 * 1024 * 1024,
      }) as unknown as WebSocketLike)(attemptOptions);
    return {
      ...base,
      onError: (handler) => base.onError((event) => handler((event as { error?: unknown } | null)?.error ?? event)),
    };
  };
}

export interface LocalDaemon {
  api: PaseoApi;
  close: () => Promise<void>;
}

/**
 * Owner-IPC-first local daemon connection. Address resolution, multi-listen
 * comma-split, wildcard mapping, local-only filtering and the credential read
 * all live in the shared local-daemon-connection module (sync-gates template);
 * this file keeps only the reporter-specific dialer. Loopback fallback reads
 * local-credential ONCE at client creation (static `legacyLocalCredential`,
 * 0.22.0 contract) and only on the non-owner track.
 */
export async function connectLocalDaemon(signal: AbortSignal): Promise<LocalDaemon> {
  const home = paseoHome();
  const resolution = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  const owner = resolution.owner?.address ?? null;
  const fallback = resolution.fallbackListen ?? undefined;

  const open = async (endpoint: string, isOwner: boolean): Promise<LocalDaemon> => {
    // 0.22.0 SDK contract: STATIC legacyLocalCredential read once per client
    // creation; owner IPC is pre-admitted and never reads/attaches a credential.
    // 0.22.0 daemons no longer write local-credential, so the passwordless TCP
    // hello omits auth (`unprotected` admission on 0.21.6 and 0.22.0 alike).
    const legacyLocalCredential = isOwner
      ? undefined
      : readLocalCredentialText(home, "local-credential") ?? undefined;
    const client = createLeanHostClient(endpoint, {
      clientId: `paseo-island-reporter-${process.pid}`,
      clientType: "cli",
      connectTimeoutMs: 8000,
      reconnect: { enabled: true },
      ...(legacyLocalCredential ? { legacyLocalCredential } : {}),
      ...(isOwner ? { transportFactory: ipcTransport(endpoint) } : {}),
    });
    try {
      await client.connect();
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    const api = createPaseoApi(client, { signal });
    return {
      api,
      close: async () => {
        await api.dispose().catch(() => {});
        await client.close().catch(() => {});
      },
    };
  };

  if (owner) {
    try {
      return await open(owner, true);
    } catch (err) {
      const raw = ((err as { error?: unknown } | null)?.error ?? err) as NodeJS.ErrnoException | null;
      if (fallback && (raw?.code === "ENOENT" || raw?.code === "ECONNREFUSED")) return await open(fallback, false);
      throw err;
    }
  }
  if (!fallback) throw new Error("No loopback daemon endpoint available.");
  return await open(fallback, false);
}
