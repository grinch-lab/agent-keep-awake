#!/usr/bin/env node
// Shared keep-awake core for OpenCode and Claude Code adapters (Windows + PowerToys Awake).
// Keeps leases per source/session, starts one time-limited PowerToys.Awake.exe while any lease is active,
// renews it before expiry, and releases it when the last lease is gone.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();

export const DATA_DIR = process.env.KEEP_AWAKE_DATA_DIR || path.join(HOME, ".local", "share", "keep-awake");
export const STATE_DIR = process.env.KEEP_AWAKE_STATE_DIR || path.join(HOME, ".local", "state", "keep-awake");
export const LOG_FILE = path.join(DATA_DIR, "keep-awake.log");

const LEASE_DIR = path.join(STATE_DIR, "leases");
const STATE_FILE = path.join(STATE_DIR, "awake.json");
const LOCK_FILE = path.join(STATE_DIR, "lock");

const numEnv = (name, fallback) => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const LEASE_MS = numEnv("KEEP_AWAKE_LEASE_MS", 2 * 60 * 60 * 1000); // 2 hours
export const RENEW_MARGIN_MS = numEnv("KEEP_AWAKE_RENEW_MARGIN_MS", 15 * 60 * 1000); // 15 minutes

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function log(message) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > 1_000_000) {
        try {
          fs.renameSync(LOG_FILE, LOG_FILE + ".1");
        } catch {
          /* ignore rotation errors */
        }
      }
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* logging must never break the core */
  }
}

const safeName = (value) => String(value).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
const leaseFileName = (source, key) => `${safeName(source)}__${safeName(key)}.json`;
const leasePath = (source, key) => path.join(LEASE_DIR, leaseFileName(source, key));

export function findAwakeExe() {
  // An explicit override is honored as-is (also lets tests point at a nonexistent path safely).
  if (process.env.KEEP_AWAKE_AWAKE_EXE) return process.env.KEEP_AWAKE_AWAKE_EXE;

  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    localAppData && path.join(localAppData, "PowerToys", "PowerToys.Awake.exe"),
    "C:\\Program Files\\PowerToys\\PowerToys.Awake.exe",
    "C:\\Program Files\\PowerToys\\modules\\Awake\\PowerToys.Awake.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function withLock(fn) {
  fs.mkdirSync(LEASE_DIR, { recursive: true });
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(LOCK_FILE, "wx");
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(LOCK_FILE);
        if (Date.now() - st.mtimeMs > 30_000) {
          try {
            fs.unlinkSync(LOCK_FILE);
          } catch {
            /* ignore */
          }
          continue;
        }
      } catch {
        /* lock disappeared between checks; retry */
      }
      if (Date.now() - started > 10_000) throw new Error("keep-awake lock timeout");
      sleepSync(50);
    }
  }

  try {
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    fd = null;
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(LOCK_FILE);
    } catch {
      /* ignore */
    }
  }
}

