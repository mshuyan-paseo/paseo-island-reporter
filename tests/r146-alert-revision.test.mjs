import assert from 'node:assert/strict';
import test from 'node:test';
import * as reporterMod from '../server/reporter.ts';
import * as relayManagerMod from '../server/relay-manager.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';
import {
  CHOICES_KEY,
  NOW,
  QA_KEY,
  blueTopic,
  clone,
  legacyChoicesDoc,
  makeQaDoc,
  orangeTopic,
  qaTopic,
  withMeta,
  withQa as attachQa,
} from './helpers/r146-qa-fixture.mjs';

/**
 * R146 alertRevision delivery semantics through the real createReporter / SessionTracker path:
 * boot baseline never replays history; a new valid actionable generation while the session is
 * already waiting refreshes activeAlertToken and flushes in 0ms (cancelling the ordinary debounce);
 * ordinary read/submit/expiry/heartbeat/staging style updates never mint duplicate notifications;
 * the unified expiry timer keeps an unread reply as waiting-blue with no vibration and otherwise
 * restores the official state immediately. Legacy fallback keeps its old transition-only alerts.
 */
const { createReporter, DEBOUNCE_MS } = reporterMod;
const { createRelayManager } = relayManagerMod;

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await tick();
};

/** Like the R50 helper, bind a fixture QA document to its owning agent id. */
function withQa(agent, doc) {
  return attachQa(agent, { ...doc, agentId: agent.id });
}

function fakeTimers() {
  const timeouts = new Map();
  const intervals = new Map();
  let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    fireTimeout(ms) {
      const fns = [];
      for (const [h, timer] of [...timeouts.entries()]) {
        if (timer.ms === ms) { timeouts.delete(h); fns.push(timer.fn); }
      }
      for (const fn of fns) fn();
    },
    pendingTimeouts: () => timeouts.size,
    pendingDelays: () => [...timeouts.values()].map((timer) => timer.ms),
    pendingIntervals: () => [...intervals.values()].map((interval) => interval.ms),
  };
}

function fakeSettings(values) {
  let current = { status: 'ready', revision: 'r1', values };
  const listeners = new Set();
  return {
    read: async () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { current = { status: 'ready', revision: 'r2', values: next }; [...listeners].forEach((fn) => fn(current)); },
  };
}

const fullAgent = (id, status, over = {}) => withFullSnapshot({ id, title: id, status, labels: {}, pendingPermissions: [], ...over });

function harness(initialAgents, options = {}) {
  let agents = initialAgents;
  let observer = null;
  const calls = [];
  const logs = [];
  const timers = options.timers ?? fakeTimers();
  let fixedNow = options.nowMs ?? NOW;
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'company-pc', relayHosts: '' });
  const entries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const pageInfo = () => ({ hasMore: false, nextCursor: null, prevCursor: null });
  const daemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            return {
              entries: entries(),
              pageInfo: pageInfo(),
              subscriptionId: 'sub_r146',
              subscription: {
                subscriptionId: 'sub_r146',
                subscribe(o) { observer = o; o.snapshot({ entries: entries(), pageInfo: pageInfo(), subscriptionId: 'sub_r146' }); return () => {}; },
                release: async () => {},
              },
            };
          }
          return { entries: entries(), pageInfo: pageInfo() };
        },
      },
    },
    close: async () => {},
  };
  const reporter = createReporter({
    settings,
    log: (message) => logs.push(message),
    connect: async () => daemon,
    fetchImpl: async (url, init) => {
      const call = { url, body: JSON.parse(init.body) };
      calls.push(call);
      const respond = options.respond;
      if (typeof respond === 'function') {
        const result = await respond(call, calls.length - 1);
        if (result) {
          call.ok = result.ok;
          call.status = result.status;
          return result;
        }
      }
      call.ok = true;
      call.status = 200;
      return { ok: true, status: 200 };
    },
    timers,
    now: () => fixedNow,
    readServerId: async () => 'srv_R146',
  });
  return {
    reporter, settings, timers, calls, logs,
    setAgents(next) { agents = next; },
    setNow(ms) { fixedNow = ms; },
    upsert(a) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: a } }); },
    remove(agentId) { observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
  };
}

function lastSession(call) {
  return call.body.attributes.sessions.at(-1);
}

function relayHarness(initialAgents, options = {}) {
  let agents = initialAgents;
  let observer = null;
  const timers = options.timers ?? fakeTimers();
  const calls = [];
  const logs = [];
  let nowMs = options.nowMs ?? NOW;
  const settings = fakeSettings({ enabled: true, haUrl: 'https://ha.example/', haToken: 'tok', hostLabel: 'company-pc', relayHosts: 'srv_TARGET=cage' });
  const entries = () => agents.map((a) => ({ agent: withFullSnapshot(a), project: null }));
  const pageInfo = () => ({ hasMore: false, nextCursor: null, prevCursor: null });
  const remoteDaemon = {
    api: {
      agents: {
        list: async (listOpts) => {
          if (listOpts && listOpts.subscribe) {
            return {
              entries: entries(),
              pageInfo: pageInfo(),
              subscriptionId: 'sub_r146_relay',
              subscription: {
                subscriptionId: 'sub_r146_relay',
                subscribe(o) { observer = o; o.snapshot({ entries: entries(), pageInfo: pageInfo(), subscriptionId: 'sub_r146_relay' }); return () => {}; },
                release: async () => {},
              },
            };
          }
          return { entries: entries(), pageInfo: pageInfo() };
        },
      },
    },
    close: async () => {},
  };
  const manager = createRelayManager({
    settings,
    log: (message) => logs.push(message),
    connectRouted: async () => remoteDaemon,
    readLocalServerIdImpl: async () => 'srv_WRITER',
    createReporterImpl: (deps) => createReporter({
      ...deps,
      timers,
      now: () => nowMs,
      fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    }),
  });
  return {
    manager, settings, timers, calls, logs,
    setNow(ms) { nowMs = ms; },
    remoteUpsert(a) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: withFullSnapshot(a) } }); },
  };
}

