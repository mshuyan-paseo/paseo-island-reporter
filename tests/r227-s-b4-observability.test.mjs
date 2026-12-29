// R227 S-B4: minimal sanitized state-change observability.
// Red baseline (old implementation): no aggregate transition/count lines and no positive
// HA-reporting connection line exist. Green contract:
//   - one single-line log per real aggregate change or key-count change, never per heartbeat/tick;
//   - first successful HA delivery logs "HA reporting connected" exactly once;
//   - existing failure throttle + recovery stay intact, with URL/token/credentials redacted;
//   - user-private session titles/ids never enter these logs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReporter, HEARTBEAT_MS } from '../server/reporter.ts';
import { redactSensitive } from '../server/log-hygiene.ts';
import { withFullSnapshot } from './helpers/full-snapshot.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const ISLAND_LOG = /^(?:Island state:|Island counts:)/;

function fakeTimers() {
  const timeouts = new Map();
  const intervals = new Map();
  let id = 0;
  return {
    setTimeout(fn, ms) { const h = ++id; timeouts.set(h, { fn, ms }); return h; },
    clearTimeout(h) { timeouts.delete(h); },
    setInterval(fn, ms) { const h = ++id; intervals.set(h, { fn, ms }); return h; },
    clearInterval(h) { intervals.delete(h); },
    flushTimeouts() { const fns = [...timeouts.values()].map((t) => t.fn); timeouts.clear(); fns.forEach((fn) => fn()); },
    fireInterval(ms) { [...intervals.values()].filter((i) => i.ms === ms).forEach((i) => i.fn()); },
    pendingTimeouts: () => timeouts.size,
    pendingIntervals: () => [...intervals.values()].map((i) => i.ms),
  };
}

function fakeSettings(values) {
  let current = { status: 'ready', revision: 'r1', values };
  const listeners = new Set();
  return {
    read: async () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(v) { current = { status: 'ready', revision: 'r2', values: v }; [...listeners].forEach((fn) => fn(current)); },
  };
}

const running = (id, over = {}) => withFullSnapshot({ id, title: `private title ${id} alice@example.com`, status: 'running', labels: {}, pendingPermissions: [], ...over });
const completed = (id, over = {}) => withFullSnapshot({ id, title: `private title ${id} alice@example.com`, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, pendingPermissions: [], ...over });
const waiting = (id, over = {}) => withFullSnapshot({ id, title: `private title ${id} alice@example.com`, status: 'idle', requiresAttention: true, attentionReason: 'permission', labels: {}, pendingPermissions: [], ...over });
const failed = (id, over = {}) => withFullSnapshot({ id, title: `private title ${id} alice@example.com`, status: 'error', requiresAttention: true, attentionReason: 'error', labels: {}, pendingPermissions: [], ...over });

async function harness(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'r227-sb4-'));
  await writeFile(join(home, 'server-id'), 'srv_OBS_OLD_FILE\n', 'utf8');
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  let agents = options.agents ?? [];
  let observer = null;
  const calls = [];
  const logs = [];
  const timers = fakeTimers();
  const nowMs = Date.parse('2026-12-29T10:00:00Z');
  const settings = fakeSettings({
    enabled: true,
    haUrl: options.haUrl ?? 'https://ha.example/',
    haToken: options.haToken ?? 'tok',
    hostLabel: '公司-pc',
    relayHosts: '',
  });
  const entries = () => agents.map((agent) => ({ agent: withFullSnapshot(agent), project: null }));
  const daemon = {
    api: {
      agents: {
        list: async (opts) => {
          const list = entries();
          const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
          if (opts && opts.subscribe) {
            const subscriptionId = 'sub_r227_sb4';
            return {
              entries: list, pageInfo, subscriptionId,
              subscription: {
                subscriptionId,
                subscribe(o) { observer = o; o.snapshot({ entries: list, pageInfo, subscriptionId }); return () => {}; },
                release: async () => {},
              },
            };
          }
          return { entries: list, pageInfo };
        },
      },
    },
    close: async () => {},
  };
  const fetchImpl = options.fetchImpl ?? (async () => ({ ok: true, status: 200 }));
  const reporter = createReporter({
    settings,
    log: (message) => logs.push(message),
    connect: async () => daemon,
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
    timers,
    now: () => nowMs,
    serverId: 'srv_OBS',
  });
  const h = {
    reporter, timers, calls, logs, settings,
    upsert(agent) { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: withFullSnapshot(agent) } }); },
    remove(agentId) { observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId } }); },
    islandLogs: () => logs.filter((line) => ISLAND_LOG.test(line)),
  };
  return h;
}

