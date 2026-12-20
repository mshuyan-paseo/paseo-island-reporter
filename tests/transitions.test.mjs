import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionTracker } from '../server/transitions.ts';

const running = (id, over = {}) => ({ id, title: id, status: 'running', labels: {}, ...over });
const completed = (id, over = {}) => ({ id, title: id, status: 'idle', requiresAttention: true, attentionReason: 'finished', labels: {}, ...over });
const T0 = Date.parse('2026-12-18T10:00:00Z');

test('first snapshot never replays transitions', () => {
  const t = new SessionTracker();
  const r = t.reconcile([completed('a'), running('b')], T0);
  assert.deepEqual(r.transitions, []);
  assert.equal(r.sessions.length, 2);
});

test('first boot approximates since from attentionTimestamp', () => {
  const t = new SessionTracker();
  const ts = '2026-12-18T09:30:00Z';
  const r = t.reconcile([completed('a', { attentionTimestamp: ts })], T0);
  assert.equal(r.sessions[0].since, ts);
});

test('first boot falls back to updatedAt then now', () => {
  const t = new SessionTracker();
  const up = '2026-12-18T09:00:00Z';
  assert.equal(t.reconcile([running('a', { updatedAt: up })], T0).sessions[0].since, up);
  const t2 = new SessionTracker();
  assert.equal(t2.reconcile([running('b')], T0).sessions[0].since, new Date(T0).toISOString());
});

test('entering completed after boot fires a transition', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  // 73-B: running->completed now requires the 3s settle window; advance the fake clock.
  const mid = t.reconcile([completed('a')], T0 + 5000);
  assert.equal(mid.sessions[0].state, 'running');
  assert.deepEqual(mid.transitions, []);
  const r = t.reconcile([completed('a')], T0 + 8000);
  assert.equal(r.transitions.length, 1);
  assert.equal(r.transitions[0].from, 'running');
  assert.equal(r.transitions[0].to, 'completed');
  assert.equal(r.transitions[0].agent_id, 'a');
});

test('same state keeps since, no transition', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  const r = t.reconcile([running('a')], T0 + 60000);
  assert.deepEqual(r.transitions, []);
  assert.equal(r.sessions[0].since, new Date(T0).toISOString());
  assert.equal(r.changed, false);
});

test('state change resets since', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  // 73-B: since resets at the confirmed switch (window expiry), not at first sight.
  t.reconcile([completed('a')], T0 + 5000);
  const r = t.reconcile([completed('a')], T0 + 8000);
  assert.equal(r.sessions[0].since, new Date(T0 + 8000).toISOString());
});

test('leaving alert to running does not fire', () => {
  const t = new SessionTracker();
  t.reconcile([completed('a')], T0);
  const r = t.reconcile([running('a')], T0 + 5000);
  assert.deepEqual(r.transitions, []);
});

test('re-entering an alert state fires again', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  t.reconcile([completed('a')], T0 + 1000);
  t.reconcile([running('a')], T0 + 2000);
  // 73-B: the re-entry needs its own 3s confirmation window.
  t.reconcile([completed('a')], T0 + 3000);
  const r = t.reconcile([completed('a')], T0 + 6000);
  assert.equal(r.transitions.length, 1);
  assert.equal(r.transitions[0].to, 'completed');
});

test('new alert session after boot fires from none', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  const r = t.reconcile([running('a'), completed('b')], T0 + 1000);
  assert.equal(r.transitions.length, 1);
  assert.equal(r.transitions[0].from, 'none');
  assert.equal(r.transitions[0].agent_id, 'b');
});

test('removal marks changed and drops session', () => {
  const t = new SessionTracker();
  t.reconcile([running('a'), running('b')], T0);
  const r = t.reconcile([running('a')], T0 + 1000);
  assert.equal(r.changed, true);
  assert.equal(r.sessions.length, 1);
});

test('child sessions are never tracked', () => {
  const t = new SessionTracker();
  const r = t.reconcile([completed('child', { labels: { 'paseo.parent-server-id': 'srv_x' } })], T0);
  assert.equal(r.sessions.length, 0);
});

test('idle main session waiting on subagents keeps running, completes only when waitingOn drops to 0', () => {
  const t = new SessionTracker();
  t.reconcile([running('a')], T0);
  const waiting = t.reconcile([running('a', { status: 'idle', waitingOn: 1, requiresAttention: true, attentionReason: 'finished' })], T0 + 5000);
  assert.equal(waiting.sessions[0].state, 'running');
  assert.equal(waiting.changed, false);
  assert.deepEqual(waiting.transitions, []);
  // 73-B: running->completed confirmation window; advance the fake clock past 3s.
  const mid = t.reconcile([completed('a', { waitingOn: 0 })], T0 + 10000);
  assert.equal(mid.sessions[0].state, 'running');
  assert.deepEqual(mid.transitions, []);
  const done = t.reconcile([completed('a', { waitingOn: 0 })], T0 + 13000);
  assert.equal(done.sessions[0].state, 'completed');
  assert.equal(done.transitions.length, 1);
  assert.equal(done.transitions[0].from, 'running');
  assert.equal(done.transitions[0].to, 'completed');
  assert.equal(done.transitions[0].agent_id, 'a');
});
