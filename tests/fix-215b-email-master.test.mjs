// 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：reporter 生产 SDK logger 与本地日志漏斗统一只走
// 213-M 共享脱敏母版；229-1 起 ASCII "." "-" "*" 与右侧紧贴中文不属于固定闭集分隔符（随跨度吞并），
// 且 U2/P2 只放行精确包坐标，资源/倍率名按批准决定改遮。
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
      assert.ok(line.includes('SMTP rejected [邮箱已隐藏]'), `prefix=${length}: complete redacted reason/placeholder expected: ${line}`);
    }
  }
  const minimal = emitProductionWarn(new Error('SMTP rejected alice@example.com.'), 'notify');
  assert.equal(minimal.length, 1);
  assert.ok(minimal[0].includes('SMTP rejected [邮箱已隐藏]'), `minimal Z1 sample is masked with ASCII period swallowed: ${minimal[0]}`);
  assert.ok(!minimal[0].includes('SMTP rejected [邮箱已隐藏].'), 'old trailing-period expectation is gone');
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

test('215-B reporter (229-1 U2): asset multipliers are masked while exact P2 left-pad@1.3.0-rc stays readable', () => {
  for (const [input, expected] of [
    ['Cannot decode icon@2x.webp', 'Cannot decode [邮箱已隐藏]'],
    ['Cannot resolve package left-pad@1.3.0-rc from registry', 'Cannot resolve package left-pad@1.3.0-rc from registry'],
    ['see icon@2x.webp and left-pad@1.3.0-rc', 'see [邮箱已隐藏] and left-pad@1.3.0-rc'],
  ]) {
    assert.equal(redactSensitive(input), expected, `redactSensitive exact output for ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${expected}`, `cappedDetail exact output for ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200).endsWith(expected), true, `formatSdkLog exact suffix for ${input}`);
    if (expected.includes('[邮箱已隐藏]')) {
      assert.ok(!expected.includes('icon') && !expected.includes('@2x'), `U2 masks asset multiplier ${input}`);
    } else {
      assert.ok(!expected.includes('[邮箱已隐藏]'), `exact P2 coordinate remains unmasked ${input}`);
    }
  }
});

// 派单 218-B：217-M 母版根治连字符后缀 / IDN / atext 特殊字符 / 带引号 local-part
// 与 CJK TLD 尾词吞并；reporter 生产等价 SDK logger 与本地漏斗统一只经共享母版。
const EMAIL_CASES_218B = [
  ['SMTP rejected alice@example.com-please', 'SMTP rejected [邮箱已隐藏]'],
  ['alice@example.中国', '[邮箱已隐藏]'],
  ['alice&bob@example.com', '[邮箱已隐藏]'],
  ['"alice ops"@example.com', '[邮箱已隐藏]'],
  ['联系 alice@例子.公司失败', '联系 [邮箱已隐藏]'],
];

test('218-B reporter: production SDK logger and local funnels mask hyphen-suffix, IDN, ampersand and quoted-local emails exactly', () => {
  for (const [input, expected] of EMAIL_CASES_218B) {
    assert.equal(redactSensitive(input), expected, `redactSensitive exact output for ${input}`);
    assert.equal(errorDetail(new Error(input)), `Error: ${expected}`, `errorDetail exact output for ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${expected}`, `cappedDetail exact output for ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200), `notify Error: ${expected}`, `formatSdkLog exact output for ${input}`);
    const lines = emitProductionWarn(new Error(input), 'notify');
    assert.equal(lines.length, 1, `production SDK logger emits exactly one line for ${input}`);
    const line = lines[0];
    assert.ok(line.startsWith('[sdk:warn] notify '), `production SDK logger keeps its prefix: ${line}`);
    assert.ok(line.length <= 200, `production SDK logger stays within the 200-char cap: ${line.length}`);
    assert.ok(line.includes(expected), `production SDK logger carries the exact redacted text for ${input}: ${line}`);
    assertNoEmailFragment(line, `production SDK logger ${input}`);
  }
  // 229-1 U1 category C4: leading Chinese reason stays; glued CJK suffix is swallowed.
  const cjkTail = redactSensitive('联系 alice@例子.公司失败');
  assert.equal(cjkTail, '联系 [邮箱已隐藏]', 'glued CJK suffix is swallowed with the address span');
  assert.ok(cjkTail.startsWith('联系 '), 'leading Chinese reason remains readable');
  assert.ok(!cjkTail.includes('失败'), 'old glued tail cannot survive');
  assert.equal(emitProductionWarn(new Error('联系 alice@例子.公司失败'), 'notify')[0].includes('联系 [邮箱已隐藏]'), true);
});