test('S-B4 island aggregate transitions and key-count changes emit exactly one sanitized single line each', async (t) => {
  const h = await harness(t, { agents: [] });
  try {
    await h.reporter.start();
    await tick();
    assert.deepEqual(h.islandLogs(), [], 'a known-empty island at idle emits no transition noise');

    h.upsert(running('run-a', { title: 'SECRET_TITLE_ALPHA alice@example.com' }));
    assert.deepEqual(h.islandLogs(), [
      'Island state: idle -> running (sessions=1 waiting=0 error=0 completed=0 running=1)',
    ]);

    h.upsert(running('run-b'));
    assert.deepEqual(h.islandLogs().slice(1), [
      'Island counts: running (sessions 1 -> 2; waiting=0 error=0 completed=0 running=2)',
    ], 'same aggregate state with a real count change logs one compact counts line');

    h.upsert(completed('done-c'));
    h.upsert(waiting('wait-d'));
    h.upsert(failed('err-e'));
    assert.deepEqual(h.islandLogs().slice(2), [
      'Island state: running -> completed (sessions=3 waiting=0 error=0 completed=1 running=2)',
      'Island state: completed -> waiting (sessions=4 waiting=1 error=0 completed=1 running=2)',
      'Island counts: waiting (sessions 4 -> 5; waiting=1 error=1 completed=1 running=2)',
    ]);

    h.remove('wait-d');
    h.remove('err-e');
    h.remove('done-c');
    h.remove('run-a');
    h.remove('run-b');
    assert.deepEqual(h.islandLogs().slice(5), [
      'Island state: waiting -> error (sessions=4 waiting=0 error=1 completed=1 running=2)',
      'Island state: error -> completed (sessions=3 waiting=0 error=0 completed=1 running=2)',
      'Island state: completed -> running (sessions=2 waiting=0 error=0 completed=0 running=2)',
      'Island counts: running (sessions 2 -> 1; waiting=0 error=0 completed=0 running=1)',
      'Island state: running -> idle (sessions=0 waiting=0 error=0 completed=0 running=0)',
    ]);

    for (const line of h.islandLogs()) {
      assert.ok(!line.includes('\n'), 'state log is a single line');
      assert.equal(redactSensitive(line), line, 'state log already passed the shared sanitizer and is idempotent');
      assert.ok(!/alice|example\.com|SECRET_TITLE|private title|run-a|run-b|wait-d|err-e|done-c/.test(line), `private session text/id leaked: ${line}`);
      assert.ok(!/https?:\/\/|Bearer|token/i.test(line), 'no URL or credential material in state logs');
    }
  } finally {
    await h.reporter.stop();
  }
});

test('S-B4 same aggregate state and counts never re-log on repeated updates or heartbeats', async (t) => {
  const h = await harness(t, { agents: [running('run-a'), running('run-b')] });
  try {
    await h.reporter.start();
    await tick();
    h.timers.flushTimeouts();
    await tick();
    assert.deepEqual(h.islandLogs(), [
      'Island state: idle -> running (sessions=2 waiting=0 error=0 completed=0 running=2)',
    ], 'first observation from idle logs exactly once');

    for (let i = 0; i < 30; i += 1) {
      h.upsert(running('run-a', { updatedAt: new Date(Date.parse('2026-12-29T10:00:00Z') + i * 1000).toISOString(), title: `rotating private title ${i}` }));
    }
    for (let i = 0; i < 120; i += 1) h.timers.fireInterval(HEARTBEAT_MS);
    await tick();
    assert.equal(h.islandLogs().length, 1, 'same-state updates and 120 heartbeats add zero aggregate log lines');
    assert.ok(h.calls.length >= 2, 'heartbeats still posted snapshots (logging is independent of reporting)');
  } finally {
    await h.reporter.stop();
  }
});

