import assert from 'node:assert/strict';
import test from 'node:test';
import { hostSlug } from '../server/slug.ts';
import { buildSnapshotAttributes, buildTransitionPayload } from '../server/payload.ts';

test('hostSlug lowercases and keeps only [a-z0-9_]', () => {
  assert.equal(hostSlug('srv_nrFyUful_SWy'), 'srv_nrfyuful_swy');
  assert.equal(hostSlug('ABC-123.xyz'), 'abc_123_xyz');
});

test('snapshot attributes shape', () => {
  const sessions = [{ id: 'a', title: 'A', state: 'running', since: '2026-12-18T10:00:00Z' }];
  const attrs = buildSnapshotAttributes('srv_X', '公司-pc', sessions, '2026-12-18T10:01:00Z');
  assert.deepEqual(attrs, {
    server_id: 'srv_X',
    host_label: '公司-pc',
    updated_at: '2026-12-18T10:01:00Z',
    sessions: [{ id: 'a', title: 'A', state: 'running', since: '2026-12-18T10:00:00Z' }],
  });
});

test('transition payload shape', () => {
  const p = buildTransitionPayload('srv_X', '公司-pc', { agent_id: 'a', title: 'A', from: 'running', to: 'completed', at: '2026-12-18T10:00:00Z' });
  assert.deepEqual(p, {
    server_id: 'srv_X', host_label: '公司-pc', agent_id: 'a', title: 'A', from: 'running', to: 'completed', at: '2026-12-18T10:00:00Z',
  });
});
