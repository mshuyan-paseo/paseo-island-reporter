import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { connectLocalDaemon } from '../server/daemon.ts';

// G1-09 (dispatch 100-B): the reporter's OWN lean connection must opt into projectless_workspaces
// so future projectless main sessions enter the snapshot/count/alert surface.
//
// Host contract (audit 98-G1 §1.1, verified against the pinned 0.22.1 SDK sources):
//  - DEFAULT_CLIENT_CAPABILITIES does NOT include projectless_workspaces (opt-in per consumer,
//    @getpaseo/client/dist/connection/index.js COMPAT comment);
//  - the lean client hello merges {...DEFAULT_CLIENT_CAPABILITIES, ...config.capabilities}
//    (daemon-client-core.js sendHelloMessage); before codec negotiation the hello is a plain
//    JSON text frame (FrameTransport.send only encodes once a codec is negotiated);
//  - a non-opted client never receives projectless entries in list/history responses and its
//    projectless agent_update upserts are downgraded to remove (workspace-projectless-compat).
//
// This test captures the REAL hello frame the REAL SDK sends over a real loopback WebSocket:
// a fixture PASEO_HOME whose config.json daemon.listen points at the test server, no owner file,
// so connectLocalDaemon dials the fallback TCP track exactly as in production. The server then
// completes the REAL handshake (session/status server_info, the frame deliverSessionMessage
// requires to resolve connect()), so the client is closed cleanly with no lingering handles.

test('G1-09: connectLocalDaemon hello advertises the projectless_workspaces opt-in', async () => {
  const home = mkdtempSync(join(tmpdir(), 'reporter-g1-09-'));
  const prevHome = process.env.PASEO_HOME;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ daemon: { listen: `127.0.0.1:${port}` } }));
  process.env.PASEO_HOME = home;

  let hello = null;
  const helloSeen = new Promise((resolve) => {
    wss.on('connection', (socket) => {
      socket.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg && msg.type === 'hello') {
            hello = msg;
            // Complete the real handshake so connect() resolves and the daemon can be closed.
            socket.send(JSON.stringify({
              type: 'session',
              message: {
                type: 'status',
                payload: { status: 'server_info', serverId: 'srv_G109TEST', protocolVersion: 1 },
              },
            }));
            resolve();
          }
        } catch {
          // Not the JSON hello frame; ignore.
        }
      });
    });
  });

  const controller = new AbortController();
  let daemon = null;
  const connectPromise = connectLocalDaemon(controller.signal).then(
    (d) => { daemon = d; return d; },
    () => null,
  );
  try {
    await Promise.race([
      helloSeen,
      new Promise((_, reject) => setTimeout(() => reject(new Error('hello not captured within 8s')), 8000)),
    ]);
    assert.ok(hello, 'real SDK hello captured over the loopback WebSocket');
    assert.equal(
      hello.capabilities?.projectless_workspaces,
      true,
      'the lean connection opts into projectless workspaces (public capability path)',
    );
    assert.ok(
      typeof hello.clientId === 'string' && hello.clientId.startsWith('paseo-island-reporter-'),
      'hello carries the reporter client identity',
    );
    const settled = await Promise.race([
      connectPromise,
      new Promise((resolve) => setTimeout(() => resolve('connect-timeout'), 5000)),
    ]);
    assert.notEqual(settled, 'connect-timeout', 'connect completes after the server_info handshake');
    assert.ok(daemon, 'LocalDaemon acquired through the real dial path');
  } finally {
    controller.abort();
    // Terminate every server-side socket FIRST: a live client connection would keep wss.close()
    // waiting (and the SDK's reconnect loop would keep the process alive). With the server gone,
    // a still-pending connect() rejects on the next refused dial (openConnectionAttempt catch ->
    // rejectConnect), and connectLocalDaemon's open() closes the client on its failure path.
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await Promise.race([connectPromise, new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (daemon) await daemon.close().catch(() => {});
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});
