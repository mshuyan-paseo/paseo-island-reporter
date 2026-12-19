import assert from 'node:assert/strict';
import test from 'node:test';
import { hostSlug } from '../server/slug.ts';
import { buildSnapshotAttributes } from '../server/payload.ts';

test('hostSlug lowercases and keeps only [a-z0-9_]', () => {
  assert.equal(hostSlug('srv_nrFyUful_SWy'), 'srv_nrfyuful_swy');
  assert.equal(hostSlug('ABC-123.xyz'), 'abc_123_xyz');
});

test('snapshot attributes shape defaults alert_token to the empty string', () => {
  const sessions = [{ id: 'a', title: 'A', state: 'running', since: '2026-12-18T10:00:00Z' }];
  const attrs = buildSnapshotAttributes('srv_X', '公司-pc', sessions, '2026-12-18T10:01:00Z');
  assert.equal(attrs.alert_token, '', 'omitted alertToken defaults to empty');
  assert.equal(attrs.reporter, '', 'omitted reporter defaults to empty');
  assert.deepEqual(attrs, {
    server_id: 'srv_X',
    host_label: '公司-pc',
    updated_at: '2026-12-18T10:01:00Z',
    alert_token: '',
    reporter: '',
    sessions: [{ id: 'a', title: 'A', state: 'running', since: '2026-12-18T10:00:00Z' }],
  });
});

test('snapshot attributes carry an explicit alert_token atomically', () => {
  const sessions = [{ id: 'a', title: 'A', state: 'completed', since: '2026-12-18T10:00:00Z' }];
  const attrs = buildSnapshotAttributes('srv_X', '公司-pc', sessions, '2026-12-18T10:01:00Z', '1766052060000-1');
  assert.equal(attrs.alert_token, '1766052060000-1');
  assert.deepEqual(attrs, {
    server_id: 'srv_X',
    host_label: '公司-pc',
    updated_at: '2026-12-18T10:01:00Z',
    alert_token: '1766052060000-1',
    reporter: '',
    sessions: [{ id: 'a', title: 'A', state: 'completed', since: '2026-12-18T10:00:00Z' }],
  });
});

test('snapshot attributes carry the writer reporter serverId (dispatch 31)', () => {
  const sessions = [{ id: 'a', title: 'A', state: 'running', since: '2026-12-18T10:00:00Z' }];
  const attrs = buildSnapshotAttributes('srv_TARGET', 'cage', sessions, '2026-12-18T10:01:00Z', '', 'srv_WRITER');
  assert.equal(attrs.server_id, 'srv_TARGET', 'subject host stays the relayed host');
  assert.equal(attrs.reporter, 'srv_WRITER', 'reporter identifies the writing host');
  assert.equal(attrs.host_label, 'cage');
});
