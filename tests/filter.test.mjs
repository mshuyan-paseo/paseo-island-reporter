import assert from 'node:assert/strict';
import test from 'node:test';
import { isMainSession } from '../server/filter.ts';

const main = (over = {}) => ({ id: 'a', status: 'idle', labels: {}, ...over });

test('clean main session passes', () => {
  assert.equal(isMainSession(main()), true);
});

test('local child (parent-agent-id label) excluded', () => {
  assert.equal(isMainSession(main({ labels: { 'paseo.parent-agent-id': 'parent-1' } })), false);
});

test('cross-host child (both parent labels, parent not on this host) excluded', () => {
  assert.equal(isMainSession(main({
    labels: { 'paseo.parent-agent-id': 'remote-parent', 'paseo.parent-server-id': 'srv_other' },
  })), false);
});

test('dirty label with only parent-server-id excluded', () => {
  assert.equal(isMainSession(main({ labels: { 'paseo.parent-server-id': 'srv_other' } })), false);
});

test('parent label present with empty value still excluded (presence, not truthiness)', () => {
  assert.equal(isMainSession(main({ labels: { 'paseo.parent-agent-id': '' } })), false);
});

test('background excluded', () => {
  assert.equal(isMainSession(main({ background: true })), false);
});

test('archived excluded', () => {
  assert.equal(isMainSession(main({ archivedAt: '2026-12-18T00:00:00Z' })), false);
});

test('closed excluded', () => {
  assert.equal(isMainSession(main({ status: 'closed' })), false);
});

test('unrelated labels do not exclude', () => {
  assert.equal(isMainSession(main({ labels: { 'orchestrator.role': 'root', custom: 'x' } })), true);
});
