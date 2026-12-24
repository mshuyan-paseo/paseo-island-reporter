// O2 (dispatch 137-D, audit-136-z1 §O2): cappedDetail must count the truncation
// marker WITHIN the cap, so the result is STRICTLY <= cap characters — the same
// G1-14 capText parity the shared server/local-daemon-connection.ts redactAndCapLog
// already guarantees. The former slice-then-append form produced cap+1 chars.
// Redaction still runs BEFORE capping, so no partial secret survives the boundary.
import assert from 'node:assert/strict';
import test from 'node:test';
import { cappedDetail, createSdkLogger, errorDetail, formatSdkLog, redactSensitive, shouldLogFailure } from '../server/log-hygiene.ts';
import { createSanitizedSdkLogger, redactAndCapLog } from '../server/local-daemon-connection.ts';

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

// C-03 (dispatch 207-A / audit-205-a): ordinary emails are private text at every production log
// exit. The shared template logger used by daemon.ts and the reporter-local log-hygiene funnel
// must both mask a normal alice@example.com address in errors, structured objects and messages.
const ORDINARY_EMAIL = 'alice@example.com';

function assertNoOrdinaryEmail(text, label) {
  assert.equal(typeof text, 'string', `${label}: expected string`);
  assert.ok(!text.includes(ORDINARY_EMAIL), `${label}: leaked ordinary email in ${text}`);
  assert.ok(!text.includes('alice'), `${label}: leaked local part in ${text}`);
  assert.ok(!text.includes('example.com'), `${label}: leaked email domain in ${text}`);
  assert.ok(text.includes('[邮箱已隐藏]'), `${label}: expected masked email placeholder in ${text}`);
}

test('C-03/EMAIL1: log-hygiene exports and createSdkLogger mask ordinary alice@example.com at every exit', () => {
  const err = new Error(`delivery to ${ORDINARY_EMAIL} failed`);
  err.cause = new Error(`smtp rejected ${ORDINARY_EMAIL}`);
  assertNoOrdinaryEmail(redactSensitive(`contact ${ORDINARY_EMAIL}`), 'redactSensitive(string)');
  assertNoOrdinaryEmail(redactSensitive(err), 'redactSensitive(Error)');
  assertNoOrdinaryEmail(errorDetail(err), 'errorDetail(Error)');
  assertNoOrdinaryEmail(cappedDetail(err, 500), 'cappedDetail(Error)');
  assertNoOrdinaryEmail(formatSdkLog({ err, recipient: ORDINARY_EMAIL }, `notify ${ORDINARY_EMAIL}`), 'formatSdkLog');

  const lines = [];
  const logger = createSdkLogger({ emit: (line) => lines.push(line) });
  logger.debug({ recipient: ORDINARY_EMAIL }, `debug ${ORDINARY_EMAIL}`);
  logger.info({ err, recipient: ORDINARY_EMAIL }, `notify ${ORDINARY_EMAIL}`);
  logger.warn({ err, email: ORDINARY_EMAIL }, `warn ${ORDINARY_EMAIL}`);
  logger.error({ err, recipient: ORDINARY_EMAIL }, `notify ${ORDINARY_EMAIL}`);
  assert.equal(lines.length, 3, 'debug stays no-op; info/warn/error each emit their first occurrence');
  assert.equal(lines[0], lines[2], 'the same info/error message keys keep ordering and redaction');
  for (const [index, line] of lines.entries()) {
    assertNoOrdinaryEmail(line, `createSdkLogger line ${index + 1}`);
    assert.ok(line.length <= 200, `createSdkLogger line ${index + 1} stays capped: ${line.length}`);
    assert.ok(!/\n\s+at\s/.test(line), `createSdkLogger line ${index + 1} carries no raw stack`);
  }
});

