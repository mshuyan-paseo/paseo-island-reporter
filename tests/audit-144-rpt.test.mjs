// 派单 144-A（RPT03/RPT04）：共享脱敏为唯一权威；SDK logger 注入脱敏+节流适配器。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cappedDetail, createSdkLogger, errorDetail, formatSdkLog, redactSensitive, shouldLogFailure } from '../server/log-hygiene.ts';
import { redactPrivateText } from '../shared/private-text-redaction.ts';

const { vectors } = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'path-redaction-vectors.json'), 'utf8'));

test('RPT04: 全部统一脱敏向量在 redactSensitive/errorDetail/cappedDetail 字符串与 Error 入参均不残留', () => {
  for (const v of vectors) {
    if (v.mustNotContain.length === 0) continue;
    if (v.options) {
      // Explicit-options vectors target the shared master's opt-in modes (e.g. 229-1 U5
      // declarative network redaction). RPT declares no network option, so its own funnels
      // intentionally remain default-off; exercise these vectors on the shared module directly.
      const out = redactPrivateText(v.input, v.options);
      for (const bad of v.mustNotContain) assert.ok(!out.includes(bad), `${v.id}: leaked [${bad}] in ${out}`);
      assert.equal(redactPrivateText(out, v.options), out, `${v.id}: explicit-options idempotence`);
      continue;
    }
    for (const out of [redactSensitive(v.input), redactSensitive(new Error(v.input)), errorDetail(v.input), errorDetail(new Error(v.input)), cappedDetail(v.input), cappedDetail(new Error(v.input))]) {
      for (const bad of v.mustNotContain) assert.ok(!out.includes(bad), `${v.id}: leaked [${bad}] in ${out}`);
    }
  }
});

test('RPT04: 全路径/凭据/邮箱三类哨兵在真实出口形态下均被隐藏，严格 cap 计入标记且幂等', () => {
  const secret = 'paseoSecret144aValue9012345678901234567890';
  const messages = [
    `Cannot open C:\\Users\\Sentinel User\\Private Dir\\secret.txt`,
    "Error: EACCES: permission denied, open 'C:\\Users\\O'Brien\\My Documents now\\report.pdf'",
    `unexpected failure at //server/share/private/file.txt token=${secret} mail sentinel.person@example.invalid`,
  ];
  for (const message of messages) {
    for (const err of [message, new Error(message)]) {
      for (const cap of [64, 128, 200, 500]) {
        for (const out of [redactSensitive(err), errorDetail(err), cappedDetail(err, cap)]) {
          assert.ok(!out.includes('Sentinel User') && !out.includes('Private Dir') && !out.includes('secret.txt'), `path leaked: ${out}`);
          assert.ok(!out.includes("O'Brien") && !out.includes('My Documents'), `apostrophe/space path leaked: ${out}`);
          assert.ok(!out.includes('//server/share') && !out.includes(secret) && !out.includes('sentinel.person@example.invalid'), `credential/email/UNC leaked: ${out}`);
        }
        const capped = cappedDetail(err, cap);
        assert.ok(capped.length <= cap, `cap ${cap} strict`);
        assert.equal(cappedDetail(capped, cap), capped, 'capped output is idempotent');
      }
    }
  }
  assert.equal(cappedDetail(new Error('failure '.repeat(200)), 0), '');
  assert.equal(cappedDetail(new Error('ECONNREFUSED retry route'), 200).includes('ECONNREFUSED'), true, 'failure reason retained');
});

test('RPT03: SDK logger 适配器把 Error/对象/消息全部经 cappedDetail 脱敏并按首条+每第10条节流', () => {
  const emitted = [];
  const logger = createSdkLogger({ emit: (line) => emitted.push(line), shouldLog: shouldLogFailure });
  const err = new Error(`Subscription failed opening C:\\Users\\Sentinel User\\Private Dir\\socket.txt with PASEO_TOKEN=${'tok'.repeat(20)} for sentinel.person@example.invalid`);
  err.code = 'ECONNREFUSED';
  logger.debug({ err }, 'Subscription failed');
  assert.equal(emitted.length, 0, 'debug stays no-op like SDK default');
  for (let i = 1; i <= 23; i += 1) logger.error({ err, endpoint: `C:\\Users\\O'Brien\\Private Dir\\daemon.sock` }, 'Subscription failed');
  assert.equal(emitted.length, 3, 'errors emitted only on streak 1, 10, 20');
  for (const line of emitted) {
    assert.ok(line.length <= 200, `strict <=200, got ${line.length}`);
    assert.ok(!line.includes('Sentinel User') && !line.includes('Private Dir') && !line.includes("O'Brien") && !line.includes('socket.txt') && !line.includes('daemon.sock'), `path leaked: ${line}`);
    assert.ok(!line.includes('toktottok') && !line.includes('sentinel.person@example.invalid'), `credential/email leaked: ${line}`);
    assert.ok(line.includes('Subscription failed') && line.includes('ECONNREFUSED'), `reason retained: ${line}`);
  }
  logger.warn({ err: new Error('retry /home/sentinel/private/app.lock') }, 'Reconnect scheduled');
  logger.warn({ err: new Error('retry again') }, 'Reconnect scheduled');
  assert.equal(emitted.length, 4, 'warn level has its own first+every10 throttle');
  assert.ok(!emitted[3].includes('/home/sentinel/private/app.lock') && emitted[3].includes('Reconnect scheduled'));
  logger.info({ info: 'C:\\Users\\Sentinel User\\Private Dir\\x.log' }, 'SDK info');
  assert.equal(emitted.length, 5);
  assert.ok(!emitted[4].includes('Sentinel User') && !emitted[4].includes('Private Dir'));
  const formatted = formatSdkLog({ err, nested: { path: 'D:\\Private Reports\\file name.txt' } }, 'sdk');
  assert.ok(!formatted.includes('Sentinel User') && !formatted.includes('Private Reports') && formatted.includes('ECONNREFUSED'));
  assert.equal(formatSdkLog('C:\\Users\\Sentinel User\\secret.txt').includes('Sentinel User'), false);
});
