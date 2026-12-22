// O2 (dispatch 137-D, audit-136-z1 §O2): cappedDetail must count the truncation
// marker WITHIN the cap, so the result is STRICTLY <= cap characters — the same
// G1-14 capText parity the shared server/local-daemon-connection.ts redactAndCapLog
// already guarantees. The former slice-then-append form produced cap+1 chars.
// Redaction still runs BEFORE capping, so no partial secret survives the boundary.
import assert from 'node:assert/strict';
import test from 'node:test';
import { cappedDetail, errorDetail, redactSensitive, shouldLogFailure } from '../server/log-hygiene.ts';
import { redactAndCapLog } from '../server/local-daemon-connection.ts';

// 派单 144-A：共享模块按设计把 >=32 位的连续字母数字秘密样式串遮成 [REDACTED]；截断边界测试
// 需要的是“足够长的普通诊断文本”，不能用单字符长串冒充（那会被更强凭据规则先遮短）。
const longError = (n) => new Error('failure detail '.repeat(Math.ceil(n / 15)).slice(0, n));

test('O2: cappedDetail counts the truncation marker within the cap (G1-14 parity)', () => {
  const detail = cappedDetail(longError(500));
  assert.ok(detail.length <= 200, `default cap must be honoured strictly, got ${detail.length}`);
  assert.ok(detail.endsWith('…'), 'a capped detail carries the truncation marker');
  assert.equal(detail.length, 200, 'the marker occupies the last character of the cap');
});

test('O2: cappedDetail honours every custom cap strictly (boundary family)', () => {
  for (const cap of [1, 2, 3, 4, 10, 199, 200, 201, 800]) {
    const detail = cappedDetail(longError(2000), cap);
    assert.ok(detail.length <= cap, `cap=${cap} must be honoured strictly, got ${detail.length}`);
  }
  // A degenerate cap cannot emit anything at all.
  assert.equal(cappedDetail(longError(50), 0), '');
});

test('O2: cappedDetail leaves a detail at or below the cap untouched', () => {
  const short = new Error('boom');
  const exact = errorDetail(short);
  assert.equal(cappedDetail(short, exact.length), exact, 'exactly at the cap: no marker');
  assert.equal(cappedDetail(short, exact.length + 1), exact, 'below the cap: no marker');
  const oneOver = cappedDetail(short, exact.length - 1);
  assert.ok(oneOver.length <= exact.length - 1, 'one below the detail length must cap');
  assert.ok(oneOver.endsWith('…'));
});

test('O2: redaction still runs before capping, so no partial secret survives the boundary', () => {
  const secret = 'SUPERSECRETVALUE1234567890';
  // In the RAW detail the secret straddles the 200-char boundary. A space terminates the
  // `token=\S+` match so only the secret itself is redacted; the placeholder then sits inside
  // the cap, which lets the assertion see it while the secret is already gone.
  const message = `${'q'.repeat(170)} token=${secret} ${'r'.repeat(120)}`;
  const err = new Error(message);
  const raw = `Error: ${message}`;
  assert.ok(raw.length > 200, 'the raw detail must exceed the cap for this case');
  assert.ok(raw.indexOf(secret) + secret.length > 200, 'the raw secret crosses the boundary');
  const detail = cappedDetail(err);
  assert.ok(detail.length <= 200);
  assert.ok(!detail.includes(secret), 'the whole secret is redacted before capping');
  assert.ok(!detail.includes('SUPERSECRET'), 'not even a prefix of the secret survives');
  assert.ok(detail.includes('token=[REDACTED]'));
});

test('O2: cappedDetail and the shared redactAndCapLog agree on the strict cap contract', () => {
  const err = longError(2000);
  for (const cap of [50, 200, 800]) {
    assert.ok(cappedDetail(err, cap).length <= cap, `cappedDetail cap=${cap}`);
    assert.ok(redactAndCapLog(err, cap).length <= cap, `redactAndCapLog cap=${cap}`);
  }
});

// Regression anchors: the rest of the log-hygiene contract is unchanged.
test('O2 anchor: redactSensitive still redacts bearer/pairs/userinfo/query and shouldLogFailure throttles', () => {
  assert.equal(redactSensitive('Bearer abc.def-123'), 'Bearer [REDACTED]');
  assert.equal(redactSensitive('token=abc123'), 'token=[REDACTED]');
  assert.equal(redactSensitive('https://user:pw@ha.example/api'), 'https://[REDACTED]@ha.example/api');
  assert.equal(redactSensitive('https://ha.example/api?token=abc'), 'https://ha.example/api?[REDACTED]');
  assert.equal(shouldLogFailure(1), true);
  assert.equal(shouldLogFailure(2), false);
  assert.equal(shouldLogFailure(10), true);
  assert.equal(shouldLogFailure(20), true);
  assert.equal(shouldLogFailure(11), false);
});
