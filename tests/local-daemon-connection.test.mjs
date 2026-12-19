// Regression tests for the shared local-daemon-connection module (dispatch 27).
// Covers: multi-listen comma-split, pid.listen null fallback + readiness wait,
// non-loopback rejection, owner IPC priority, credential read and retry logging.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DaemonNotReadyError,
  NoLocalAddressError,
  assertResolutionReady,
  connectWithReadinessRetry,
  readLocalCredentialText,
  resolveLocalDaemonCandidates,
  strictOwnerValidator,
} from "../server/local-daemon-connection.ts";

async function makeHome(t) {
  const dir = await mkdtemp(join(tmpdir(), "reporter-conn-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const writePid = (home, obj) => writeFile(join(home, "paseo.pid"), JSON.stringify(obj), "utf8");
const writeConfig = (home, listen) =>
  writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen } }), "utf8");

test("multi-listen pid.listen is comma-split into ordered loopback candidates", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: "127.0.0.1:6767,127.0.0.1:6768" });
  const r = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  assert.equal(r.readiness, "ready");
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
  assert.deepEqual(r.candidates, ["127.0.0.1:6767", "127.0.0.1:6768"]);
});

test("wildcard binds map to loopback (0.0.0.0 and [::])", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: "0.0.0.0:6768" });
  assert.equal(resolveLocalDaemonCandidates(home).fallbackListen, "127.0.0.1:6768");
  await writePid(home, { listen: "[::]:6768" });
  assert.equal(resolveLocalDaemonCandidates(home).fallbackListen, "[::1]:6768");
});

test("pid.listen null during restart falls back to config multi-listen (cage scenario)", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: null });
  await writeConfig(home, "127.0.0.1:6767,127.0.0.1:6768");
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "ready");
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
  assert.deepEqual(r.candidates, ["127.0.0.1:6767", "127.0.0.1:6768"]);
});

test("pid.listen null with no config is not-ready (wait for daemon), not a config error", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: null });
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "not-ready");
  assert.equal(r.fallbackListen, null);
  assert.throws(() => assertResolutionReady(r), DaemonNotReadyError);
});

test("missing pid and config default to 127.0.0.1:6767 and are ready", async (t) => {
  const home = await makeHome(t);
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "ready");
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
});

test("non-loopback listen is rejected as no-address (never dialed)", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { listen: "192.168.1.5:6767" });
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "no-address");
  assert.equal(r.fallbackListen, null);
  assert.deepEqual(r.candidates, []);
  assert.throws(() => assertResolutionReady(r), NoLocalAddressError);
});

test("remote config listen without pid still fails closed as no-address", async (t) => {
  const home = await makeHome(t);
  await writeConfig(home, "10.0.0.2:6767");
  const r = resolveLocalDaemonCandidates(home);
  assert.equal(r.readiness, "no-address");
  assert.throws(() => assertResolutionReady(r), /loopback/);
});

test("owner IPC takes priority over loopback listen (strict validator)", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { ownerEndpoint: "\\\\.\\pipe\\paseo-owner-0123abcd", listen: "127.0.0.1:6767" });
  const r = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  assert.equal(r.readiness, "ready");
  assert.ok(r.owner);
  assert.equal(r.owner.address, "\\\\.\\pipe\\paseo-owner-0123abcd");
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
});

test("a non-local ownerEndpoint is never dialed; the loopback track answers", async (t) => {
  const home = await makeHome(t);
  await writePid(home, { ownerEndpoint: "\\\\other-host\\pipe\\paseo", listen: "127.0.0.1:6767" });
  const r = resolveLocalDaemonCandidates(home, strictOwnerValidator);
  assert.equal(r.owner, null);
  assert.equal(r.fallbackListen, "127.0.0.1:6767");
});

test("credential read tolerates missing/empty files and trims whitespace", async (t) => {
  const home = await makeHome(t);
  assert.equal(readLocalCredentialText(home, "local-credential"), null);
  await writeFile(join(home, "local-credential"), "  token-value  \n", "utf8");
  assert.equal(readLocalCredentialText(home, "local-credential"), "token-value");
  await writeFile(join(home, "local-credential"), "", "utf8");
  assert.equal(readLocalCredentialText(home, "local-credential"), null);
});

test("retry harness: one short line per retry, one connected line on success", async () => {
  const lines = [];
  const log = { info: (l) => lines.push(["info", l]), warn: (l) => lines.push(["warn", l]) };
  let calls = 0;
  const result = await connectWithReadinessRetry({
    label: "test",
    log,
    delaysMs: [1, 1],
    sleep: async () => {},
    attempt: async () => {
      calls += 1;
      if (calls < 3) throw new DaemonNotReadyError();
      return "ok";
    },
  });
  assert.equal(result, "ok");
  assert.equal(calls, 3);
  const warns = lines.filter((l) => l[0] === "warn");
  assert.equal(warns.length, 2, "one short retry line per retry");
  assert.ok(warns.every((l) => !l[1].includes("\n    at ")), "retry lines carry no stack");
  const infos = lines.filter((l) => l[0] === "info");
  assert.equal(infos.length, 1);
  assert.match(infos[0][1], /connected to local daemon/);
});

test("retry harness: permanent NoLocalAddressError gives up immediately with full error", async () => {
  const lines = [];
  const log = { info: (l) => lines.push(["info", l]), warn: (l) => lines.push(["warn", l]) };
  let calls = 0;
  await assert.rejects(
    connectWithReadinessRetry({
      label: "test",
      log,
      delaysMs: [1, 1],
      sleep: async () => {},
      attempt: async () => {
        calls += 1;
        throw new NoLocalAddressError();
      },
    }),
    NoLocalAddressError,
  );
  assert.equal(calls, 1, "permanent error is not retried");
  const warns = lines.filter((l) => l[0] === "warn");
  assert.equal(warns.length, 1, "only the final failure logs");
});