test('218-B reporter (229-1 U2): shared redaction, SDK funnels and logger mask asset multipliers; exact P2 stays readable', () => {
  const masks = ['[邮箱已隐藏]', '<REDACTED_EMAIL>', '[REDACTED]', '[redacted]'];
  for (const [input, expected] of [
    ['icon@2x.webp', '[邮箱已隐藏]'],
    ['Cannot decode icon@2x.webp', 'Cannot decode [邮箱已隐藏]'],
    ['left-pad@1.3.0-rc', 'left-pad@1.3.0-rc'],
    ['Cannot resolve package left-pad@1.3.0-rc from registry', 'Cannot resolve package left-pad@1.3.0-rc from registry'],
  ]) {
    assert.equal(redactSensitive(input), expected, `redactSensitive exact output for ${input}`);
    assert.equal(errorDetail(new Error(input)), `Error: ${expected}`, `errorDetail exact output for ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${expected}`, `cappedDetail exact output for ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200), `notify Error: ${expected}`, `formatSdkLog exact output for ${input}`);
    const lines = emitProductionWarn(new Error(input), 'notify');
    assert.equal(lines.length, 1, `production SDK logger emits exactly one line for ${input}`);
    assert.ok(lines[0].includes(expected), `production SDK logger carries ${expected}: ${lines[0]}`);
    if (expected.includes('[邮箱已隐藏]')) {
      assert.ok(!expected.includes(input) && !lines[0].includes('icon@2x') && !lines[0].includes('@2x.'), `U2 masks asset multiplier ${input}`);
    } else {
      for (const mask of masks) assert.ok(!lines[0].includes(mask), `production SDK logger no mask ${mask} for ${input}: ${lines[0]}`);
    }
  }
});

// 派单 220-B 阶段二（220-M 定稿母版）：引号内含 @ 本地部、RFC 域字面量、新增已委派中文 TLD 尾词、
// 真实 .mov TLD 与 @2x 资源乘数区分；reporter 生产等价 SDK logger 与本地漏斗只经共享母版并精确幂等。
const EMAIL_CASES_220M = [
  ['"alice@example.com"@example.org', '[邮箱已隐藏]'],
  ['user@[192.168.1.1]', '[邮箱已隐藏]'],
  ['alice@example.网站优化', '[邮箱已隐藏]'],
  ['alice@example.mov', '[邮箱已隐藏]'],
];
const productionSdkLine220M = (expected) => `[sdk:warn] notify {"err":{"name":"Error","message":${JSON.stringify(expected)}}}`;

test('220-M reporter: production SDK logger and local funnels mask quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD exactly and idempotently', () => {
  for (const [input, expected] of EMAIL_CASES_220M) {
    assert.equal(redactSensitive(input), expected, `220-M redactSensitive exact output for ${input}`);
    assert.equal(errorDetail(new Error(input)), `Error: ${expected}`, `220-M errorDetail exact output for ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${expected}`, `220-M cappedDetail exact output for ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200), `notify Error: ${expected}`, `220-M formatSdkLog exact output for ${input}`);
    const lines = emitProductionWarn(new Error(input), 'notify');
    assert.deepEqual(lines, [productionSdkLine220M(expected)], `220-M production SDK logger exact single line for ${input}`);
    assert.equal(redactSensitive(expected), expected, `220-M redactSensitive idempotent for ${input}`);
    assert.equal(errorDetail(new Error(expected)), `Error: ${expected}`, `220-M errorDetail idempotent for ${input}`);
    assert.equal(cappedDetail(new Error(expected), 200), `Error: ${expected}`, `220-M cappedDetail idempotent for ${input}`);
    assert.equal(formatSdkLog(new Error(expected), 'notify', 200), `notify Error: ${expected}`, `220-M formatSdkLog idempotent for ${input}`);
    assert.deepEqual(emitProductionWarn(new Error(expected), 'notify'), lines, `220-M production SDK logger idempotent for ${input}`);
  }
  // 229-1 U1 category C4: glued tail after the old CJK TLD exception is swallowed.
  assert.equal(redactSensitive('alice@example.网站优化'), '[邮箱已隐藏]');
  assert.ok(!redactSensitive('alice@example.网站优化').includes('优化'));
});