test('R146 alerts: boot baseline records the current alertRevision without replaying historical QA notifications', async () => {
  const doc = makeQaDoc({ alertRevision: 5, updatedAt: NOW, topics: [orangeTopic('qa-1', NOW + 5000)] });
  const h = harness([withQa(fullAgent('a', 'running'), doc)]);
  try {
    await h.reporter.start();
    assert.equal(h.calls.length, 0, 'no 0ms historical alert during boot');
    assert.deepEqual(h.timers.pendingDelays().sort((a, b) => a - b), [DEBOUNCE_MS, 5000], 'boot baseline is an ordinary debounced snapshot plus expiry timer');
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    const boot = h.calls[0].body;
    assert.equal(boot.state, '1');
    assert.equal(boot.attributes.sessions[0].state, 'waiting');
    assert.equal(boot.attributes.alert_token, '', 'historical alertRevision is baselined, not replayed');
    assert.equal(h.timers.pendingDelays().includes(400), false);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r4 R3-01: pending rev5 QA alert is withdrawn when its key is removed, null, malformed, wrong-owner or archived', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  const variants = [
    ['key removed -> legacy fallback', () => withMeta(officialWaiting, {})],
    ['explicit null QA key', () => withMeta(officialWaiting, { [QA_KEY]: null })],
    ['malformed qa-v1 document', () => withMeta(officialWaiting, { [QA_KEY]: { version: 1, agentId: 'a', review: { alertRevision: 5 } } })],
    ['wrong-owner qa-v1 document', () => withMeta(officialWaiting, { [QA_KEY]: { ...makeQaDoc({ alertRevision: 5, updatedAt: NOW + 1000, topics: [blueTopic('qa-1', { updatedAt: NOW + 1000 })] }), agentId: 'someone-else' } })],
    ['archived qa-v1 document', () => withMeta(officialWaiting, { [QA_KEY]: { ...makeQaDoc({ alertRevision: 5, updatedAt: NOW + 1000, topics: [blueTopic('qa-1', { updatedAt: NOW + 1000 })] }), agentId: 'a', archivedAt: NOW + 2000 } })],
  ];
  for (const [label, current] of variants) {
    const h = harness([officialWaiting], { respond: (_call, index) => (index === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
    try {
      await h.reporter.start();
      h.timers.fireTimeout(DEBOUNCE_MS);
      await settle();
      assert.equal(h.calls.length, 1, `${label}: boot baseline`);
      assert.equal(h.calls[0].body.attributes.alert_token, '');

      const t1 = NOW + 1000;
      h.setNow(t1);
      const rev5 = makeQaDoc({ alertRevision: 5, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
      h.upsert(withQa(officialWaiting, rev5));
      await settle();
      assert.equal(h.calls.length, 2, `${label}: same-state rev5 QA alert starts POST`);
      const rev5Token = h.calls[1].body.attributes.alert_token;
      assert.equal(h.calls[1].ok, false, `${label}: rev5 alert 503 enters backoff`);
      assert.equal(rev5Token, `${t1}-1`);
      assert.ok(h.timers.pendingDelays().includes(3000), `${label}: retry armed`);

      // The current key is no longer a valid owned unarchived qa-v1 document: the stale pending QA
      // source must be withdrawn immediately and active rolled back to the confirmed empty token.
      const t2 = t1 + 1000;
      h.setNow(t2);
      h.upsert(current());
      await settle();
      assert.equal(h.calls.length, 2, `${label}: withdrawal emits no concurrent POST`);
      assert.ok(h.timers.pendingDelays().includes(3000), `${label}: retry timer still pending`);

      h.setNow(t2 + 3000);
      h.timers.fireTimeout(3000);
      await settle();
      assert.equal(h.calls.length, 3, `${label}: one backoff retry`);
      assert.equal(h.calls[2].ok, true, `${label}: retry accepted`);
      assert.equal(h.calls[2].body.attributes.sessions[0].state, 'waiting', `${label}: official approval still waiting`);
      assert.equal(h.calls[2].body.attributes.alert_token, '', `${label}: retry carries only the previously confirmed token`);
      assert.notEqual(h.calls[2].body.attributes.alert_token, rev5Token, `${label}: revoked QA token never delivered late`);
    } finally {
      h.reporter.stop();
    }
    assert.equal(h.timers.pendingTimeouts(), 0, `${label}: no phantom timers remain`);
  }
});

test('R146 alerts r3 R2-01: a new official error occurring during an active review still alerts when the review clears', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'running');

    const t1 = NOW + 1000;
    h.setNow(t1);
    const review = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [orangeTopic('qa-1', t1 + 20_000, { updatedAt: t1 })] });
    h.upsert(withQa(running, review));
    await settle();
    assert.equal(h.calls.length, 2);
    const reviewToken = h.calls[1].body.attributes.alert_token;
    assert.equal(reviewToken, `${t1}-1`);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');

    // While the review overlay is active, the underlying official state genuinely changes from
    // running to a NEW unread error. The visible island stays waiting, so no separate token yet;
    // the tracker must remember that this underlying alert is new, not pre-existing.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const errored = {
      ...running,
      status: 'error',
      requiresAttention: true,
      attentionReason: 'error',
      attentionTimestamp: '2026-12-26T10:00:00.000Z',
    };
    h.upsert(withQa(errored, review));
    await settle();
    assert.equal(h.calls.length, 2, 'overlay keeps the island waiting without a second token while still covered');
    assert.equal(h.calls[1].body.attributes.alert_token, reviewToken);

    // Clearing the review uncovers the NEW official error: this must be a real new alert token
    // and immediate POST, never suppressed as if it were the old pre-overlay error.
    const t3 = t2 + 1000;
    h.setNow(t3);
    const readDoc = makeQaDoc({
      alertRevision: 1,
      updatedAt: t3,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t3, revision: 2, updatedAt: t3 })],
    });
    h.upsert(withQa(errored, readDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'new underlying official error revealed by review dismissal alerts immediately');
    const revealed = h.calls[2].body.attributes.alert_token;
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'error');
    assert.equal(revealed, `${t3}-2`);
    assert.notEqual(revealed, reviewToken, 'a truly new underlying error must not reuse the old review token');
    assert.deepEqual(h.timers.pendingDelays(), [], 'no debounce or expiry remains after the alert flush');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r3 R2-01: a new official completed occurring during an active review still alerts when the review is read', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t1 = NOW + 1000;
    h.setNow(t1);
    const review = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(running, review));
    await settle();
    assert.equal(h.calls.length, 2);
    const reviewToken = h.calls[1].body.attributes.alert_token;
    assert.equal(reviewToken, `${t1}-1`);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');

    // Underlying official state transitions running -> completed (new unread finish anchor) while
    // the pure-blue review still covers it with visible waiting.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const completed = {
      ...running,
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
      attentionTimestamp: '2026-12-26T11:00:00.000Z',
    };
    h.upsert(withQa(completed, review));
    await settle();
    assert.equal(h.calls.length, 2, 'still covered by review: no separate completed POST yet');
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');

    // Reading the review uncovers the new completed state: it must alert with a fresh token.
    const t3 = t2 + 1000;
    h.setNow(t3);
    const readDoc = makeQaDoc({
      alertRevision: 1,
      updatedAt: t3,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t3, revision: 2, updatedAt: t3 })],
    });
    h.upsert(withQa(completed, readDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'new underlying official completed revealed by review read alerts immediately');
    const revealed = h.calls[2].body.attributes.alert_token;
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'completed');
    assert.equal(revealed, `${t3}-2`);
    assert.notEqual(revealed, reviewToken, 'new completion during the overlay must not be suppressed');
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r3 R2-01: clearing QA and official permission waiting together reveals a new error and still alerts', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t1 = NOW + 1000;
    h.setNow(t1);
    const review = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [orangeTopic('qa-1', t1 + 20_000, { updatedAt: t1 })] });
    const permissionWaiting = { ...running, pendingPermissions: [{ id: 'p' }] };
    h.upsert(withQa(permissionWaiting, review));
    await settle();
    assert.equal(h.calls.length, 2);
    const reviewToken = h.calls[1].body.attributes.alert_token;
    assert.equal(reviewToken, `${t1}-1`);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');

    // While official permission waiting (needs_input) and the review both keep the island waiting,
    // the session acquires a new unread error. Official needs_input still masks it underneath.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const maskedError = {
      ...permissionWaiting,
      status: 'error',
      requiresAttention: true,
      attentionReason: 'error',
      attentionTimestamp: '2026-12-26T12:00:00.000Z',
    };
    h.upsert(withQa(maskedError, review));
    await settle();
    assert.equal(h.calls.length, 2, 'official needs_input plus review still hides the new error underneath');

    // QA is read AND the official permission clears in the same update: the newly exposed error is
    // genuinely new (previous underlying official state was permission waiting), so it must alert.
    const t3 = t2 + 1000;
    h.setNow(t3);
    const cleared = { ...maskedError, pendingPermissions: [] };
    const readDoc = makeQaDoc({
      alertRevision: 1,
      updatedAt: t3,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t3, revision: 2, updatedAt: t3 })],
    });
    h.upsert(withQa(cleared, readDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'new official error exposed by simultaneous QA + permission clearance alerts immediately');
    const revealed = h.calls[2].body.attributes.alert_token;
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'error');
    assert.equal(revealed, `${t3}-2`);
    assert.notEqual(revealed, reviewToken);
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r3 R2-02: an out-of-order older actionable rev4 during rev5 backoff never withdraws the pending rev5 token', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  // Call 0 boot baseline succeeds; call 1 rev5 QA same-state alert is rejected -> 3s backoff;
  // call 2 retry succeeds.
  const h = harness([officialWaiting], { respond: (_call, index) => (index === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    const t1 = NOW + 1000;
    h.setNow(t1);
    const rev5 = makeQaDoc({ alertRevision: 5, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, rev5));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].ok, false);
    const rev5Token = h.calls[1].body.attributes.alert_token;
    assert.equal(rev5Token, `${t1}-1`);
    assert.ok(h.timers.pendingDelays().includes(3000), 'rev5 alert failed and entered 3s retry backoff');

    // An out-of-order, OLDER actionable rev4 snapshot arrives during backoff. It is below the
    // pending rev5 generation: it must not withdraw the rev5 pending source/token.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const staleRev4 = makeQaDoc({ alertRevision: 4, updatedAt: t2, topics: [blueTopic('qa-1', { updatedAt: t2, revision: 1 })] });
    h.upsert(withQa(officialWaiting, staleRev4));
    await settle();
    assert.equal(h.calls.length, 2, 'stale rev4 emits no new alert');
    assert.ok(h.timers.pendingDelays().includes(3000), 'rev5 retry timer stays armed');

    // Backoff retry due: the still-pending genuine rev5 token must be delivered, not dropped to
    // an empty/older confirmed token; no permanent loss of the newer QA notification.
    const retryAt = t2 + 3000;
    h.setNow(retryAt);
    h.timers.fireTimeout(3000);
    await settle();
    assert.equal(h.calls.length, 3, 'rev5 backoff retry fires once');
    const retry = h.calls[2].body;
    assert.equal(h.calls[2].ok, true);
    assert.equal(retry.attributes.sessions[0].state, 'waiting');
    assert.equal(retry.attributes.alert_token, rev5Token, 'older actionable rev4 must never revoke the newer pending rev5 token');
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r3 R2-02: an out-of-order older non-actionable rev4 during rev5 backoff does not withdraw the pending rev5 token', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  const h = harness([officialWaiting], { respond: (_call, index) => (index === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t1 = NOW + 1000;
    h.setNow(t1);
    const rev5 = makeQaDoc({ alertRevision: 5, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, rev5));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].ok, false);
    const rev5Token = h.calls[1].body.attributes.alert_token;
    assert.equal(rev5Token, `${t1}-1`);
    assert.ok(h.timers.pendingDelays().includes(3000));

    // Older non-actionable rev4 arrives out of order (below pending rev5): its actionable=false
    // must NOT be allowed to withdraw the newer rev5 pending alert.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const staleReadRev4 = makeQaDoc({
      alertRevision: 4,
      updatedAt: t2,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t2, revision: 2, updatedAt: t2 })],
    });
    h.upsert(withQa(officialWaiting, staleReadRev4));
    await settle();
    assert.equal(h.calls.length, 2, 'stale rev4 read snapshot emits nothing');
    assert.ok(h.timers.pendingDelays().includes(3000), 'rev5 backoff retry remains armed');

    // A harmless title change forces the next ordinary snapshot (400ms debounce). The still-active
    // token must be the pending rev5 QA token, proving stale rev4 did not roll it back.
    const t3 = t2 + 1000;
    h.setNow(t3);
    h.upsert(withQa({ ...officialWaiting, title: 'Renamed official waiting' }, staleReadRev4));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.ok(h.timers.pendingDelays().includes(DEBOUNCE_MS));
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 3, 'ordinary debounced snapshot delivers the still-pending rev5 token');
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'waiting');
    assert.equal(h.calls[2].body.attributes.alert_token, rev5Token, 'older non-actionable rev4 must not revoke the newer pending rev5 token');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r3 R2-02: a genuine same-generation read of rev5 withdraws the pending source and rolls the retry back to the confirmed token', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  const h = harness([officialWaiting], { respond: (_call, index) => (index === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    const t1 = NOW + 1000;
    h.setNow(t1);
    const rev5 = makeQaDoc({ alertRevision: 5, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, rev5));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].ok, false);
    const rev5Token = h.calls[1].body.attributes.alert_token;
    assert.equal(rev5Token, `${t1}-1`);

    // Out-of-order older non-actionable rev4 is ignored for revocation (no rollback yet).
    const t2 = t1 + 1000;
    h.setNow(t2);
    const staleReadRev4 = makeQaDoc({
      alertRevision: 4,
      updatedAt: t2,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t2, revision: 2, updatedAt: t2 })],
    });
    h.upsert(withQa(officialWaiting, staleReadRev4));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.ok(h.timers.pendingDelays().includes(3000));

    // Genuine read at rev5 (>= expected pending generation 5, valid, actionable=false) withdraws.
    const t3 = t2 + 1000;
    h.setNow(t3);
    const readRev5 = makeQaDoc({
      alertRevision: 5,
      updatedAt: t3,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t3, revision: 3, updatedAt: t3 })],
    });
    h.upsert(withQa(officialWaiting, readRev5));
    await settle();
    assert.equal(h.calls.length, 2, 'withdrawing rev5 pending source sends nothing');
    assert.ok(h.timers.pendingDelays().includes(3000));

    h.setNow(t3 + 3000);
    h.timers.fireTimeout(3000);
    await settle();
    assert.equal(h.calls.length, 3);
    const retry = h.calls[2].body;
    assert.equal(h.calls[2].ok, true);
    assert.equal(retry.attributes.sessions[0].state, 'waiting', 'official approval still waiting');
    assert.equal(retry.attributes.alert_token, '', 'genuine rev5 read rolls the pending QA token back to the previously confirmed empty token');
    assert.notEqual(retry.attributes.alert_token, rev5Token);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r3 in-flight: a late successful POST for a revoked QA alert never promotes the stale token to confirmed', async () => {
  const running = fullAgent('a', 'running');
  let releaseInFlight;
  const inFlightGate = new Promise((resolve) => { releaseInFlight = resolve; });
  // Call 0 boot baseline success; call 1 official approval transition success (confirmed T0);
  // call 2 same-state QA alert stays in-flight until released; later calls succeed normally.
  const h = harness([running], {
    respond: async (_call, index) => {
      if (index === 2) {
        await inFlightGate;
        return { ok: true, status: 200 };
      }
      return { ok: true, status: 200 };
    },
  });
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t0 = NOW + 1000;
    h.setNow(t0);
    const officialWaiting = { ...running, pendingPermissions: [{ id: 'p' }] };
    h.upsert(officialWaiting);
    await settle();
    assert.equal(h.calls.length, 2);
    const confirmedToken = h.calls[1].body.attributes.alert_token;
    assert.equal(confirmedToken, `${t0}-1`);
    assert.equal(h.calls[1].ok, true);

    // Same-state QA alert starts POST #2 and remains in flight (HA has not answered yet).
    const t1 = t0 + 1000;
    h.setNow(t1);
    const qaDoc = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, qaDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'QA alert POST is in flight');
    const revokedToken = h.calls[2].body.attributes.alert_token;
    assert.equal(revokedToken, `${t1}-2`);
    assert.equal(h.calls[2].ok, undefined, 'in-flight response has not arrived yet');

    // QA is read while POST #2 is still in flight: active token rolls back to confirmed T0.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const readDoc = makeQaDoc({
      alertRevision: 1,
      updatedAt: t2,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t2, revision: 2, updatedAt: t2 })],
    });
    h.upsert(withQa(officialWaiting, readDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'rollback itself does not start a concurrent POST');

    // The stale in-flight POST finally succeeds late. It must not be promoted to confirmed because
    // sentToken (revokedToken) !== activeAlertToken (confirmedToken after rollback).
    releaseInFlight();
    await settle(20);
    assert.equal(h.calls.length, 3, 'late stale success does not trigger a new POST by itself');

    // Observe the authoritative active/confirmed token through the next ordinary snapshot.
    const t3 = t2 + 1000;
    h.setNow(t3);
    h.upsert(withQa({ ...officialWaiting, title: 'Renamed after late stale success' }, readDoc));
    await settle();
    assert.equal(h.calls.length, 3);
    assert.ok(h.timers.pendingDelays().includes(DEBOUNCE_MS));
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 4);
    const next = h.calls[3].body;
    assert.equal(h.calls[3].ok, true);
    assert.equal(next.attributes.sessions[0].state, 'waiting', 'official approval still waiting');
    assert.equal(next.attributes.alert_token, confirmedToken, 'late success of revoked token must never resurrect or confirm it');
    assert.notEqual(next.attributes.alert_token, revokedToken);
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    releaseInFlight();
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: new QA generation while already waiting emits a fresh token in 0ms even though the state stays waiting', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  const h = harness([officialWaiting]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'waiting');
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    // 1) Already waiting because of an official permission prompt: the first actionable QA doc is a
    //    same-state generation increase and must still alert immediately.
    const t1 = NOW + 1000;
    const expires = t1 + 10_000;
    h.setNow(t1);
    const doc1 = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [orangeTopic('qa-1', expires, { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, doc1));
    await settle();
    assert.equal(h.calls.length, 2, 'same-state waiting refresh flushes immediately (no 400ms debounce)');
    const token1 = h.calls[1].body.attributes.alert_token;
    assert.ok(token1.length > 0 && token1 !== h.calls[0].body.attributes.alert_token, 'fresh non-empty alert_token');
    assert.equal(token1, `${t1}-1`);
    assert.equal(h.calls[1].body.state, '1');
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [10_000], 'ordinary debounce cancelled; only the expiry timer is armed');

    // 2) Heartbeat-style update / metadata revision bump without alertRevision growth: zero duplicate.
    const heartbeatAt = t1 + 1;
    h.setNow(heartbeatAt);
    const heartbeat = clone(doc1);
    heartbeat.revision = 8;
    heartbeat.updatedAt = heartbeatAt;
    heartbeat.topics['qa-1'].revision = 2;
    heartbeat.topics['qa-1'].updatedAt = heartbeatAt;
    h.upsert(withQa(officialWaiting, heartbeat));
    await settle();
    assert.equal(h.calls.length, 2, 'ordinary heartbeat/updatedAt/revision change never re-vibrates');
    assert.deepEqual(h.timers.pendingDelays(), [9999], 'expiry timer is refreshed from the same clock sample');

    // 3) Same orange topic gains a new AI reply (alertRevision++): notify again even while waiting.
    const t2 = t1 + 2;
    h.setNow(t2);
    const doc2 = makeQaDoc({
      alertRevision: 2,
      updatedAt: t2,
      topics: [orangeTopic('qa-1', expires, { unreadAssistant: true, revision: 3, updatedAt: t2 })],
    });
    h.upsert(withQa(officialWaiting, doc2));
    await settle();
    assert.equal(h.calls.length, 3, 'new AI reply on the same pending topic alerts immediately');
    const token2 = h.calls[2].body.attributes.alert_token;
    assert.ok(token2.length > 0 && token2 !== token1, 'second generation gets a new token');
    assert.equal(token2, `${t2}-2`);
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [9998]);

    // 4) Orange still exists and another blue unread topic is added (counts grow): notify again.
    const t3 = t2 + 1;
    h.setNow(t3);
    const doc3 = makeQaDoc({
      alertRevision: 3,
      updatedAt: t3,
      topics: [
        orangeTopic('qa-1', expires, { unreadAssistant: true, revision: 4, updatedAt: t3 }),
        blueTopic('qa-2', { revision: 1, updatedAt: t3 }),
      ],
    });
    h.upsert(withQa(officialWaiting, doc3));
    await settle();
    assert.equal(h.calls.length, 4, 'a newly added blue unread topic beside orange is a real generation increase');
    const token3 = h.calls[3].body.attributes.alert_token;
    assert.ok(token3.length > 0 && token3 !== token2, 'third generation gets a new token');
    assert.equal(token3, `${t3}-3`);
    assert.equal(h.calls[3].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [9997]);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: first transition into waiting from a new QA generation emits exactly one token, never a second revision token', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'running');
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    const t = NOW + 1000;
    h.setNow(t);
    const doc = makeQaDoc({ alertRevision: 5, updatedAt: t, topics: [orangeTopic('qa-1', t + 5000, { updatedAt: t })] });
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2, 'exactly one POST for the waiting transition');
    const snap = h.calls[1].body;
    assert.equal(snap.state, '1');
    assert.equal(snap.attributes.sessions[0].state, 'waiting');
    assert.equal(snap.attributes.alert_token, `${t}-1`, 'one transition token; the generation is synced without a second increment');
    assert.deepEqual(h.timers.pendingDelays(), [5000]);

    // The very next ordinary heartbeat (same generation) must not emit anything.
    h.setNow(t + 500);
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: reading a waiting review restores the official running state through debounce and never re-vibrates; a later generation alerts normally', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t1 = NOW + 1000;
    h.setNow(t1);
    const orange = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [orangeTopic('qa-1', t1 + 9000, { updatedAt: t1 })] });
    h.upsert(withQa(running, orange));
    await settle();
    assert.equal(h.calls.length, 2);
    const firstToken = h.calls[1].body.attributes.alert_token;
    assert.ok(firstToken.length > 0);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');

    // Mark-read: unread false / awaiting cleared / settledAt set; alertRevision deliberately unchanged.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const readTopic = qaTopic({
      topicId: 'qa-1',
      unreadAssistant: false,
      awaiting: null,
      settledAt: t2,
      revision: 2,
      updatedAt: t2,
    });
    const readDoc = makeQaDoc({ alertRevision: 1, updatedAt: t2, topics: [readTopic] });
    assert.equal(readDoc.review.alertRevision, 1);
    h.upsert(withQa(running, readDoc));
    await settle();
    assert.equal(h.calls.length, 2, 'leaving waiting for an ordinary official state uses the 400ms debounce');
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'expiry timer cleared once nothing is pending');
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 3);
    const recovered = h.calls[2].body;
    assert.equal(recovered.state, '1');
    assert.equal(recovered.attributes.sessions[0].state, 'running');
    assert.equal(recovered.attributes.alert_token, firstToken, 'no new token when a read clears waiting');

    // A real later generation while running is an ordinary state transition: one new alert.
    const t3 = t2 + 1000;
    h.setNow(t3);
    const next = makeQaDoc({ alertRevision: 2, updatedAt: t3, topics: [blueTopic('qa-2', { updatedAt: t3 })] });
    h.upsert(withQa(running, next));
    await settle();
    assert.equal(h.calls.length, 4);
    const secondToken = h.calls[3].body.attributes.alert_token;
    assert.ok(secondToken.length > 0 && secondToken !== firstToken);
    assert.equal(h.calls[3].body.attributes.alert_token, `${t3}-2`);
    assert.equal(h.calls[3].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [], 'pure blue unread never arms an expiry timer');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts F4: confirmed generation high-water is never lowered by stale non-actionable/actionable snapshots or key removal', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  const h = harness([officialWaiting]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'waiting');

    const t1 = NOW + 1000;
    h.setNow(t1);
    const rev10 = makeQaDoc({ alertRevision: 10, updatedAt: t1, topics: [orangeTopic('qa-1', t1 + 8000, { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, rev10));
    await settle();
    assert.equal(h.calls.length, 2);
    const tokenA = h.calls[1].body.attributes.alert_token;
    assert.equal(tokenA, `${t1}-1`);
    assert.deepEqual(h.timers.pendingDelays(), [8000]);

    // Confirmed rev10. An out-of-order OLDER non-actionable snapshot rev8 must not lower the
    // high-water mark to 8 (otherwise the following older actionable rev9 would double-alert).
    const t2 = t1 + 1000;
    h.setNow(t2);
    const staleNonActionable8 = makeQaDoc({
      alertRevision: 8,
      updatedAt: t2,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t2, revision: 2, updatedAt: t2 })],
    });
    h.upsert(withQa(officialWaiting, staleNonActionable8));
    await settle();
    assert.equal(h.calls.length, 2, 'stale non-actionable rev8 keeps official waiting without any POST');
    assert.deepEqual(h.timers.pendingDelays(), [], 'stale non-actionable snapshot also clears the expiry timer');

    // Older actionable rev9 arrives late. If rev8 had lowered last to 8 this would excite a false
    // new QA alert; the high-water mark stays 10 so it is silent and the mark remains 10.
    const t3 = t2 + 1000;
    h.setNow(t3);
    const staleActionable9 = makeQaDoc({ alertRevision: 9, updatedAt: t3, topics: [blueTopic('qa-1', { updatedAt: t3, revision: 3 })] });
    h.upsert(withQa(officialWaiting, staleActionable9));
    await settle();
    assert.equal(h.calls.length, 2, 'older actionable rev9 after rev8 must not generate a fresh token');
    assert.deepEqual(h.timers.pendingDelays(), [], 'pure blue stale snapshot arms no expiry');

    // Removing the review key is not session removal/archive: the high-water mark stays 10.
    const t4 = t3 + 1000;
    h.setNow(t4);
    h.upsert(officialWaiting);
    await settle();
    assert.equal(h.calls.length, 2, 'removing metadata keeps the already-reported official waiting state');

    // A replacement document restarting at rev1 is below the retained high-water mark: silent.
    const t5 = t4 + 1000;
    h.setNow(t5);
    const fresh = makeQaDoc({ alertRevision: 1, updatedAt: t5, topics: [blueTopic('qa-1', { updatedAt: t5 })] });
    h.upsert(withQa(officialWaiting, fresh));
    await settle();
    assert.equal(h.calls.length, 2, 'lower restarted generation after key removal must not lower or re-fire the high-water mark');
    assert.deepEqual(h.timers.pendingDelays(), []);

    // A real generation increase above the retained high-water mark alerts normally again.
    const t6 = t5 + 1000;
    h.setNow(t6);
    const freshAbove = makeQaDoc({ alertRevision: 11, updatedAt: t6, topics: [blueTopic('qa-1', { updatedAt: t6, revision: 4 })] });
    h.upsert(withQa(officialWaiting, freshAbove));
    await settle();
    assert.equal(h.calls.length, 3, 'rev11 above confirmed high-water 10 alerts immediately');
    const tokenB = h.calls[2].body.attributes.alert_token;
    assert.ok(tokenB.length > 0 && tokenB !== tokenA);
    assert.equal(tokenB, `${t6}-2`);
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [], 'pure blue never arms expiry');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: orange expiry with unreadAssistant still true stays waiting blue with no extra POST, vibration or token', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t = NOW + 1000;
    const expires = t + 5000;
    h.setNow(t);
    const doc = makeQaDoc({
      alertRevision: 2,
      updatedAt: t,
      topics: [orangeTopic('qa-1', expires, { unreadAssistant: true, updatedAt: t })],
    });
    assert.equal(doc.review.pendingCount, 1);
    assert.equal(doc.review.unreadCount, 0, 'same topic counts only as orange while pending');
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    const token = h.calls[1].body.attributes.alert_token;
    assert.ok(token.length > 0);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [5000]);

    // Deadline callback with no new agent_update: orange falls back to blue, still actionable waiting.
    h.setNow(expires);
    h.timers.fireTimeout(5000);
    await settle();
    assert.equal(h.calls.length, 2, 'staying waiting-blue at expiry is not a new notification');
    assert.deepEqual(h.timers.pendingDelays(), [], 'pure blue never re-arms the expiry timer');

    // A harmless visible change (title) proves the session is still classified waiting-blue and
    // reuses the already confirmed token without minting a new one.
    const renamed = { ...running, title: 'Renamed main' };
    h.setNow(expires + 1);
    h.upsert(withQa(renamed, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS]);
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 3);
    const last = h.calls[2].body;
    assert.equal(last.state, '1');
    assert.equal(last.attributes.sessions[0].title, 'Renamed main');
    assert.equal(last.attributes.sessions[0].state, 'waiting');
    assert.equal(last.attributes.alert_token, token, 'no new token/vibration for expiry-driven orange -> blue');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: orange expiry without unread reverts to the original official state immediately and without a new token', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t = NOW + 1000;
    const expires = t + 5000;
    h.setNow(t);
    const doc = makeQaDoc({ alertRevision: 3, updatedAt: t, topics: [orangeTopic('qa-1', expires, { updatedAt: t })] });
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    const token = h.calls[1].body.attributes.alert_token;
    assert.ok(token.length > 0);
    assert.deepEqual(h.timers.pendingDelays(), [5000]);

    h.setNow(expires);
    h.timers.fireTimeout(5000);
    await settle();
    assert.equal(h.calls.length, 3, 'expiry recompute(true) reports the restored state immediately');
    const last = h.calls[2].body;
    assert.equal(last.state, '1');
    assert.equal(last.attributes.sessions[0].id, 'a');
    assert.equal(last.attributes.sessions[0].state, 'running');
    assert.equal(last.attributes.alert_token, token, 'restoration reuses the confirmed token: no extra vibration');
    assert.deepEqual(h.timers.pendingDelays(), [], 'expired timer is not re-armed');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: pure blue unread alerts immediately but never arms an expiry timer', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t = NOW + 1000;
    h.setNow(t);
    const doc = makeQaDoc({ alertRevision: 1, updatedAt: t, topics: [blueTopic('qa-1', { updatedAt: t })] });
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    const token = h.calls[1].body.attributes.alert_token;
    assert.ok(token.length > 0);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [], 'no debounce and no expiry timer for pure blue');
    assert.equal(h.timers.pendingTimeouts(), 0);

    // Ordinary update with the same generation: nothing else is emitted.
    h.setNow(t + 60_000);
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].body.attributes.alert_token, token);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: unified expiry timer follows the earliest effective orange across mixed topics, then releases to waiting-blue', async () => {
  const running = fullAgent('a', 'running');
  const h = harness([running]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);

    const t = NOW + 1000;
    h.setNow(t);
    const doc = makeQaDoc({
      alertRevision: 4,
      updatedAt: t,
      topics: [
        orangeTopic('qa-1', t + 9000, { updatedAt: t }),
        orangeTopic('qa-2', t + 3000, { unreadAssistant: true, updatedAt: t }),
        blueTopic('qa-3', { updatedAt: t }),
      ],
    });
    h.upsert(withQa(running, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    const token = h.calls[1].body.attributes.alert_token;
    assert.ok(token.length > 0);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [3000], 'earliest of the two orange deadlines, pure blue ignored');

    // First deadline: qa-2 becomes unread-blue; qa-1 still orange for another 6000ms.
    h.setNow(t + 3000);
    h.timers.fireTimeout(3000);
    await settle();
    assert.equal(h.calls.length, 2, 'still waiting: no extra POST at an intermediate expiry');
    assert.deepEqual(h.timers.pendingDelays(), [6000], 'timer advances to the next still-valid orange deadline');

    // Last deadline: qa-1 expires without unread, but qa-2 and qa-3 remain blue-unread => waiting.
    h.setNow(t + 9000);
    h.timers.fireTimeout(6000);
    await settle();
    assert.equal(h.calls.length, 2, 'expired orange with remaining unread stays waiting without extra vibration');
    assert.deepEqual(h.timers.pendingDelays(), [], 'no pending orange remains; blue never arms expiry');
    assert.equal(h.calls[1].body.attributes.alert_token, token);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts: authoritative empty or invalid new key suppresses legacy expiry timers and alerts while an absent key keeps R143 legacy behavior', async () => {
  const running = fullAgent('a', 'running');
  const authoritativeEmpty = withMeta(running, {
    [QA_KEY]: makeQaDoc({ topics: [], alertRevision: 0 }),
    [CHOICES_KEY]: legacyChoicesDoc({ agentId: 'a' }),
  });
  const h = harness([authoritativeEmpty]);
  try {
    await h.reporter.start();
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS], 'legacy card expiry is ignored under the authoritative empty new doc');
    await settle();
    assert.equal(h.calls.length, 0);
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'running');
    assert.equal(h.calls[0].body.attributes.alert_token, '');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);

  const invalidShadow = withMeta(fullAgent('b', 'running'), {
    [QA_KEY]: null,
    [CHOICES_KEY]: legacyChoicesDoc({ agentId: 'b' }),
  });
  const hBad = harness([invalidShadow]);
  try {
    await hBad.reporter.start();
    assert.deepEqual(hBad.timers.pendingDelays(), [DEBOUNCE_MS], 'explicit null new key fails closed and never arms the legacy expiry');
    hBad.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(hBad.calls.length, 1);
    assert.equal(hBad.calls[0].body.attributes.sessions[0].state, 'running');
    assert.equal(hBad.calls[0].body.attributes.alert_token, '');
  } finally {
    hBad.reporter.stop();
  }
  assert.equal(hBad.timers.pendingTimeouts(), 0);

  // Control: when the new key is completely absent, the frozen R143 legacy path still works.
  const legacyOnly = withMeta(fullAgent('c', 'running'), { [CHOICES_KEY]: legacyChoicesDoc({ agentId: 'c' }) });
  const hLegacy = harness([legacyOnly]);
  try {
    await hLegacy.reporter.start();
    assert.deepEqual(hLegacy.timers.pendingDelays().sort((a, b) => a - b), [DEBOUNCE_MS, 5000]);
    hLegacy.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(hLegacy.calls.length, 1);
    assert.equal(hLegacy.calls[0].body.attributes.sessions[0].state, 'waiting');
    assert.equal(hLegacy.calls[0].body.attributes.alert_token, '', 'legacy documents have no alertRevision and never replay on boot');
  } finally {
    hLegacy.reporter.stop();
  }
  assert.equal(hLegacy.timers.pendingTimeouts(), 0);
});