function readJsonFile(file) {
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

function readState() {
  try {
    const state = readJsonFile(STATE_FILE);
    if (!state || !Number.isInteger(state.pid) || state.pid <= 0) return null;
    return state;
  } catch {
    return null;
  }
}

function writeState(state) {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  try {
    fs.renameSync(tmp, STATE_FILE);
  } catch {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function clearState() {
  try {
    fs.unlinkSync(STATE_FILE);
  } catch {
    /* ignore */
  }
}

function loadLeases(now) {
  let names = [];
  try {
    names = fs.readdirSync(LEASE_DIR).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }

  const leases = [];
  for (const name of names) {
    const full = path.join(LEASE_DIR, name);
    let lease;
    try {
      lease = readJsonFile(full);
    } catch {
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      continue;
    }

    const valid =
      lease &&
      typeof lease.source === "string" &&
      typeof lease.key === "string" &&
      typeof lease.expiresAt === "number";

    if (!valid) {
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      continue;
    }

    if (lease.expiresAt <= now) {
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      log(`lease expired ${lease.source}:${lease.key}`);
      continue;
    }

    leases.push(lease);
  }
  return leases;
}

function stopOwned(state, reason) {
  if (!state || !state.pid) return;
  log(`stopping owned Awake pid ${state.pid} (${reason})`);
  try {
    process.kill(state.pid);
  } catch (err) {
    if (err && err.code !== "ESRCH") log(`failed to stop pid ${state.pid}: ${err.message}`);
  }
  for (let i = 0; i < 40 && isPidAlive(state.pid); i += 1) sleepSync(50);
  clearState();
}

function startAwake(expiryMs, now) {
  const exe = findAwakeExe();
  if (!exe) {
    log("PowerToys.Awake.exe not found; cannot hold awake");
    return null;
  }

  const seconds = Math.max(60, Math.ceil((expiryMs - now) / 1000));
  log(`starting Awake: ${exe} --display-on false --time-limit ${seconds}`);

  let child;
  let spawnError = null;
  try {
    child = spawn(exe, ["--display-on", "false", "--time-limit", String(seconds)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (err) => {
      spawnError = err;
      log(`spawn Awake error: ${err && err.message ? err.message : err}`);
    });
    child.unref();
  } catch (err) {
    log(`spawn Awake failed: ${err && err.message ? err.message : err}`);
    return null;
  }

  sleepSync(500);
  if (spawnError || !child.pid || !isPidAlive(child.pid)) {
    if (!spawnError) {
      log(`Awake exited immediately (pid ${child.pid}) — another PowerToys Awake instance may already be running`);
    }
    return null;
  }

  return {
    pid: child.pid,
    exe,
    startedAt: now,
    expiresAt: now + seconds * 1000,
    timeLimitSeconds: seconds,
    ownedBy: "keep-awake",
  };
}

function reconcileLocked(now) {
  const leases = loadLeases(now);
  let state = readState();

  if (state && !isPidAlive(state.pid)) {
    log(`owned Awake pid ${state.pid} is no longer running; clearing state`);
    clearState();
    state = null;
  }

  if (leases.length === 0) {
    if (state) stopOwned(state, "no active leases");
    return;
  }

  const maxExpiry = Math.max(...leases.map((lease) => lease.expiresAt));

  if (!state) {
    const started = startAwake(maxExpiry, now);
    if (started) writeState(started);
    return;
  }

  const remaining = state.expiresAt - now;
  if (remaining <= RENEW_MARGIN_MS && maxExpiry > state.expiresAt + 1000) {
    log(`renewing Awake lease (remaining ${Math.max(0, Math.round(remaining / 1000))}s)`);
    stopOwned(state, "renewal");
    const restarted = startAwake(maxExpiry, now);
    if (restarted) writeState(restarted);
    else clearState();
  }
}

export function acquire(source, key) {
  if (!source || !key) throw new Error("acquire requires source and key");
  return withLock(() => {
    const now = Date.now();
    loadLeases(now); // cleans expired leases
    const lease = { source, key, updatedAt: now, expiresAt: now + LEASE_MS };
    fs.writeFileSync(leasePath(source, key), JSON.stringify(lease));
    log(`lease acquire ${source}:${key} (ttl ${Math.round(LEASE_MS / 1000)}s)`);
    reconcileLocked(now);
    return { ok: true, source, key, expiresAt: lease.expiresAt };
  });
}

export function release(source, key) {
  if (!source || !key) throw new Error("release requires source and key");
  return withLock(() => {
    const now = Date.now();
    const file = leasePath(source, key);
    if (fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
      log(`lease release ${source}:${key}`);
    }
    reconcileLocked(now);
    return { ok: true, source, key };
  });
}

export function releaseSource(source) {
  if (!source) throw new Error("releaseSource requires source");
  return withLock(() => {
    const now = Date.now();
    const leases = loadLeases(now);
    const mine = leases.filter((lease) => lease.source === source);
    for (const lease of mine) {
      try {
        fs.unlinkSync(leasePath(lease.source, lease.key));
      } catch {
        /* ignore */
      }
    }
    if (mine.length) log(`release-source ${source}: released ${mine.length} lease(s)`);
    reconcileLocked(now);
    return { ok: true, source, released: mine.length };
  });
}

export function sync(source, keys) {
  if (!source) throw new Error("sync requires source");
  const wanted = [...new Set((keys || []).flat().filter((key) => typeof key === "string" && key.length > 0))];
  return withLock(() => {
    const now = Date.now();
    const leases = loadLeases(now);
    const before = leases.filter((lease) => lease.source === source).map((lease) => lease.key).sort();
    const after = [...wanted].sort();
    const changed = before.length !== after.length || before.some((key, i) => key !== after[i]);

    for (const lease of leases) {
      if (lease.source === source && !wanted.includes(lease.key)) {
        try {
          fs.unlinkSync(leasePath(lease.source, lease.key));
        } catch {
          /* ignore */
        }
      }
    }

    for (const key of wanted) {
      const lease = { source, key, updatedAt: now, expiresAt: now + LEASE_MS };
      fs.writeFileSync(leasePath(source, key), JSON.stringify(lease));
    }

    if (changed) log(`sync ${source}: [${before.join(",")}] -> [${after.join(",")}]`);
    reconcileLocked(now);
    return { ok: true, source, keys: after };
  });
}

export function pruneSourceExcept(source, allowedKeys) {
  if (!source) throw new Error("pruneSourceExcept requires source");
  return withLock(() => {
    const now = Date.now();
    const leases = loadLeases(now);
    const allow = new Set((allowedKeys || []).filter((key) => typeof key === "string" && key.length > 0));
    let removed = 0;
    for (const lease of leases) {
      if (lease.source !== source) continue;
      const normalized = lease.key.includes(":") ? lease.key.slice(lease.key.lastIndexOf(":") + 1) : lease.key;
      if (!allow.has(normalized)) {
        try {
          fs.unlinkSync(leasePath(lease.source, lease.key));
        } catch {
          /* ignore */
        }
        removed += 1;
        log(`prune stale lease ${lease.source}:${lease.key}`);
      }
    }
    reconcileLocked(now);
    return { ok: true, source, removed };
  });
}

export function reconcile() {
  return withLock(() => {
    reconcileLocked(Date.now());
    return getStatus();
  });
}

export function getStatus() {
  const now = Date.now();
  let leases = [];
  try {
    leases = fs
      .readdirSync(LEASE_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        try {
          return readJsonFile(path.join(LEASE_DIR, name));
        } catch {
          return null;
        }
      })
      .filter((lease) => lease && typeof lease.expiresAt === "number" && lease.expiresAt > now);
  } catch {
    leases = [];
  }

  const state = readState();
  const awake = state
    ? {
        ...state,
        alive: isPidAlive(state.pid),
        remainingSeconds: Math.max(0, Math.round((state.expiresAt - now) / 1000)),
      }
    : null;

  return {
    ok: true,
    now,
    leaseMs: LEASE_MS,
    renewMarginMs: RENEW_MARGIN_MS,
    stateDir: STATE_DIR,
    logFile: LOG_FILE,
    awakeExe: findAwakeExe(),
    leases: leases
      .map((lease) => ({
        source: lease.source,
        key: lease.key,
        expiresAt: lease.expiresAt,
        remainingSeconds: Math.max(0, Math.round((lease.expiresAt - now) / 1000)),
      }))
      .sort((a, b) => `${a.source}:${a.key}`.localeCompare(`${b.source}:${b.key}`)),
    awake,
  };
}

function runCli(argv) {
  const [command, ...rest] = argv;
  try {
    let result;
    switch (command) {
      case "acquire":
        result = acquire(rest[0], rest[1]);
        break;
      case "release":
        result = release(rest[0], rest[1]);
        break;
      case "release-source":
        result = releaseSource(rest[0]);
        break;
      case "sync":
        result = sync(rest[0], rest.slice(1));
        break;
      case "prune":
        result = pruneSourceExcept(rest[0], rest.slice(1));
        break;
      case "reconcile":
        result = reconcile();
        break;
      case "status":
        result = getStatus();
        break;
      default:
        console.error("Usage: core.mjs <status|reconcile|acquire <source> <key>|release <source> <key>|release-source <source>|sync <source> [keys...]|prune <source> [allowedKeys...]>");
        process.exitCode = 1;
        return;
    }
    console.log(JSON.stringify(result));
  } catch (err) {
    log(`cli error (${command}): ${err && err.stack ? err.stack : err}`);
    console.error(err && err.message ? err.message : String(err));
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) runCli(process.argv.slice(2));