test('220-M reporter (229-1 U2): clip@2x.mov resource multiplier is masked and idempotent through shared redaction, SDK funnels and production logger', () => {
  const asset = 'clip@2x.mov';
  const masked = '[邮箱已隐藏]';
  assert.equal(redactSensitive(asset), masked, '229-1 U2 masks clip@2x.mov through redactSensitive');
  assert.equal(errorDetail(new Error(asset)), `Error: ${masked}`, '229-1 U2 masks clip@2x.mov through errorDetail');
  assert.equal(cappedDetail(new Error(asset), 200), `Error: ${masked}`, '229-1 U2 masks clip@2x.mov through cappedDetail');
  assert.equal(formatSdkLog(new Error(asset), 'notify', 200), `notify Error: ${masked}`, '229-1 U2 masks clip@2x.mov through formatSdkLog');
  const lines = emitProductionWarn(new Error(asset), 'notify');
  assert.deepEqual(lines, [productionSdkLine220M(masked)], '229-1 U2 masks clip@2x.mov through production SDK logger');
  assert.equal(redactSensitive(masked), masked, 'redactSensitive idempotent on masked clip');
  assert.equal(errorDetail(new Error(masked)), `Error: ${masked}`, 'errorDetail idempotent on masked clip');
  assert.equal(cappedDetail(new Error(masked), 200), `Error: ${masked}`, 'cappedDetail idempotent on masked clip');
  assert.equal(formatSdkLog(new Error(masked), 'notify', 200), `notify Error: ${masked}`, 'formatSdkLog idempotent on masked clip');
  assert.deepEqual(emitProductionWarn(new Error(masked), 'notify'), lines, 'production SDK logger idempotent on masked clip');
  assert.ok(lines[0].includes('[邮箱已隐藏]'), 'U2 masks clip@2x.mov as non-P2 asset');
  for (const leak of ['clip', '@2x', 'mov']) assert.ok(!lines[0].includes(leak), `clip asset fragment leaked: ${leak}`);
});

// 派单 224-M（共享母版邮箱脱敏默认遮蔽 + 三类整域名例外）：混写变音符 IDN、版本前缀真实 TLD、
// 预发布词表外的真实 TLD、com1 类数字尾标签一律整封遮蔽；完整版本、资源扩展名、数字密度资源名
// 与非邮箱令牌保持原样。reporter 生产等价 SDK logger 与本地漏斗只经共享母版并精确幂等。
const EMAIL_CASES_224M = [
  ['alice@example.vermögensberater', '[邮箱已隐藏]'],
  ['alice@example.vermögensberatung.', '[邮箱已隐藏]'],
  ['alice@v1.2.3-rc.example.com', '[邮箱已隐藏]'],
  ['SMTP rejected alice@v2.0.0-beta.example.com.', 'SMTP rejected [邮箱已隐藏]'],
  ['pkg@1.2.3-rc.dev', '[邮箱已隐藏]'],
  ['pkg@1.2.3-rc.next', '[邮箱已隐藏]'],
  ['alice@v1.2.3-rc.example.zip', '[邮箱已隐藏]'],
  ['alice@example.com1', '[邮箱已隐藏]'],
  ['SMTP rejected alice@example.com1.', 'SMTP rejected [邮箱已隐藏]'],
  ['contact alice@example.co1m now', 'contact [邮箱已隐藏] now'],
  ['contact alice@example.com2024年', 'contact [邮箱已隐藏]'],
  ['alice@example.com1-please', '[邮箱已隐藏]'],
];
const productionSdkLine224M = (expected) => `[sdk:warn] notify {"err":{"name":"Error","message":${JSON.stringify(expected)}}}`;

