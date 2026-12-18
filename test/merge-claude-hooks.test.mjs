import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "merge-claude-hooks.mjs");

function runMerge(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 15000 });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}

test("merge adds keep-awake hooks (including BOM JSON) and --remove restores user hooks", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "keep-awake-hooks-"));
  t.after(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const settingsPath = path.join(tmp, "settings.json");
  const hookPath = path.join(tmp, "claude-hook.mjs");
  const original = {
    theme: "dark",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo", args: ["user-hook"] }] }],
    },
  };
  fs.writeFileSync(settingsPath, "\uFEFF" + JSON.stringify(original));

  runMerge([settingsPath, hookPath, process.execPath]);
  let merged = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
  assert.equal(merged.theme, "dark");
  for (const eventName of ["UserPromptSubmit", "PreToolUse", "Stop", "StopFailure", "SessionEnd"]) {
    assert.ok(Array.isArray(merged.hooks[eventName]), `${eventName} should exist`);
  }
  const ourStop = merged.hooks.Stop.flatMap((g) => g.hooks).filter((h) => h.args.includes(hookPath));
  assert.equal(ourStop.length, 1);
  assert.equal(ourStop[0].args[1], "release");
  const userStop = merged.hooks.Stop.flatMap((g) => g.hooks).filter((h) => h.args.includes("user-hook"));
  assert.equal(userStop.length, 1);

  runMerge(["--remove", settingsPath, hookPath, process.execPath]);
  const cleaned = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
  assert.equal(cleaned.theme, "dark");
  const remainingEvents = Object.keys(cleaned.hooks || {});
  assert.deepEqual(remainingEvents, ["Stop"]);
  assert.equal(cleaned.hooks.Stop.flatMap((g) => g.hooks).length, 1);
  assert.deepEqual(cleaned.hooks.Stop[0].hooks[0].args, ["user-hook"]);

  const backups = fs.readdirSync(tmp).filter((name) => name.startsWith("settings.json.keep-awake-"));
  assert.ok(backups.length >= 1);
});

test("merge is idempotent and does not duplicate handlers", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "keep-awake-hooks-"));
  t.after(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  const settingsPath = path.join(tmp, "settings.json");
  const hookPath = path.join(tmp, "claude-hook.mjs");

  runMerge([settingsPath, hookPath, process.execPath]);
  const first = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const out = runMerge([settingsPath, hookPath, process.execPath]);
  assert.match(out, /already up to date/);
  const second = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.deepEqual(second, first);
});
