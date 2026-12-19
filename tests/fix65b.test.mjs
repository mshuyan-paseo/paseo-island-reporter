// Dispatch 65-B (C4) red baseline: R2-G2-03. settings.read() is an RPC (SDK settings.js defineRpc);
// a transport failure rejects. readConfig must degrade safely (keep last config, throttled redacted
// log) so start() and the settings-change callback never produce an unhandledRejection. Mirrors the
// dsh SettingsGate read_error semantics (settings-gate.ts refresh try/catch). The fake settings.read
// rejection restores the real RPC failure shape (rejects with an Error), unlike the always-resolving
// harness in reporter.test.mjs which never exercises this path.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createReporter, FALLBACK_TICK_MS } from '../server/reporter.ts';
import { createRelayManager } from '../server/relay-manager.ts';

const tick = () => new Promise((r) => setImmediate(r));
const baseValues = { enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'x', relayHosts: '' };

function fakeTimers() {
  const timeouts = new Map(); const intervals = new Map(); let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    flushTimeouts() { const fns = [...timeouts.values()].map((t) => t.fn); timeouts.clear(); fns.forEach((fn) => fn()); },
  };
}

const daemon = { api: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } }, close: async () => {} };

test('R2-G2-03 readConfig failure degrades safely: start resolves, throttled log, no unhandledRejection', async () => {
  const timers = fakeTimers(); let nowMs = 1_000_000;
  const logs = []; const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  let readCalls = 0; let listener = null;
  const settings = {
    read: async () => {
      readCalls += 1;
      if (readCalls === 1) throw new Error('settings RPC transport failed: Bearer supersecrettoken123456789012345678901234567890');
      return { status: 'ready', revision: 'r1', values: { ...baseValues } };
    },
    subscribe(fn) { listener = fn; return () => {}; },
  };
  const reporter = createReporter({ settings, log: (m) => logs.push(m), connect: async () => daemon, fetchImpl: async () => ({ ok: true, status: 200 }), timers, now: () => nowMs, readServerId: async () => 'srv_X' });
  try {
    // Before the fix readConfig has no try/catch, so start() rejects here (red).
    await reporter.start();
    await tick();
    assert.equal(rejections.length, 0, 'start must not leave an unhandledRejection');
    assert.ok(logs.some((m) => /settings/i.test(m) && /fail/i.test(m)), 'read failure must leave a log');
    const secretLog = logs.find((m) => /supersecrettoken/.test(m));
    assert.equal(secretLog, undefined, 'read-failure log must redact credential material');

    // settings-change callback path: a rejecting read must not produce an unhandledRejection either.
    readCalls = 0; // next read (callback) rejects again
    listener({ status: 'ready', revision: 'r2', values: { ...baseValues } });
    await tick(); await tick();
    assert.equal(rejections.length, 0, 'settings callback must not leave an unhandledRejection');
  } finally {
    reporter.stop();
    process.off('unhandledRejection', onRejection);
  }
});

// R2-G2-04 (dispatch 65-B, C2): relay-manager failure logs must go through the repo sanitizer
// (redact + cap), never dump a raw err.message. settings.read rejection restores the real RPC
// failure shape; the injected start rejection exercises the defense-in-depth start catch.
test('R2-G2-04 relay reconcile/start failure logs are redacted and capped (C2)', async () => {
  const secret = 'supersecretrelaytoken123456789012345678901234567890';
  const longMsg = 'x'.repeat(300) + ' token=' + secret;

  // reconcile path: settings.read rejects -> enqueue catch logs.
  const logs1 = [];
  const settings1 = { read: async () => { throw new Error(longMsg); }, subscribe: () => () => {} };
  const manager1 = createRelayManager({ settings: settings1, log: (m) => logs1.push(m), readLocalServerIdImpl: async () => 'srv_LOCAL' });
  manager1.start();
  await tick(); await tick();
  const reconcileLog = logs1.find((m) => /reconcile failed/i.test(m));
  assert.ok(reconcileLog, 'reconcile failure must leave a log');
  assert.ok(!reconcileLog.includes(secret), 'reconcile log must redact credential material');
  assert.ok(reconcileLog.length <= 260, `reconcile log must be capped, got ${reconcileLog.length}`);
  manager1.stop();

  // start path: injected reporter.start rejects -> start catch logs.
  const logs2 = [];
  const settings2 = { read: async () => ({ status: 'ready', revision: 'r1', values: { ...baseValues, relayHosts: 'srv_TARGET=target' } }), subscribe: () => () => {} };
  const manager2 = createRelayManager({
    settings: settings2, log: (m) => logs2.push(m), readLocalServerIdImpl: async () => 'srv_LOCAL',
    connectRouted: async () => daemon,
    createReporterImpl: () => ({ start: async () => { throw new Error(longMsg); }, stop: () => {} }),
  });
  manager2.start();
  await tick(); await tick();
  const startLog = logs2.find((m) => /start failed/i.test(m));
  assert.ok(startLog, 'relay start failure must leave a log');
  assert.ok(!startLog.includes(secret), 'start log must redact credential material');
  assert.ok(startLog.length <= 260, `start log must be capped, got ${startLog.length}`);
  manager2.stop();
});