test('R146 relay: new QA review and alertRevision run through the same relayed reporter path on the target sensor', async () => {
  const remoteRunning = fullAgent('remote-main', 'running');
  const h = relayHarness([remoteRunning]);
  try {
    h.manager.start();
    await settle(16);
    assert.deepEqual(h.manager.list(), ['srv_TARGET']);
    assert.ok(h.timers.pendingDelays().includes(DEBOUNCE_MS));
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    const first = h.calls[0].body;
    assert.ok(h.calls[0].url.endsWith('/api/states/sensor.paseo_island_srv_target'));
    assert.equal(first.attributes.server_id, 'srv_TARGET');
    assert.equal(first.attributes.reporter, 'srv_WRITER');
    assert.equal(first.attributes.sessions[0].state, 'running');
    assert.equal(first.attributes.alert_token, '');

    const t = NOW + 1000;
    h.setNow(t);
    const expires = t + 7000;
    const doc = makeQaDoc({ alertRevision: 1, updatedAt: t, topics: [orangeTopic('qa-1', expires, { updatedAt: t })] });
    h.remoteUpsert(withQa(remoteRunning, doc));
    await settle();
    assert.equal(h.calls.length, 2, 'relayed new QA review raises the waiting transition immediately');
    const second = h.calls[1];
    assert.ok(second.url.endsWith('/api/states/sensor.paseo_island_srv_target'));
    assert.equal(second.body.state, '1');
    assert.equal(second.body.attributes.server_id, 'srv_TARGET');
    assert.equal(second.body.attributes.reporter, 'srv_WRITER');
    assert.equal(second.body.attributes.sessions[0].state, 'waiting');
    assert.ok(second.body.attributes.alert_token.length > 0);
    assert.deepEqual(h.timers.pendingDelays(), [7000], 'relayed instance arms the unified QA expiry timer');

    // Same-state generation increase on the relayed instance: fresh token, 0ms flush.
    const t2 = t + 1000;
    h.setNow(t2);
    const doc2 = makeQaDoc({
      alertRevision: 2,
      updatedAt: t2,
      topics: [orangeTopic('qa-1', expires, { updatedAt: t2, revision: 2 })],
    });
    h.remoteUpsert(withQa(remoteRunning, doc2));
    await settle();
    assert.equal(h.calls.length, 3, 'relayed same-state waiting generation flushes immediately');
    const third = h.calls[2];
    assert.ok(third.url.endsWith('/api/states/sensor.paseo_island_srv_target'));
    assert.equal(third.body.state, '1');
    assert.equal(third.body.attributes.reporter, 'srv_WRITER');
    assert.equal(third.body.attributes.sessions[0].state, 'waiting');
    assert.ok(third.body.attributes.alert_token.length > 0);
    assert.notEqual(third.body.attributes.alert_token, second.body.attributes.alert_token);
    assert.deepEqual(h.timers.pendingDelays(), [6000], 'relayed unified expiry timer refreshed from the new sample');

    // Expiry without unread restores the official remote state immediately with the same token.
    h.setNow(expires);
    h.timers.fireTimeout(6000);
    await settle();
    assert.equal(h.calls.length, 4);
    const last = h.calls[3].body;
    assert.equal(last.state, '1');
    assert.equal(last.attributes.sessions[0].state, 'running');
    assert.equal(last.attributes.alert_token, third.body.attributes.alert_token);
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    h.manager.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts F3: expiry clearing a review over official error restores error without a fresh alert token or vibration', async () => {
  const errored = fullAgent('a', 'error', { requiresAttention: true, attentionReason: 'error' });
  const h = harness([errored]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'error');
    assert.equal(h.calls[0].body.attributes.alert_token, '', 'boot baseline of official error does not replay');

    const t = NOW + 1000;
    const expires = t + 5000;
    h.setNow(t);
    const doc = makeQaDoc({ alertRevision: 1, updatedAt: t, topics: [orangeTopic('qa-1', expires, { updatedAt: t })] });
    h.upsert(withQa(errored, doc));
    await settle();
    assert.equal(h.calls.length, 2);
    const reviewToken = h.calls[1].body.attributes.alert_token;
    assert.ok(reviewToken.length > 0);
    assert.equal(reviewToken, `${t}-1`);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), [5000]);

    // Expiry removes the overlay without unread assistant text: the underlying official state is
    // the same unread error that was already underneath. This is a review dismissal, not a new
    // entry into official error, so it must reuse the confirmed token and never vibrate again.
    h.setNow(expires);
    h.timers.fireTimeout(5000);
    await settle();
    assert.equal(h.calls.length, 3, 'recompute(true) reports the restored official error immediately');
    const restored = h.calls[2].body;
    assert.equal(restored.state, '1');
    assert.equal(restored.attributes.sessions[0].state, 'error');
    assert.equal(restored.attributes.alert_token, reviewToken, 'restoring official error from a cleared review must not mint a fresh token');
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts F3: read clearing a review over official completed restores completed without a fresh alert token or vibration', async () => {
  const completed = fullAgent('a', 'idle', { requiresAttention: true, attentionReason: 'finished' });
  const h = harness([completed]);
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'completed');
    assert.equal(h.calls[0].body.attributes.alert_token, '', 'boot baseline of official completed does not replay');

    const t1 = NOW + 1000;
    h.setNow(t1);
    const review = makeQaDoc({ alertRevision: 2, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(completed, review));
    await settle();
    assert.equal(h.calls.length, 2);
    const reviewToken = h.calls[1].body.attributes.alert_token;
    assert.ok(reviewToken.length > 0);
    assert.equal(reviewToken, `${t1}-1`);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');

    // Mark-read clears the pure-blue review. The underlying official attention was already the
    // same completed state before the overlay; restoring it is ordinary debounced snapshot work
    // with the already confirmed token, never a new completed alert.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const readDoc = makeQaDoc({
      alertRevision: 2,
      updatedAt: t2,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t2, revision: 2, updatedAt: t2 })],
    });
    h.upsert(withQa(completed, readDoc));
    await settle();
    assert.equal(h.calls.length, 2, 'restoring official completed uses the ordinary 400ms debounce, not an immediate alert');
    assert.deepEqual(h.timers.pendingDelays(), [DEBOUNCE_MS]);
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 3);
    const restored = h.calls[2].body;
    assert.equal(restored.state, '1');
    assert.equal(restored.attributes.sessions[0].state, 'completed');
    assert.equal(restored.attributes.alert_token, reviewToken, 'restoring official completed from a cleared review must not mint a fresh token');
    assert.deepEqual(h.timers.pendingDelays(), []);
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts F5: reading a failed same-state QA alert withdraws its stale source and rolls retry back to the confirmed token', async () => {
  const running = fullAgent('a', 'running');
  // Call 0: boot baseline succeeds. Call 1: official approval transition succeeds (confirmed token).
  // Call 2: same-state QA alert is rejected by HA -> enters the 3s retry backoff. Retry succeeds.
  const h = harness([running], { respond: (_call, index) => (index === 2 ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.attributes.sessions[0].state, 'running');

    const t0 = NOW + 1000;
    h.setNow(t0);
    const officialWaiting = { ...running, pendingPermissions: [{ id: 'p' }] };
    h.upsert(officialWaiting);
    await settle();
    assert.equal(h.calls.length, 2);
    const confirmedToken = h.calls[1].body.attributes.alert_token;
    assert.equal(confirmedToken, `${t0}-1`);
    assert.equal(h.calls[1].ok, true);
    assert.equal(h.calls[1].body.attributes.sessions[0].state, 'waiting');
    assert.deepEqual(h.timers.pendingDelays(), []);

    // Same-state QA generation while the official approval still keeps the visible state waiting.
    const t1 = t0 + 1000;
    h.setNow(t1);
    const qaDoc = makeQaDoc({ alertRevision: 1, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, qaDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'same-state QA alert is attempted immediately');
    assert.equal(h.calls[2].ok, false);
    const qaToken = h.calls[2].body.attributes.alert_token;
    assert.equal(qaToken, `${t1}-2`);
    assert.ok(qaToken.length > 0 && qaToken !== confirmedToken);
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'waiting');
    assert.ok(h.timers.pendingDelays().includes(3000), 'failed QA alert entered the 3s retry backoff');

    // Read clears the QA increment while the official approval keeps sessions[].state="waiting".
    // The stale QA alert source must be withdrawn even though the visible state string is unchanged,
    // rolling activeAlertToken back to confirmedToken before the retry timer fires.
    const t2 = t1 + 1000;
    h.setNow(t2);
    const readDoc = makeQaDoc({
      alertRevision: 1,
      updatedAt: t2,
      topics: [qaTopic({ topicId: 'qa-1', awaiting: null, unreadAssistant: false, settledAt: t2, revision: 2, updatedAt: t2 })],
    });
    h.upsert(withQa(officialWaiting, readDoc));
    await settle();
    assert.equal(h.calls.length, 3, 'withdrawing the stale source itself sends no extra POST');
    assert.ok(h.timers.pendingDelays().includes(3000), 'the already scheduled retry timer is still pending');

    // Retry due: no late vibration may be sent with the revoked QA token; only the previously
    // confirmed token is re-sent with the still-official waiting snapshot.
    h.setNow(t2 + 3000);
    h.timers.fireTimeout(3000);
    await settle();
    assert.equal(h.calls.length, 4, 'the existing backoff retry fires once');
    const retry = h.calls[3].body;
    assert.equal(retry.state, '1');
    assert.equal(retry.attributes.sessions[0].state, 'waiting', 'official approval still keeps the session waiting');
    assert.equal(retry.attributes.alert_token, confirmedToken, 'retry must carry only the previously confirmed token');
    assert.notEqual(retry.attributes.alert_token, qaToken, 'the revoked QA alert token must never be delivered late');
    assert.equal(h.calls[3].ok, true);
    assert.deepEqual(h.timers.pendingDelays(), [], 'backoff exhausted/confirmed; no phantom QA expiry or retry remains');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0);
});

