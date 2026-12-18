#!/usr/bin/env node
// Merge (or remove with --remove) keep-awake hooks in ~/.claude/settings.json without disturbing unrelated settings.
// Usage: node merge-claude-hooks.mjs [--remove] <settings.json> <claude-hook.mjs> [nodePath]

import fs from "node:fs";
import path from "node:path";

const rawArgs = process.argv.slice(2);
const removeMode = rawArgs[0] === "--remove";
const args = removeMode ? rawArgs.slice(1) : rawArgs;
const [settingsPath, hookPath, nodePath] = args;
if (!settingsPath || !hookPath) {
  console.error("Usage: merge-claude-hooks.mjs [--remove] <settings.json> <claude-hook.mjs> [nodePath]");
  process.exit(1);
}

const nodeExe = nodePath || process.execPath;
const HOOK_MARKER = "claude-hook.mjs";

let settings = {};
let originalText = "";
let originalHadBom = false;
if (fs.existsSync(settingsPath)) {
  originalText = fs.readFileSync(settingsPath, "utf8");
  originalHadBom = originalText.charCodeAt(0) === 0xfeff;
  const body = originalHadBom ? originalText.slice(1) : originalText;
  try {
    settings = body.trim() ? JSON.parse(body) : {};
  } catch (err) {
    console.error(`Cannot parse ${settingsPath}: ${err.message}`);
    process.exit(1);
  }
}
if (!settings || typeof settings !== "object" || Array.isArray(settings)) settings = {};
if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) settings.hooks = {};

const handler = (action) => ({
  type: "command",
  command: nodeExe,
  args: [hookPath, action],
  timeout: 10,
});

const plan = {
  UserPromptSubmit: ["acquire"],
  PreToolUse: ["acquire"],
  Stop: ["release"],
  StopFailure: ["release"],
  SessionEnd: ["release"],
};

// Remove only our previous keep-awake handlers, keeping all user hooks and unrelated groups intact.
for (const eventName of Object.keys(settings.hooks)) {
  const groups = settings.hooks[eventName];
  if (!Array.isArray(groups)) continue;

  const cleanedGroups = [];
  for (const group of groups) {
    if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
      cleanedGroups.push(group);
      continue;
    }
    const kept = group.hooks.filter((h) => {
      if (!h || typeof h !== "object") return true;
      const args = Array.isArray(h.args) ? h.args.map(String) : [];
      const cmd = typeof h.command === "string" ? h.command : "";
      const isOurs = args.some((a) => a.endsWith(HOOK_MARKER)) || cmd.includes(HOOK_MARKER);
      return !isOurs;
    });
    if (kept.length > 0) cleanedGroups.push({ ...group, hooks: kept });
  }
  if (cleanedGroups.length > 0) settings.hooks[eventName] = cleanedGroups;
  else delete settings.hooks[eventName];
}

if (!removeMode) {
  for (const [eventName, actions] of Object.entries(plan)) {
    if (!Array.isArray(settings.hooks[eventName])) settings.hooks[eventName] = [];
    settings.hooks[eventName].push({ hooks: actions.map((action) => handler(action)) });
  }
}

if (Object.keys(settings.hooks).length === 0) delete settings.hooks;

const nextText = JSON.stringify(settings, null, 2) + "\n";
const originalBody = originalHadBom ? originalText.slice(1) : originalText;
if (!fs.existsSync(settingsPath) && removeMode) {
  console.log("No Claude Code settings file; nothing to remove");
} else if (nextText !== originalBody) {
  if (fs.existsSync(settingsPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${settingsPath}.keep-awake-${stamp}.bak`;
    fs.copyFileSync(settingsPath, backup);
    console.log(`Backup: ${backup}`);
  } else {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  }
  fs.writeFileSync(settingsPath, (originalHadBom ? "\uFEFF" : "") + nextText);
  console.log(`${removeMode ? "Removed" : "Updated"} Claude Code hooks in ${settingsPath}`);
} else {
  console.log(removeMode ? "No keep-awake hooks found in Claude Code settings" : "Claude Code hooks already up to date");
}
