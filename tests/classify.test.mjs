import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyState } from '../server/classify.ts';

const a = (over = {}) => ({ id: 'a', status: 'idle', ...over });

test('waiting: pendingPermissions non-empty', () => {
  assert.equal(classifyState(a({ status: 'running', pendingPermissions: [{ id: 'p' }] })), 'waiting');
});

test('waiting: requiresAttention + permission reason', () => {
  assert.equal(classifyState(a({ requiresAttention: true, attentionReason: 'permission' })), 'waiting');
});

test('error: status=error', () => {
  assert.equal(classifyState(a({ status: 'error' })), 'error');
});

test('error: requiresAttention + error reason', () => {
  assert.equal(classifyState(a({ requiresAttention: true, attentionReason: 'error' })), 'error');
});

test('completed: idle + attention finished', () => {
  assert.equal(classifyState(a({ status: 'idle', requiresAttention: true, attentionReason: 'finished' })), 'completed');
});

test('running: status running / initializing', () => {
  assert.equal(classifyState(a({ status: 'running' })), 'running');
  assert.equal(classifyState(a({ status: 'initializing' })), 'running');
});

test('running: idle but waitingOn>0 (waiting on background/subagents)', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 2 })), 'running');
});

test('idle already-read (finished cleared) is not active', () => {
  assert.equal(classifyState(a({ status: 'idle', requiresAttention: false, attentionReason: null })), null);
  assert.equal(classifyState(a({ status: 'idle' })), null);
});

test('idle waitingOn=0 is not active', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 0 })), null);
});

test('priority waiting > error', () => {
  assert.equal(classifyState(a({ status: 'error', pendingPermissions: [{ id: 'p' }] })), 'waiting');
});

test('priority error > completed', () => {
  assert.equal(classifyState(a({ status: 'error', requiresAttention: true, attentionReason: 'finished' })), 'error');
});

test('running beats completed: idle + waitingOn>0 + finished attention stays running', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 3, requiresAttention: true, attentionReason: 'finished' })), 'running');
});

test('completed: idle + waitingOn=0 + finished attention', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 0, requiresAttention: true, attentionReason: 'finished' })), 'completed');
});

test('running: idle + backgroundWork runningCount fallback (no waitingOn) + finished', () => {
  assert.equal(classifyState(a({ status: 'idle', backgroundWork: { count: 2, runningCount: 1 }, requiresAttention: true, attentionReason: 'finished' })), 'running');
});

test('running: idle + backgroundWork count fallback (no waitingOn/runningCount) + finished', () => {
  assert.equal(classifyState(a({ status: 'idle', backgroundWork: { count: 2 }, requiresAttention: true, attentionReason: 'finished' })), 'running');
});

test('explicit waitingOn=0 beats backgroundWork (completed)', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 0, backgroundWork: { count: 2 }, requiresAttention: true, attentionReason: 'finished' })), 'completed');
});

test('idle waitingOn=0 + backgroundWork but no attention is not active', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 0, backgroundWork: { count: 2 } })), null);
});

test('priority waiting > idle+waitingOn>0', () => {
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 2, pendingPermissions: [{ id: 'p' }] })), 'waiting');
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 2, requiresAttention: true, attentionReason: 'permission' })), 'waiting');
});

test('priority error > idle+waitingOn>0', () => {
  assert.equal(classifyState(a({ status: 'error', waitingOn: 2 })), 'error');
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 2, requiresAttention: true, attentionReason: 'error' })), 'error');
});

test('closed + waitingOn>0 is not active', () => {
  assert.equal(classifyState(a({ status: 'closed', waitingOn: 1 })), null);
});