test('C-03/EMAIL2: shared createSanitizedSdkLogger masks ordinary alice@example.com in Error, object and msg without raw stacks', () => {
  const lines = [];
  const logger = createSanitizedSdkLogger({
    maxLength: 200,
    minLevel: 'info',
    sink: (line, level) => { lines.push({ line, level }); },
  });
  const cause = new Error(`smtp rejected ${ORDINARY_EMAIL}`);
  const err = new Error(`delivery to ${ORDINARY_EMAIL} failed`, { cause });
  logger.debug({ recipient: ORDINARY_EMAIL }, `debug ${ORDINARY_EMAIL}`);
  logger.info({ err, recipient: ORDINARY_EMAIL }, `notify ${ORDINARY_EMAIL}`);
  logger.warn(err, `warn ${ORDINARY_EMAIL}`);
  logger.error({ err, nested: { email: ORDINARY_EMAIL } }, `error ${ORDINARY_EMAIL}`);
  assert.deepEqual(lines.map((entry) => entry.level), ['info', 'warn', 'error'], 'debug is filtered by minLevel=info like the legacy funnel');
  for (const [index, entry] of lines.entries()) {
    assertNoOrdinaryEmail(entry.line, `createSanitizedSdkLogger line ${index + 1}`);
    assert.ok(entry.line.length <= 200, `createSanitizedSdkLogger line ${index + 1} stays capped: ${entry.line.length}`);
    assert.ok(!entry.line.includes('\n'), `createSanitizedSdkLogger line ${index + 1} is one line`);
    assert.ok(!/\bat\s+file:|\bat\s+node:/.test(entry.line), `createSanitizedSdkLogger line ${index + 1} carries no stack frames`);
  }
  // The default sink is also sanitized (no raw Error path): capture it through a custom sink-free instance.
  const defaultLines = [];
  const originalConsole = { error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  try {
    for (const level of ['error', 'warn', 'info', 'debug']) console[level] = (...args) => defaultLines.push(...args);
    const defaultLogger = createSanitizedSdkLogger({ maxLength: 200, minLevel: 'info' });
    defaultLogger.error({ err, recipient: ORDINARY_EMAIL }, `notify ${ORDINARY_EMAIL}`);
    defaultLogger.warn(`delivery ${ORDINARY_EMAIL}`);
    defaultLogger.info({ email: ORDINARY_EMAIL }, 'status');
  } finally {
    console.error = originalConsole.error;
    console.warn = originalConsole.warn;
    console.info = originalConsole.info;
    console.debug = originalConsole.debug;
  }
  assert.equal(defaultLines.length, 3, 'default sink emits exactly one sanitized line per accepted call');
  for (const [index, line] of defaultLines.entries()) assertNoOrdinaryEmail(line, `createSanitizedSdkLogger default sink line ${index + 1}`);
});

test('C-03/EMAIL4: sentence-final alice@example.com. and plain bob@example.com are masked by the shared 213-M master at every reporter exit', () => {
  // Dispatch 215-B: the former reporter-local residual-email fallback is retired, so these exits
  // rely solely on shared/private-text-redaction.ts. 229-1 U1: ASCII "." is not a closed-set
  // delimiter and is swallowed with the address span (privacy assertions unchanged below).
  const cases = [
    'mail alice@example.com.',
    'bob@example.com',
    'mail alice@example.com. and bob@example.com.',
    'cc alice@example.com., bob@example.com; ping alice@example.com!',
  ];
  for (const input of cases) {
    for (const [label, out] of [
      ['redactSensitive', redactSensitive(input)],
      ['redactSensitive(Error)', redactSensitive(new Error(input))],
      ['errorDetail', errorDetail(new Error(input))],
      ['cappedDetail', cappedDetail(new Error(input), 200)],
      ['formatSdkLog', formatSdkLog(new Error(input), 'SDK notice')],
    ]) {
      assert.ok(!out.includes('alice') && !out.includes('bob'), `${label}: local part leaked for [${input}] -> ${out}`);
      assert.ok(!out.includes('example.com'), `${label}: email domain leaked for [${input}] -> ${out}`);
      assert.ok(out.includes('[邮箱已隐藏]'), `${label}: expected masked placeholder for [${input}] -> ${out}`);
    }
    assert.equal(redactSensitive(redactSensitive(input)), redactSensitive(input), 'shared redaction is idempotent');
  }
  assert.equal(redactSensitive('mail alice@example.com.'), 'mail [邮箱已隐藏]', 'ASCII sentence period is swallowed with the masked address');
  assert.equal(redactSensitive('bob@example.com'), '[邮箱已隐藏]');
  assert.equal(redactSensitive('[邮箱已隐藏]'), '[邮箱已隐藏]', 'already-masked placeholder stays idempotent');
  assert.equal(redactSensitive('plain text without address'), 'plain text without address');
  // Tight caps: the sentence-final address must be masked before capping; even when the masked
  // position falls beyond the cap, no partial local part/domain may survive.
  for (const cap of [40, 80, 120]) {
    const tight = cappedDetail(new Error('mail alice@example.com.'), cap);
    assert.ok(tight.length <= cap, `tight cap ${cap} honoured`);
    assert.ok(!tight.includes('alice') && !tight.includes('example.com') && !tight.includes('alice@'), `tight cap ${cap} leaked partial email: ${tight}`);
  }
  const farEmail = cappedDetail(new Error('long prefix '.repeat(20) + 'mail alice@example.com.'), 200);
  assert.ok(farEmail.length <= 200);
  assert.ok(!farEmail.includes('alice') && !farEmail.includes('example.com') && !farEmail.includes('alice@'), `far sentence-final email leaked: ${farEmail}`);

  // Reporter-local SDK logger: residual punctuation in both Error message and msg.
  const oldLines = [];
  const oldLogger = createSdkLogger({ emit: (line) => oldLines.push(line) });
  oldLogger.error({ err: new Error('SMTP rejected alice@example.com.') }, 'notify bob@example.com');
  assert.equal(oldLines.length, 1);
  assert.ok(!oldLines[0].includes('alice') && !oldLines[0].includes('bob') && !oldLines[0].includes('example.com'), `createSdkLogger leaked sentence-final email: ${oldLines[0]}`);

  // Shared template logger with the exact daemon.ts production options (maxLength 200, minLevel
  // info, single-line sink) and no local residual-email guard.
  const templateLines = [];
  const templateLogger = createSanitizedSdkLogger({
    maxLength: 200,
    minLevel: 'info',
    sink: (line) => { templateLines.push(line); },
  });
  templateLogger.warn({ err: new Error('SMTP rejected alice@example.com.') }, 'notify bob@example.com');
  templateLogger.error('delivery to bob@example.com. failed');
  assert.equal(templateLines.length, 2);
  for (const line of templateLines) {
    assert.ok(!line.includes('alice') && !line.includes('bob') && !line.includes('example.com'), `shared template sink leaked sentence-final email: ${line}`);
    assert.ok(line.includes('[邮箱已隐藏]'));
    assert.ok(line.length <= 200, `shared template sink stays capped: ${line.length}`);
  }
});