test('S-B4 HA reporting connected logs once, failures throttle, credentials/URLs are redacted, recovery logs once', async (t) => {
  const URL_PASSWORD = 'URLPASSWORD_SECRET_r227';
  const QUERY_TOKEN = 'QUERYTOKEN_SECRET_r227';
  const HA_TOKEN = 'HATOKEN_SECRET_r227_0123456789';
  const authUser = 'alice';
  let fail = false;
  const h = await harness(t, {
    agents: [running('run-a')],
    haUrl: `https://${authUser}:${URL_PASSWORD}@ha.example/private-path-${QUERY_TOKEN}?access_token=${QUERY_TOKEN}`,
    haToken: HA_TOKEN,
    fetchImpl: async (url) => {
      if (fail) {
        throw new Error(`POST ${url} failed with Authorization: Bearer ${HA_TOKEN} and access_token=${QUERY_TOKEN}`);
      }
      return { ok: true, status: 200 };
    },
  });
  try {
    await h.reporter.start();
    await tick();
    h.timers.flushTimeouts();
    await tick();
    const connected = () => h.logs.filter((line) => line.includes('HA reporting connected'));
    assert.equal(connected().length, 1, `first successful delivery logs connection once, got ${JSON.stringify(h.logs)}`);
    assert.equal(connected()[0], 'HA reporting connected: first snapshot delivered');
    for (let i = 0; i < 5; i += 1) {
      h.timers.fireInterval(HEARTBEAT_MS);
      await tick();
    }
    assert.equal(connected().length, 1, 'later successful heartbeats do not repeat the connection line');
    assert.equal(h.calls.length, 6);

    fail = true;
    for (let i = 0; i < 11; i += 1) {
      h.timers.fireInterval(HEARTBEAT_MS);
      await tick();
    }
    const failed = () => h.logs.filter((line) => line.includes('HA POST') && /failed|HTTP/.test(line));
    assert.equal(failed().length, 2, '11 consecutive failures log only #1 and #10 (throttled)');
    assert.ok(failed()[0].includes('(x1)'));
    assert.ok(failed()[1].includes('(x10)'));

    fail = false;
    h.timers.fireInterval(HEARTBEAT_MS);
    await tick();
    const recovered = () => h.logs.filter((line) => line.includes('recovered after'));
    assert.equal(recovered().length, 1, 'first success after failures logs recovery once');
    assert.ok(recovered()[0].includes('recovered after 11 failure(s)'), recovered()[0]);
    h.timers.fireInterval(HEARTBEAT_MS);
    await tick();
    assert.equal(recovered().length, 1, 'subsequent successes do not repeat recovery');
    assert.equal(connected().length, 1, 'recovery does not duplicate the connection-established line');
    assert.ok(h.calls.length >= 19);

    const haLogs = h.logs.filter((line) => line.includes('HA reporting connected') || line.includes('HA POST'));
    assert.ok(haLogs.length >= 4);
    for (const line of haLogs) {
      assert.ok(!line.includes('\n'), `single-line HA log: ${line}`);
      for (const secret of [URL_PASSWORD, QUERY_TOKEN, HA_TOKEN, 'Bearer HATOKEN', authUser]) {
        assert.ok(!line.includes(secret), `secret/credential leaked (${secret}): ${line}`);
      }
      const sanitized = redactSensitive(line);
      for (const secret of [URL_PASSWORD, QUERY_TOKEN, HA_TOKEN, 'Bearer HATOKEN', authUser]) {
        assert.ok(!sanitized.includes(secret), `secret survives the shared sanitizer (${secret}): ${sanitized}`);
      }
      if (line.includes('HA reporting connected')) {
        assert.ok(!line.includes('https://') && !line.includes(URL_PASSWORD) && !line.includes(QUERY_TOKEN), `new connection line carries no URL/token: ${line}`);
        assert.equal(redactSensitive(line), line, `new S-B4 connection line is already sanitized at source: ${line}`);
      }
    }
  } finally {
    await h.reporter.stop();
  }
});