test('R146 alerts r5 R4-01: an oversized QA document revokes a pending rev5 alert source and rolls retry back to confirmed token', async () => {
  const officialWaiting = fullAgent('a', 'running', { pendingPermissions: [{ id: 'p' }] });
  const h = harness([officialWaiting], { respond: (_call, index) => (index === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
  try {
    await h.reporter.start();
    h.timers.fireTimeout(DEBOUNCE_MS);
    await settle();
    assert.equal(h.calls.length, 1, 'boot baseline');
    assert.equal(h.calls[0].body.attributes.alert_token, '');

    const t1 = NOW + 1000;
    h.setNow(t1);
    const rev5 = makeQaDoc({ alertRevision: 5, updatedAt: t1, topics: [blueTopic('qa-1', { updatedAt: t1 })] });
    h.upsert(withQa(officialWaiting, rev5));
    await settle();
    assert.equal(h.calls.length, 2, 'same-state rev5 QA alert starts POST');
    const rev5Token = h.calls[1].body.attributes.alert_token;
    assert.equal(rev5Token, `${t1}-1`);
    assert.equal(h.calls[1].ok, false, 'rev5 alert 503 enters backoff');
    assert.ok(h.timers.pendingDelays().includes(3000), 'retry armed');

    // The current document still satisfies every per-field bound (title has no consumer cap) and
    // keeps review/topics consistent, but its UTF-8 JSON size exceeds 64 KiB (70k ASCII title).
    const t2 = t1 + 1000;
    h.setNow(t2);
    const oversized = makeQaDoc({
      alertRevision: 5,
      updatedAt: t2,
      topics: [blueTopic('qa-1', { updatedAt: t2, title: 'T'.repeat(70_000) })],
    });
    assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > 65_536);
    h.upsert(withQa(officialWaiting, oversized));
    await settle();
    assert.equal(h.calls.length, 2, 'oversized invalid snapshot emits no extra POST by itself');
    assert.ok(h.timers.pendingDelays().includes(3000), 'existing backoff retry remains armed');

    h.setNow(t2 + 3000);
    h.timers.fireTimeout(3000);
    await settle();
    assert.equal(h.calls.length, 3, 'one backoff retry');
    assert.equal(h.calls[2].ok, true, 'retry accepted');
    assert.equal(h.calls[2].body.attributes.sessions[0].state, 'waiting', 'official approval still waiting');
    assert.equal(h.calls[2].body.attributes.alert_token, '', 'overflow invalidates QA generation: retry carries only the previously confirmed empty token');
    assert.notEqual(h.calls[2].body.attributes.alert_token, rev5Token, 'revoked rev5 token never delivered late');
  } finally {
    h.reporter.stop();
  }
  assert.equal(h.timers.pendingTimeouts(), 0, 'no phantom timers remain');
});
