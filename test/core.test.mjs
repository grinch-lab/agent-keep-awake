import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE = path.join(ROOT, "core.mjs");
const NO_AWAKE = path.join(os.tmpdir(), "keep-awake-test-no-such-awake.exe");

function makeEnv(t, extra = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "keep-awake-test-"));
  const stateDir = path.join(base, "state");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return {
    base,
    stateDir,
    dataDir,
    env: {
      ...process.env,
      KEEP_AWAKE_STATE_DIR: stateDir,
      KEEP_AWAKE_DATA_DIR: dataDir,
      KEEP_AWAKE_AWAKE_EXE: NO_AWAKE,
      ...extra,
    },
  };
}

function runCore(env, args) {
  const res = spawnSync(process.execPath, [CORE, ...args], { env, encoding: "utf8", timeout: 15000 });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`core ${args.join(" ")} exited ${res.status}: ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout.trim());
}

function spawnDummy(t) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    try {
      process.kill(child.pid);
    } catch {
      /* already dead */
    }
  });
  return child;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

async function waitDead(pid, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

function seedOwnedState(stateDir, pid, expiresAt = Date.now() + 2 * 60 * 60 * 1000) {
  fs.writeFileSync(
    path.join(stateDir, "awake.json"),
    JSON.stringify({
      pid,
      exe: "dummy",
      startedAt: Date.now(),
      expiresAt,
      timeLimitSeconds: 7200,
      ownedBy: "keep-awake",
    }),
  );
}

test("acquire creates a lease; release stops the owned process and clears state", async (t) => {
  const { env, stateDir } = makeEnv(t);
  const dummy = spawnDummy(t);
  seedOwnedState(stateDir, dummy.pid);

  const acquired = runCore(env, ["acquire", "opencode", "session-1"]);
  assert.equal(acquired.ok, true);
  let status = runCore(env, ["status"]);
  assert.equal(status.leases.length, 1);
  assert.equal(status.leases[0].source, "opencode");
  assert.equal(status.leases[0].key, "session-1");
  assert.equal(status.awake.pid, dummy.pid);
  assert.equal(status.awake.alive, true);
  assert.equal(isAlive(dummy.pid), true);

  runCore(env, ["release", "opencode", "session-1"]);
  status = runCore(env, ["status"]);
  assert.equal(status.leases.length, 0);
  assert.equal(status.awake, null);
  assert.equal(await waitDead(dummy.pid), true);
});

test("acquire without PowerToys Awake still records a lease and does not crash", (t) => {
  const { env, stateDir } = makeEnv(t);
  const acquired = runCore(env, ["acquire", "claude", "session-x"]);
  assert.equal(acquired.ok, true);
  let status = runCore(env, ["status"]);
  assert.equal(status.leases.length, 1);
  assert.equal(status.awake, null);
  assert.equal(fs.existsSync(path.join(stateDir, "awake.json")), false);

  runCore(env, ["release", "claude", "session-x"]);
  status = runCore(env, ["status"]);
  assert.equal(status.leases.length, 0);
});

test("expired leases are removed and an owned process is stopped on reconcile", async (t) => {
  const { env, stateDir } = makeEnv(t, { KEEP_AWAKE_LEASE_MS: "250" });
  const dummy = spawnDummy(t);
  seedOwnedState(stateDir, dummy.pid);

  runCore(env, ["acquire", "opencode", "short"]);
  assert.equal(isAlive(dummy.pid), true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const status = runCore(env, ["reconcile"]);
  assert.equal(status.leases.length, 0);
  assert.equal(status.awake, null);
  assert.equal(await waitDead(dummy.pid), true);
});

test("sync replaces only its own source leases and keeps other sources intact", (t) => {
  const { env, stateDir } = makeEnv(t);
  const dummy = spawnDummy(t);
  seedOwnedState(stateDir, dummy.pid);

  runCore(env, ["acquire", "claude", "claude-1"]);
  runCore(env, ["acquire", "opencode-poll", "ses_A"]);
  runCore(env, ["sync", "opencode-poll", "ses_B", "ses_C"]);
  let status = runCore(env, ["status"]);
  const pollKeys = status.leases.filter((l) => l.source === "opencode-poll").map((l) => l.key).sort();
  assert.deepEqual(pollKeys, ["ses_B", "ses_C"]);
  assert.equal(status.leases.some((l) => l.source === "claude" && l.key === "claude-1"), true);

  runCore(env, ["release-source", "opencode-poll"]);
  status = runCore(env, ["status"]);
  assert.equal(status.leases.some((l) => l.source === "opencode-poll"), false);
  assert.equal(status.leases.some((l) => l.source === "claude"), true);
  assert.equal(isAlive(dummy.pid), true);
});

test("prune removes stale instance-prefixed leases but keeps active session suffixes", (t) => {
  const { env, stateDir } = makeEnv(t);
  const dummy = spawnDummy(t);
  seedOwnedState(stateDir, dummy.pid);

  runCore(env, ["acquire", "opencode", "aaaa1111:ses_active"]);
  runCore(env, ["acquire", "opencode", "bbbb2222:ses_stale"]);
  runCore(env, ["acquire", "opencode", "bbbb2222:ses_active"]);

  const pruned = runCore(env, ["prune", "opencode", "ses_active"]);
  assert.equal(pruned.removed, 1);
  const status = runCore(env, ["status"]);
  const keys = status.leases.filter((l) => l.source === "opencode").map((l) => l.key).sort();
  assert.deepEqual(keys, ["aaaa1111:ses_active", "bbbb2222:ses_active"]);
});

test("status reports lease TTL and awake process info", (t) => {
  const { env, stateDir } = makeEnv(t, { KEEP_AWAKE_RENEW_MARGIN_MS: "1000" });
  const dummy = spawnDummy(t);
  const expiry = Date.now() + 5000;
  seedOwnedState(stateDir, dummy.pid, expiry);

  runCore(env, ["acquire", "opencode", "ttl-test"]);
  const status = runCore(env, ["status"]);
  assert.equal(status.ok, true);
  assert.equal(status.leaseMs, 2 * 60 * 60 * 1000);
  assert.equal(status.leases[0].remainingSeconds > 7000, true);
  assert.equal(status.awake.alive, true);
  assert.equal(status.awake.remainingSeconds <= 5, true);
});

test("renewal stops the old owned process when its time limit is about to expire", async (t) => {
  const { env, stateDir } = makeEnv(t);
  const dummy = spawnDummy(t);
  seedOwnedState(stateDir, dummy.pid, Date.now() + 5 * 60 * 1000); // inside 15-minute renewal margin

  runCore(env, ["acquire", "opencode", "renew-test"]);
  assert.equal(await waitDead(dummy.pid), true);
  const status = runCore(env, ["status"]);
  assert.equal(status.leases.length, 1);
  assert.equal(status.awake, null); // replacement Awake cannot start because the test exe is intentionally missing
  const log = fs.readFileSync(path.join(env.KEEP_AWAKE_DATA_DIR, "keep-awake.log"), "utf8");
  assert.match(log, /renewing Awake lease/);
});
