# agent-keep-awake

[![test](https://github.com/grinch-lab/agent-keep-awake/actions/workflows/ci.yml/badge.svg)](https://github.com/grinch-lab/agent-keep-awake/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Keep your Windows laptop awake only while your AI coding agent is actually working** — not just because a terminal window is open.

Works with **OpenCode** and **Claude Code** on Windows and uses **PowerToys Awake** as the native sleep-prevention backend.

> English | [Русский](README.ru.md)

[![agent-keep-awake demo](docs/demo.gif)](docs/demo.gif)

*Stylized terminal replay of an OpenCode turn (illustrative): the animation plays once and stops. Click it to reopen and replay. While the agent executes, a lease is held and `PowerToys.Awake.exe` keeps the system awake; when the turn finishes, the lease is released and Awake stops.*

## The problem

Windows decides that a laptop is idle when nobody touches the keyboard. An AI agent can be in the middle of a long build, test run, or tool call while the screen is locked and the terminal is in the background — and Windows happily puts the machine to sleep. PowerToys Awake, Caffeine and Amphetamine can hold sleep, but they only do it while you remember to keep them on.

`agent-keep-awake` understands the difference between:

- an idle OpenCode/Claude Code window waiting for your next prompt, and
- an agent that is actually executing a turn.

## How it works

```mermaid
flowchart LR
  subgraph OpenCode
    P[OpenCode plugin] -->|session.execution.started / succeeded| C
  end
  subgraph Claude Code
    H[Claude Code hooks] -->|UserPromptSubmit / Stop| C
  end
  W[Watchdog scheduled task] -->|polls /api/session/active| C
  C[(core.mjs leases)] -->|starts, renews, stops| A[PowerToys.Awake.exe]
```

- **`core.mjs`** — shared lease engine. Each running session gets a lease (default **2 hours**). While at least one lease is active, `core.mjs` starts `PowerToys.Awake.exe --display-on false --time-limit <seconds>`, renews it before expiry, and stops it when the last lease is released.
- **OpenCode plugin** (`adapters/opencode/`) — subscribes to `session.execution.started / succeeded / failed / interrupted`, creates/releases leases, and renews them every 5 minutes. OpenCode loads the plugin once per location, so instances elect a single leader through a small file lease — events are handled exactly once.
- **Claude Code hooks** (`adapters/claude-code/`) — `UserPromptSubmit` and `PreToolUse` acquire/refresh a lease; `Stop`, `StopFailure` and `SessionEnd` release it. The hook always exits `0` so it can never block Claude Code.
- **Watchdog** (`watchdog.mjs`) — an independent fallback that runs every minute (hidden via `wscript.exe`, so no console flash). It polls the public `opencode api get /api/session/active`, mirrors active sessions into `opencode-poll` leases, and prunes stale leases left behind by a crashed/restarted server.

## Fail-safes

- **2-hour lease** (`KEEP_AWAKE_LEASE_MS`, default `7200000`): if a plugin, hook, or watchdog dies, the last Awake instance expires on its own within 2 hours and Windows can sleep again.
- **Renewal margin**: when less than 15 minutes remain and a lease was renewed, Awake is restarted with a fresh 2-hour `--time-limit`.
- **Stale lease cleanup**: the watchdog prunes `opencode` leases whose session is no longer reported as running.
- The task is allowed to run **on battery** and has "start when available" enabled.
- The OpenCode plugin uses only documented public surfaces (server events + `/api/session/active`), and fails soft if an event API changes after an OpenCode update.

## Requirements

- **Windows 10/11**
- **Node.js 20+**
- **PowerToys** with `PowerToys.Awake.exe` installed (`%LOCALAPPDATA%\PowerToys\PowerToys.Awake.exe` for per-user/Store installs, or `C:\Program Files\PowerToys\PowerToys.Awake.exe`).
- At least one supported agent:
  - OpenCode **2.6.x** (tested with 2.6.3)
  - Claude Code **2.1.x** (tested with 2.1.317)
- **The Awake module inside PowerToys must be disabled** (`PowerToys → Awake → Enable Awake = off`). `PowerToys.Awake.exe` is single-instance; the core launches its own instance. You do not need to keep the PowerToys app running.

## Install

```powershell
git clone https://github.com/grinch-lab/agent-keep-awake.git
cd agent-keep-awake
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -RegisterWatchdog
```

What the installer does:

1. Copies the core, watchdog, and hidden launcher to `%USERPROFILE%\.local\share\keep-awake\`.
2. Installs the OpenCode plugin to `%USERPROFILE%\.config\opencode\plugins\keep-awake\` (auto-discovered by OpenCode).
3. Installs the Claude Code hook adapter to `%USERPROFILE%\.claude\keep-awake\` and merges hooks into `%USERPROFILE%\.claude\settings.json` (with a timestamped backup; unrelated hooks/settings are preserved).
4. Registers the `KeepAwake-Watchdog` scheduled task (every minute, hidden window, works on battery). Pass `-RegisterWatchdog` only if you want the external watchdog; the OpenCode plugin and Claude hooks work without it.
5. Writes `install.json` with absolute paths so the installed code does not depend on `PATH`.

Flags: `-SkipOpenCode`, `-SkipClaude`, `-SkipClaudeHooks`, `-RegisterWatchdog`, `-RemoveWatchdog`.

> You can also start the installer without cloning: download the latest release zip, extract it, and run the same PowerShell command.

## Verify

```powershell
node "$env:USERPROFILE\.local\share\keep-awake\core.mjs" status
Get-Content "$env:USERPROFILE\.local\share\keep-awake\keep-awake.log" -Tail 20
```

While an agent is executing a turn you should see a lease and an `ownedBy: keep-awake` Awake process in `status`. After the turn ends (and any other active sessions finish), the leases disappear and the Awake process is stopped.

Quick manual test:

```powershell
$core = "$env:USERPROFILE\.local\share\keep-awake\core.mjs"
node $core acquire opencode manual-test
node $core status      # awake process is running
node $core release opencode manual-test
node $core status      # no leases, no awake process
```

An elevated `powercfg /requests` will also show `PowerToys.Awake.exe` under `SYSTEM:` while a lease is active.

## Logs and state

| What | Where |
| --- | --- |
| Core log | `%USERPROFILE%\.local\share\keep-awake\keep-awake.log` |
| OpenCode plugin log | `%USERPROFILE%\.local\share\keep-awake\opencode-plugin.log` |
| Watchdog log | `%USERPROFILE%\.local\share\keep-awake\watchdog.log` |
| Claude hook errors | `%USERPROFILE%\.local\share\keep-awake\claude-hook.log` |
| Leases, awake state, leader lock | `%USERPROFILE%\.local\state\keep-awake\` |

Logs rotate at 1 MB (`.1` backup). Nothing is sent over the network; session IDs stay in local state/log files only.

## Configuration

All settings are environment variables (optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `KEEP_AWAKE_LEASE_MS` | `7200000` (2 h) | Lease lifetime and max failure window |
| `KEEP_AWAKE_RENEW_MARGIN_MS` | `900000` (15 min) | When to restart Awake with a fresh time limit |
| `KEEP_AWAKE_AWAKE_EXE` | auto-detect | Explicit path to `PowerToys.Awake.exe` |
| `KEEP_AWAKE_APP_DIR` | `%USERPROFILE%\.local\share\keep-awake` | Install/log directory |
| `KEEP_AWAKE_STATE_DIR` | `%USERPROFILE%\.local\state\keep-awake` | Lease/state directory |
| `KEEP_AWAKE_DATA_DIR` | same as app dir | Log directory |
| `KEEP_AWAKE_OPENCODE_HEARTBEAT_MS` | `300000` (5 min) | Plugin lease heartbeat while sessions run |
| `KEEP_AWAKE_OPENCODE_LEADER_TTL_MS` | `30000` | Leader file lease TTL |
| `KEEP_AWAKE_OPENCODE_LEADER_TICK_MS` | `5000` | Follower/leader check interval |
| `KEEP_AWAKE_OPENCODE_CMD` | auto-detect | `opencode.cmd` path for the watchdog |

## Tests

```powershell
node --test
```

The test suite uses Node's built-in test runner and exercises the core lease engine with isolated temporary state and a dummy child process — it never launches a real Awake instance or changes your power settings. CI runs the same tests on Windows and Ubuntu with Node 20 and 24.

## Limitations

- **Windows only.** macOS (`caffeinate`) and Linux (`systemd-inhibit`) backends are not implemented yet; the core is structured so a platform backend can be added.
- **Closed laptop lid still sleeps** on every OS. Leave the lid open with the display off or use an external monitor.
- The display is allowed to turn off (`--display-on false`); only system sleep is held. Locking the screen remains private.
- `PowerToys.Awake.exe` is **single-instance**. If another Awake instance (for example, PowerToys' own Awake module) is already running, the core cannot start its own instance and logs a warning. Keep the PowerToys Awake module off.
- OpenCode and Claude Code hook/event APIs evolve quickly. The plugin and watchdog use documented public surfaces with fallbacks, but a future major update may require a small adapter fix.

## Uninstall

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

This removes the scheduled task, the OpenCode plugin, the Claude Code hooks (restoring a backup of `settings.json` and keeping unrelated hooks), and the installed core/state/log folders. Pass `-KeepData` to keep the installed core and logs, or `-SkipOpenCode` / `-SkipClaude` to leave one integration untouched.

## Security and privacy

- The project is local-only: no telemetry, no network calls, no bundled third-party binaries. It launches the `PowerToys.Awake.exe` that is already installed on your machine.
- `install.ps1` modifies `%USERPROFILE%\.claude\settings.json` (timestamped backup is created) and registers a per-user Windows scheduled task. Review the script before running it.
- The watchdog calls the local `opencode api` CLI, which uses OpenCode's own local service credentials; nothing is copied into this repository.
- No secrets or personal data are committed. `.gitignore` excludes logs, state, and `install.json`.

## License

[MIT](LICENSE)
