// 派单 146-A（RPT 小返工）：SDK 日志节流按「级别 + 稳定消息键」计数，键表 LRU 有界。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as logHygiene from '../server/log-hygiene.ts';

const { createSdkLogger, SDK_LOGGER_MAX_KEYS, stableSdkMessageKey } = logHygiene;

function makeLogger(options = {}) {
  const lines = [];
  const logger = createSdkLogger({ emit: (line) => lines.push(line), ...options });
  return { logger, lines };
}

function errorWith(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

test('146-A/KEY1: 同级别 A 连报 3 次后 B 首次出现必须输出；不同消息键互不吞计数', () => {
  const { logger, lines } = makeLogger();
  for (let i = 1; i <= 3; i += 1) {
    logger.error({ err: errorWith(`C:\\Users\\Sentinel User\\run-${i}\\socket.txt timed out`) }, 'A');
  }
  assert.equal(lines.length, 1, 'A 首次输出，其余 2 次被自身计数节流');
  logger.error({ err: errorWith(`/home/sentinel/other-${Date.now()}.sock refused`) }, 'B');
  assert.equal(lines.length, 2, 'B 是独立消息键，首次必须输出，不能被 A 的计数吞掉');
  assert.ok(lines[0].includes('A'));
  assert.ok(lines[1].includes('B'));
  // 不同级别同一消息也各有计数：warn 首次出现必须输出。
  logger.warn({ err: errorWith('another path D:\\Private Reports\\x.txt') }, 'A');
  assert.equal(lines.length, 3, 'level 属于键的一部分');
});

test('146-A/KEY2: 同一消息 100 次只输出首次与每第 10 次；错误详情/path/编号变化不影响同一消息键', () => {
  const { logger, lines } = makeLogger();
  for (let i = 1; i <= 100; i += 1) {
    logger.error({ err: errorWith(`failed opening C:\\Users\\User Name\\dir-${i}\\file-${i}.txt code=${i}`) }, 'Subscription failed');
  }
  assert.equal(lines.length, 11, 'occurrences 1,10,20,...,100 => 11 lines');
  assert.ok(lines.every((line) => line.includes('Subscription failed')));
  assert.ok(lines.every((line) => !line.includes('User Name') && !line.includes('\\dir-')), 'lines remain redacted');
});

test('146-A/KEY3: 1000 个不同键时键表不超过上限（默认 64），每个新键首次仍输出；LRU 淘汰最久未用', () => {
  assert.equal(SDK_LOGGER_MAX_KEYS, 64);
  const { logger, lines } = makeLogger();
  assert.equal(typeof logger.trackedKeyCount, 'function', 'logger exposes bounded table size for diagnostics/tests');
  for (let i = 0; i < 1000; i += 1) logger.error({ err: errorWith(`payload at C:\\tmp\\${i}.txt`) }, `unique-message-${i}`);
  assert.equal(lines.length, 1000, '每个新键首次出现必须输出');
  assert.equal(logger.trackedKeyCount(), 64, '内部计数表严格不超过 64');
  assert.ok(logger.trackedKeyCount() <= SDK_LOGGER_MAX_KEYS);
});

test('146-A/KEY4: 上限淘汰按最久未用（触碰续命，淘汰后重新计数），可注入较小上限验证', () => {
  const { logger, lines } = makeLogger({ maxKeys: 2 });
  logger.error({ err: errorWith('x') }, 'K0'); // emit K0(#1)
  logger.error({ err: errorWith('x') }, 'K1'); // emit K1(#1)
  assert.equal(lines.length, 2);
  logger.error({ err: errorWith('y') }, 'K0'); // K0 #2 suppressed, but becomes most-recently-used
  assert.equal(lines.length, 2);
  logger.error({ err: errorWith('z') }, 'K2'); // evicts LRU K1, emits K2
  assert.equal(lines.length, 3);
  assert.equal(logger.trackedKeyCount(), 2);
  logger.error({ err: errorWith('a') }, 'K0'); // K0 #3 still retained/suppressed
  assert.equal(lines.length, 3, 'K0 was touched and must not be evicted by K2');
  logger.error({ err: errorWith('b') }, 'K1'); // K1 was evicted => fresh count #1 emits again
  assert.equal(lines.length, 4, 'evicted K1 re-enters as a new key and emits first occurrence');
  assert.equal(logger.trackedKeyCount(), 2, 'table bounded at custom maxKeys');
});

test('146-A/KEY5: 无 msg 时按错误名/错误码作稳定键，绝不把错误 message/path/时间/编号纳入键', () => {
  const { logger, lines } = makeLogger();
  logger.error({ err: errorWith('C:\\Users\\Alice\\dir-1\\a.txt at 2026-12-23T06:00:01Z req-101', { name: 'FetchError', code: 'ECONNRESET' }) });
  logger.error({ err: errorWith('/home/bob/dir-2/b.txt at 2026-12-24T09:30:59Z req-202', { name: 'FetchError', code: 'ECONNRESET' }) });
  assert.equal(lines.length, 1, 'same name+code is one stable key regardless of raw message/path/time/request id');
  logger.error({ err: errorWith('path C:\\x\\y.txt', { name: 'FetchError', code: 'ECONNREFUSED' }) });
  assert.equal(lines.length, 2, 'different error code => new key emits first');
  logger.error({ err: errorWith('path D:\\z\\w.txt', { name: 'TypeError', code: 'ERR_X' }) });
  assert.equal(lines.length, 3, 'different error name => new key emits first');
  assert.equal(typeof stableSdkMessageKey, 'function');
  const normalized = stableSdkMessageKey('retry failed path C:\\Users\\Alice\\Private Dir\\secret.txt at 2026-12-23T06:00:01Z id 550e8400-e29b-41d4-a716-446655440000 attempt 7');
  assert.ok(!normalized.includes('Alice') && !normalized.includes('Private Dir') && !normalized.includes('secret.txt'), `no path in key: ${normalized}`);
  assert.ok(!normalized.includes('2026-12-23') && !normalized.includes('06:00:01') && !normalized.includes('550e8400'), `no time/uuid in key: ${normalized}`);
  assert.ok(!/\d/.test(normalized), `no volatile numeric ids/durations in key: ${normalized}`);
  assert.equal(stableSdkMessageKey('Subscription failed'), stableSdkMessageKey('  Subscription   failed  '));
});
