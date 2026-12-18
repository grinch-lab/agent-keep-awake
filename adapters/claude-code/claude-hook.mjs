#!/usr/bin/env node
// Claude Code hook bridge: reads hook JSON from stdin, maps events to keep-awake leases.
// Usage: node claude-hook.mjs <acquire|release>
// Always exits 0 so a keep-awake problem can never block Claude Code.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const APP_DIR = process.env.KEEP_AWAKE_APP_DIR || path.join(os.homedir(), ".local", "share", "keep-awake");
const CORE_PATH = path.join(APP_DIR, "core.mjs");
const ERROR_LOG = path.join(APP_DIR, "claude-hook.log");
const SOURCE = "claude";

function logError(message) {
  try {
    fs.mkdirSync(APP_DIR, { recursive: true });
    fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* ignore */
  }
}

function readInput() {
  return new Promise((resolve) => {
    let raw = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(raw);
    };
    const timer = setTimeout(finish, 1500);
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        raw += chunk;
      });
      process.stdin.on("end", finish);
      process.stdin.on("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

try {
  const action = process.argv[2] === "release" ? "release" : "acquire";
  const raw = await readInput();
  let sessionId = "default";
  try {
    const input = JSON.parse(raw);
    if (input && typeof input.session_id === "string" && input.session_id) sessionId = input.session_id;
    else if (input && typeof input.sessionId === "string" && input.sessionId) sessionId = input.sessionId;
  } catch {
    // missing/empty stdin: still use default key so hooks never crash
  }

  const coreUrl = pathToFileURL(CORE_PATH).href;
  const core = await import(coreUrl);
  if (action === "release") core.release(SOURCE, sessionId);
  else core.acquire(SOURCE, sessionId);
} catch (err) {
  logError(`hook failed: ${err && err.stack ? err.stack : err}`);
}

process.exit(0);
