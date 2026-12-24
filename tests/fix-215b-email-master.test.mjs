// 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：reporter 生产 SDK logger 与本地日志漏斗统一只走
// 213-M 共享脱敏母版；207-A 的本地残余邮箱兜底已归并移除，不得再误伤 icon@2x.webp / semver。
import assert from 'node:assert/strict';
import test from 'node:test';
import { cappedDetail, createSdkLogger, errorDetail, formatSdkLog, redactSensitive } from '../server/log-hygiene.ts';
import { createSanitizedSdkLogger } from '../server/local-daemon-connection.ts';

const EMAIL_TOKENS = ['alice', 'example', '@example', 'alice@'];

function assertNoEmailFragment(text, label) {
  for (const token of EMAIL_TOKENS) {
    assert.ok(!String(text).toLowerCase().includes(token), `${label}: leaked "${token}" -> ${text}`);
  }
}

function prefixOf(length) {
  return 'delivery detail '.repeat(60).slice(0, length);
}

// production daemon.ts configuration after 215-B: shared sanitized logger capped at 200,
// minLevel info, single-line console.warn sink with no reporter-local residual regex.
function emitProductionWarn(err, msg) {
  const lines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const logger = createSanitizedSdkLogger({
      maxLength: 200,
      minLevel: 'info',
      sink: (line) => { console.warn(line); },
    });
    logger.warn({ err }, msg);
  } finally {
    console.warn = originalWarn;
  }
  return lines;
}

test('215-B reporter: production SDK logger masks SMTP rejected alice@example.com. across the 0–220 prefix scan at the 200-char cap', () => {
  for (let length = 0; length <= 220; length += 1) {
    const lines = emitProductionWarn(new Error(`${prefixOf(length)}SMTP rejected alice@example.com.`), 'notify');
    assert.equal(lines.length, 1, `prefix=${length}: exactly one emitted line`);
    const line = lines[0];
    assert.ok(line.startsWith('[sdk:warn] notify '), `prefix=${length}: SDK prefix kept: ${line}`);
    assert.ok(!line.includes('\n'), `prefix=${length}: single line`);
    assert.ok(line.length <= 200, `prefix=${length}: length ${line.length} exceeds 200`);
    assertNoEmailFragment(line, `production SDK logger prefix=${length}`);
    if (length <= 100) {
      assert.ok(line.includes('SMTP rejected [邮箱已隐藏].'), `prefix=${length}: complete redacted reason/placeholder expected: ${line}`);
    }
  }
  const minimal = emitProductionWarn(new Error('SMTP rejected alice@example.com.'), 'notify');
  assert.equal(minimal.length, 1);
  assert.ok(minimal[0].includes('SMTP rejected [邮箱已隐藏].'), `minimal Z1 sample is masked with punctuation preserved: ${minimal[0]}`);
});

test('215-B reporter: local log-hygiene funnels mask sentence-final addresses at tight/far caps with no local fallback', () => {
  const cases = [
    'SMTP rejected alice@example.com.',
    'mail alice@example.com. and bob@example.com.',
    'contact alice@example.com-',
    '**alice@example.com.**',
  ];
  for (const input of cases) {
    for (const [label, out] of [
      ['redactSensitive', redactSensitive(input)],
      ['redactSensitive(Error)', redactSensitive(new Error(input))],
      ['errorDetail', errorDetail(new Error(input))],
      ['cappedDetail', cappedDetail(new Error(input), 200)],
      ['formatSdkLog', formatSdkLog(new Error(input), 'notify', 200)],
    ]) {
      assertNoEmailFragment(out, `${label} ${input}`);
      assert.ok(out.includes('[邮箱已隐藏]'), `${label} keeps the placeholder for ${input}: ${out}`);
    }
  }
  for (const cap of [40, 80, 120, 200]) {
    for (const message of ['SMTP rejected alice@example.com.', `${prefixOf(120)}SMTP rejected alice@example.com.`]) {
      const out = cappedDetail(new Error(message), cap);
      assert.ok(out.length <= cap, `cap=${cap}: length ${out.length}`);
      assertNoEmailFragment(out, `cappedDetail cap=${cap}`);
    }
  }
  const lines = [];
  const logger = createSdkLogger({ emit: (line) => lines.push(line) });
  logger.error({ err: new Error('SMTP rejected alice@example.com.') }, 'notify bob@example.com');
  assert.equal(lines.length, 1);
  assertNoEmailFragment(lines[0], 'createSdkLogger');
  assert.ok(lines[0].length <= 200);
  assert.ok(lines[0].includes('[邮箱已隐藏]'));
});

test('215-B reporter: shared redaction keeps icon@2x.webp and left-pad@1.3.0-rc readable (no local over-masking)', () => {
  for (const input of [
    'Cannot decode icon@2x.webp',
    'Cannot resolve package left-pad@1.3.0-rc from registry',
    'see icon@2x.webp and left-pad@1.3.0-rc',
  ]) {
    assert.equal(redactSensitive(input), input, `redactSensitive keeps ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${input}`, `cappedDetail keeps ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200).endsWith(input), true, `formatSdkLog keeps ${input}`);
  }
});
