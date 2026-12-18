#!/usr/bin/env node
// External watchdog: independent from the OpenCode plugin.
// Polls public `opencode api get /api/session/active` and keeps an `opencode-poll` lease in sync.
// Also reconciles expired leases. Intended to run every minute via Windows Task Scheduler.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();
const APP_DIR = process.env.KEEP_AWAKE_APP_DIR || path.join(HOME, ".local", "share", "keep-awake");
const STATE_DIR = process.env.KEEP_AWAKE_STATE_DIR || path.join(HOME, ".local", "state", "keep-awake");
const CORE_PATH = path.join(APP_DIR, "core.mjs");
const INSTALL_JSON = path.join(APP_DIR, "install.json");
const LOG_FILE = path.join(APP_DIR, "watchdog.log");
const LAST_FILE = path.join(STATE_DIR, "watchdog.json");

function log(message) {
  try {
    fs.mkdirSync(APP_DIR, { recursive: true });
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > 1_000_000) {
        try {
          fs.renameSync(LOG_FILE, LOG_FILE + ".1");
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* ignore */
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  } catch {
    /* ignore */
  }
}

function resolveOpencodeCmd(install) {
  const candidates = [
    process.env.KEEP_AWAKE_OPENCODE_CMD,
    install && install.opencodeCmd,
    process.env.APPDATA && path.join(process.env.APPDATA, "npm", "opencode.cmd"),
    "opencode.cmd",
    "opencode",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "opencode.cmd" || candidate === "opencode") return candidate;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return "opencode.cmd";
}

function fetchActiveSessions(opencodeCmd) {
  const isWindows = process.platform === "win32";
  let result;
  const opencodeArgs = ["api", "get", "/api/session/active"];
  if (isWindows) {
    // .cmd shims need a shell on Windows; shell:true lets Node build the cmd.exe line safely.
    result = spawnSync(`"${opencodeCmd}" ${opencodeArgs.join(" ")}`, {
      shell: true,
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
  } else {
    result = spawnSync(opencodeCmd, opencodeArgs, {
      encoding: "utf8",
      timeout: 15000,
    });
  }

  if (result.error) throw new Error(`opencode api spawn failed: ${result.error.message}`);
  const stdout = (result.stdout || "").trim();
  if (result.status !== 0 && !stdout) {
    throw new Error(`opencode api exited ${result.status}: ${(result.stderr || "").trim().slice(0, 300)}`);
  }

  // stdout may contain a JSON object; tolerate occasional log lines before it.
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`unexpected opencode api output: ${stdout.slice(0, 300)}`);
  }
  const parsed = JSON.parse(stdout.slice(start, end + 1));
  const data = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : {};
  return Object.entries(data)
    .filter(([, value]) => value && value.type === "running")
    .map(([id]) => id);
}

async function main() {
  const install = readJson(INSTALL_JSON, {});
  const opencodeCmd = resolveOpencodeCmd(install);
  const core = await import(pathToFileURL(CORE_PATH).href);
  const last = readJson(LAST_FILE, { keys: null, errors: 0 });

  let keys = [];
  let error = null;
  try {
    keys = fetchActiveSessions(opencodeCmd);
  } catch (err) {
    error = err && err.message ? err.message : String(err);
    // Fail-safe: after OpenCode disappears we should not keep a poll lease alive.
    // Release poll leases on error, but never touch event-based `opencode` leases.
    keys = [];
  }

  // Clean up expired leases and make sure a stale owned Awake is not left behind.
  core.reconcile();
  // If OpenCode answered successfully, drop stale event-based leases left by a crashed/restarted server.
  if (!error) core.pruneSourceExcept("opencode", keys);
  // Sync the independent polling leases to what OpenCode reports as actually running.
  core.sync("opencode-poll", keys);

  const prevKeys = Array.isArray(last.keys) ? last.keys : [];
  const changed = prevKeys.length !== keys.length || prevKeys.some((k, i) => k !== keys[i]);
  if (changed) log(`active sessions: [${prevKeys.join(",")}] -> [${keys.join(",")}]${error ? ` (error: ${error})` : ""}`);
  else if (error && last.lastError !== error) log(`opencode api error: ${error}`);
  else if (!error && last.lastError) log("opencode api recovered");

  writeJson(LAST_FILE, {
    keys,
    lastError: error,
    checkedAt: Date.now(),
  });
}

main().catch((err) => {
  log(`watchdog fatal: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 0;
});
