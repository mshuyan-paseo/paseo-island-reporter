import { readFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createLeanHostClient } from "@getpaseo/client/node/lean";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { DaemonTransportFactory, WebSocketLike } from "@getpaseo/client/internal/daemon-client-transport-types";

/** PASEO_HOME resolution identical to the host paseo-home.js / question-push mobile-push.ts. */
export function paseoHome(): string {
  const raw = process.env.PASEO_HOME?.trim();
  if (!raw) return join(homedir(), ".paseo");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

async function readJsonSafe(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeLoopback(raw: unknown): string {
  const value = typeof raw === "string" && raw.trim() ? raw.trim() : "127.0.0.1:6767";
  const mapped = value.replace(/^0\.0\.0\.0:(\d{1,5})$/, "127.0.0.1:$1").replace(/^\[::\]:(\d{1,5})$/, "[::1]:$1");
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(mapped);
  if (!match) throw new Error("Only loopback daemon connections are allowed.");
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Only loopback daemon connections are allowed.");
  return mapped;
}

function normalizeIpc(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let raw = value.trim();
  if (!raw) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (raw.startsWith("pipe://")) raw = raw.slice("pipe://".length);
  else if (raw.startsWith("unix://")) raw = raw.slice("unix://".length);
  const bs = String.fromCharCode(92);
  const pipePrefix = bs + bs + "." + bs + "pipe" + bs;
  if (raw.toLowerCase().startsWith(pipePrefix)) {
    const name = raw.slice(pipePrefix.length);
    if (!name || name === "." || name === ".." || name.includes(bs) || name.includes("/")) return null;
    return pipePrefix + name;
  }
  if (raw.startsWith("/")) {
    if (raw === "/" || raw.split("/").some((segment) => segment === "..")) return null;
    return raw;
  }
  return null;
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
 * Owner-IPC-first local daemon connection (the fleet-verified pattern from dsh-orchestrator
 * server/local-daemon.ts and antigravity-accounts), simplified to one persistent connection with
 * SDK reconnect enabled. Loopback fallback reads local-credential only on the non-owner track.
 */
export async function connectLocalDaemon(signal: AbortSignal): Promise<LocalDaemon> {
  const home = paseoHome();
  const pid = await readJsonSafe(join(home, "paseo.pid"));
  const cfg = await readJsonSafe(join(home, "config.json"));
  const owner = normalizeIpc(pid?.ownerEndpoint);
  const cfgListen = (cfg?.daemon as { listen?: unknown } | undefined)?.listen;
  const candidate = typeof pid?.listen === "string" && pid.listen.trim() ? pid.listen : cfgListen;
  let fallback: string | undefined;
  try {
    fallback = normalizeLoopback(candidate);
  } catch {
    fallback = undefined;
  }

  const open = async (endpoint: string, isOwner: boolean): Promise<LocalDaemon> => {
    const localCredential = isOwner
      ? undefined
      : async () => {
          try {
            const token = (await readFile(join(home, "local-credential"), "utf8")).trim();
            return token || undefined;
          } catch {
            return undefined;
          }
        };
    const client = createLeanHostClient(endpoint, {
      clientId: `paseo-island-reporter-${process.pid}`,
      clientType: "cli",
      connectTimeoutMs: 8000,
      reconnect: { enabled: true },
      ...(localCredential ? { localCredential } : {}),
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
