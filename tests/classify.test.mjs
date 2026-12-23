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

test('官方 done: 已读 error（requiresAttention 已清）不再重复报错', () => {
  assert.equal(classifyState(a({ status: 'error' })), null);
});

test('error: requiresAttention + error reason', () => {
  assert.equal(classifyState(a({ requiresAttention: true, attentionReason: 'error' })), 'error');
});

test('completed: idle + attention finished', () => {
  assert.equal(classifyState(a({ status: 'idle', requiresAttention: true, attentionReason: 'finished' })), 'completed');
});

test('官方桶: running 运行中；initializing 不自行升级为 running', () => {
  assert.equal(classifyState(a({ status: 'running' })), 'running');
  assert.equal(classifyState(a({ status: 'initializing' })), null);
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

test('官方优先级: error 状态但未读原因是 finished → attention → completed（不凭 lifecycle 子串判错）', () => {
  assert.equal(classifyState(a({ status: 'error', requiresAttention: true, attentionReason: 'finished' })), 'completed');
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

test('官方优先级: 只有未读 error 才是 failed；已读 error 仍可处于等待/运行桶', () => {
  assert.equal(classifyState(a({ status: 'error', waitingOn: 2 })), 'running');
  assert.equal(classifyState(a({ status: 'idle', waitingOn: 2, requiresAttention: true, attentionReason: 'error' })), 'error');
});

test('官方 derive 优先级先于 closed：closed + waitingOn>0 落 waiting 桶，灵动岛映射 running', () => {
  assert.equal(classifyState(a({ status: 'closed', waitingOn: 1 })), 'running');
});