test('224-M reporter: production SDK logger and local funnels mask mixed IDN, version-prefixed real TLD and digit-suffix labels exactly and idempotently', () => {
  for (const [input, expected] of EMAIL_CASES_224M) {
    assert.equal(redactSensitive(input), expected, `224-M redactSensitive exact output for ${input}`);
    assert.equal(errorDetail(new Error(input)), `Error: ${expected}`, `224-M errorDetail exact output for ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${expected}`, `224-M cappedDetail exact output for ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200), `notify Error: ${expected}`, `224-M formatSdkLog exact output for ${input}`);
    const lines = emitProductionWarn(new Error(input), 'notify');
    assert.deepEqual(lines, [productionSdkLine224M(expected)], `224-M production SDK logger exact single line for ${input}`);
    assert.ok(!expected.includes(input), `224-M no raw address survives for ${input}: ${expected}`);
    assert.equal(redactSensitive(expected), expected, `224-M redactSensitive idempotent for ${input}`);
    assert.equal(errorDetail(new Error(expected)), `Error: ${expected}`, `224-M errorDetail idempotent for ${input}`);
    assert.equal(cappedDetail(new Error(expected), 200), `Error: ${expected}`, `224-M cappedDetail idempotent for ${input}`);
    assert.equal(formatSdkLog(new Error(expected), 'notify', 200), `notify Error: ${expected}`, `224-M formatSdkLog idempotent for ${input}`);
    assert.deepEqual(emitProductionWarn(new Error(expected), 'notify'), lines, `224-M production SDK logger idempotent for ${input}`);
  }
});

test('224-M reporter (229-1 U2): asset/non-P2 forms are masked; exact P2 versions and coordinates stay verbatim', () => {
  const masks = ['[邮箱已隐藏]', '<REDACTED_EMAIL>', '[REDACTED]', '[redacted]'];
  for (const input of [
    'report@example.docx',
    'photo@1.5x.png',
    'clip@2x.mov',
    'data@2x.map',
    'icon@example.woff2',
    'actions/checkout@v4.1.1',
    'alice@example.c',
    'alice@example.com1.2',
  ]) {
    const masked = '[邮箱已隐藏]';
    assert.equal(redactSensitive(input), masked, `224-M U2 redactSensitive masks ${input}`);
    assert.equal(errorDetail(new Error(input)), `Error: ${masked}`, `224-M U2 errorDetail masks ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${masked}`, `224-M U2 cappedDetail masks ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200), `notify Error: ${masked}`, `224-M U2 formatSdkLog masks ${input}`);
    const lines = emitProductionWarn(new Error(input), 'notify');
    assert.equal(lines.length, 1, `224-M U2 production SDK logger emits one line for ${input}`);
    assert.ok(lines[0].includes(masked) && !lines[0].includes(input) && !lines[0].includes(input.split('@')[0]), `224-M U2 masks ${input} with no prefix leak: ${lines[0]}`);
    assert.equal(redactSensitive(masked), masked, `224-M U2 idempotent on masked ${input}`);
    assert.deepEqual(emitProductionWarn(new Error(masked), 'notify'), lines, `224-M U2 production logger idempotent on ${input}`);
  }
  for (const input of [
    'pkg@2.0.0-beta.1',
    'pkg@1.3.0-rc',
    'pkg@1.2.3',
    'left-pad@1.3.0-rc',
  ]) {
    assert.equal(redactSensitive(input), input, `224-M redactSensitive keeps ${input}`);
    assert.equal(errorDetail(new Error(input)), `Error: ${input}`, `224-M errorDetail keeps ${input}`);
    assert.equal(cappedDetail(new Error(input), 200), `Error: ${input}`, `224-M cappedDetail keeps ${input}`);
    assert.equal(formatSdkLog(new Error(input), 'notify', 200), `notify Error: ${input}`, `224-M formatSdkLog keeps ${input}`);
    const lines = emitProductionWarn(new Error(input), 'notify');
    assert.equal(lines.length, 1, `224-M production SDK logger emits exactly one line for ${input}`);
    assert.ok(lines[0].includes(input), `224-M production SDK logger keeps ${input}: ${lines[0]}`);
    for (const mask of masks) {
      assert.ok(!lines[0].includes(mask), `224-M production SDK logger does not emit ${mask} for ${input}: ${lines[0]}`);
    }
    assert.equal(redactSensitive(input), input, `224-M redactSensitive idempotent on ${input}`);
    assert.deepEqual(emitProductionWarn(new Error(input), 'notify'), lines, `224-M production SDK logger idempotent on ${input}`);
  }
});
