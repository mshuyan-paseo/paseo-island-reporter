import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { connectLocalDaemon } from '../server/daemon.ts';

const isWindows = process.platform === 'win32';
const hex = () => randomBytes(8).toString('hex');

async function startIpcDaemon() {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: '/ws' });
  const hellos = [];
  const sockets = [];
  wss.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg?.type === 'hello') {
          hellos.push(msg);
          socket.send(JSON.stringify({
            type: 'session',
            message: {
              type: 'status',
              payload: { status: 'server_info', serverId: 'srv_RPT04', protocolVersion: 1, features: {} },
            },
          }));
        }
      } catch {
        // ignore non-JSON frames
      }
    });
  });
  const address = isWindows
    ? `\\\\.\\pipe\\paseo-rpt-test-${hex()}`
    : join(tmpdir(), `paseo-rpt-test-${hex()}.sock`);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  const close = async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    if (!isWindows) rmSync(address, { force: true });
  };
  return { address, hellos, sockets, close };
}

const poll = async (predicate, timeoutMs = 6000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`poll timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test('G1-RPT-04: auto-reconnect re-reads paseo.pid and connects to the NEW rotated owner pipe', async () => {
  const home = mkdtempSync(join(tmpdir(), 'reporter-rpt04-'));
  const prevHome = process.env.PASEO_HOME;
  const first = await startIpcDaemon();
  const second = await startIpcDaemon();
  writeFileSync(join(home, 'paseo.pid'), JSON.stringify({ ownerEndpoint: first.address }), 'utf8');
  process.env.PASEO_HOME = home;
  const controller = new AbortController();
  let daemon = null;
  try {
    daemon = await connectLocalDaemon(controller.signal);
    assert.equal(first.hellos.length, 1, 'initial connect hits pipe #1');
    // Daemon restart: rotate ownerEndpoint in paseo.pid and drop pipe #1.
    writeFileSync(join(home, 'paseo.pid'), JSON.stringify({ ownerEndpoint: second.address }), 'utf8');
    for (const socket of first.sockets) socket.terminate();
    await poll(() => second.hellos.length >= 1, 6000);
    assert.equal(second.hellos[0].auth, undefined, 'reconnected owner IPC stays auth-free');
    assert.equal(first.hellos.length, 1, 'stale pipe #1 is never dialed again');
  } finally {
    controller.abort();
    if (daemon) await daemon.close().catch(() => {});
    await first.close();
    await second.close();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('G1-RPT-04: IPC dial attaches close->terminate handler to release pipe handles', () => {
  const source = readFileSync(new URL('../server/daemon.ts', import.meta.url), 'utf8');
  assert.match(
    source,
    /socket\.once\(\s*["']close["']\s*,\s*\(\)\s*=>\s*socket\.terminate\(\)\s*\)/,
    'server/daemon.ts must terminate the underlying ws socket on close to release Windows named pipe handles',
  );
});
