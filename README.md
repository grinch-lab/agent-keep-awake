# agent-keep-awake

[![test](https://github.com/grinch-lab/agent-keep-awake/actions/workflows/ci.yml/badge.svg)](https://github.com/grinch-lab/agent-keep-awake/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](#english) | **Русский**

[![Демонстрация agent-keep-awake](docs/demo.gif)](docs/demo.gif)

*Стилизованная терминальная демонстрация хода OpenCode (иллюстрация): анимация проигрывается один раз и останавливается, нажмите на неё, чтобы открыть заново. Пока агент выполняется, держится аренда и `PowerToys.Awake.exe` не даёт системе уснуть; после завершения хода аренда снимается и Awake останавливается.*

## Русский

### Проблема

Windows считает ноутбук простаивающим, когда никто не трогает клавиатуру. AI-агент в это время может выполнять долгую сборку, тесты или цепочку инструментов, а экран заблокирован и терминал свёрнут — и Windows спокойно уходит в сон. PowerToys Awake, Caffeine и Amphetamine умеют удерживать сон, но только пока вы не забыли их включить.

`agent-keep-awake` различает:

- открытое окно OpenCode/Claude Code, которое просто ждёт ваш следующий промпт;
- агента, который действительно выполняет ход.

### Как работает

```mermaid
flowchart LR
  subgraph OpenCode
    P[Плагин OpenCode] -->|session.execution.started / succeeded| C
  end
  subgraph Claude Code
    H[Хуки Claude Code] -->|UserPromptSubmit / Stop| C
  end
  W[Задача-сторож] -->|опрос /api/session/active| C
  C[(аренды core.mjs)] -->|запуск, продление, остановка| A[PowerToys.Awake.exe]
```

- **`core.mjs`** — общее ядро аренд. Каждой выполняющейся сессии выдаётся аренда (по умолчанию **2 часа**). Пока есть хотя бы одна аренда, ядро запускает `PowerToys.Awake.exe --display-on false --time-limit <секунды>`, продлевает её до истечения и останавливает процесс, когда снята последняя аренда.
- **Плагин OpenCode** (`adapters/opencode/`) — слушает события `session.execution.started / succeeded / failed / interrupted`, создаёт/снимает аренды и продлевает их каждые 5 минут. OpenCode загружает плагин по одному на локацию, поэтому экземпляры выбирают одного лидера через файловую блокировку — события обрабатываются ровно один раз.
- **Хуки Claude Code** (`adapters/claude-code/`) — `UserPromptSubmit` и `PreToolUse` создают/обновляют аренду; `Stop`, `StopFailure`, `SessionEnd` снимают её. Хук всегда завершается с кодом `0` и не может заблокировать Claude Code.
- **Сторож** (`watchdog.mjs`) — независимый резерв, запускается раз в минуту скрыто через `wscript.exe` (без мигания консоли). Опрашивает публичный `opencode api get /api/session/active`, отражает активные сессии в аренды `opencode-poll` и подчищает протухшие аренды после падения/перезапуска сервера.

### Предохранители

- **Аренда на 2 часа** (`KEEP_AWAKE_LEASE_MS`, по умолчанию `7200000`): если плагин, хук или сторож сломались, последний запущенный Awake истечёт сам в течение 2 часов, и Windows снова сможет уснуть.
- **Порог продления**: когда до конца аренды остаётся ≤ 15 минут и она была продлена, Awake перезапускается со свежим лимитом 2 часа.
- **Очистка завершенных аренд**: сторож удаляет аренды `opencode`, чьи сессии OpenCode больше не считает выполняющимися.
- Задача разрешена **при работе от батареи** и запускается при первой возможности, если была пропущена.
- Плагин OpenCode использует только документированные публичные интерфейсы (события сервера + `/api/session/active`) и мягко деградирует, если API изменится после обновления.

### Требования

- **Windows 10/11**
- **Node.js 20+**
- **PowerToys** с установленным `PowerToys.Awake.exe` (`%LOCALAPPDATA%\PowerToys\PowerToys.Awake.exe` для per-user/Store-установки или `C:\Program Files\PowerToys\PowerToys.Awake.exe`).
- Хотя бы один агент:
  - OpenCode **2.6.x** (проверено на 2.6.3)
  - Claude Code **2.1.x** (проверено на 2.1.317)
- **Модуль Awake внутри PowerToys должен быть выключен** (`PowerToys → Awake → Enable Awake = off`). `PowerToys.Awake.exe` одноэкземплярный; ядро запускает свой экземпляр. Сам PowerToys держать запущенным не нужно.

### Установка

```powershell
git clone https://github.com/grinch-lab/agent-keep-awake.git
cd agent-keep-awake
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -RegisterWatchdog
```

Что делает установщик:

1. Копирует ядро, сторож и скрытый лаунчер в `%USERPROFILE%\.local\share\keep-awake\`.
2. Устанавливает плагин OpenCode в `%USERPROFILE%\.config\opencode\plugins\keep-awake\` (OpenCode подхватывает его автоматически).
3. Устанавливает адаптер хуков Claude Code в `%USERPROFILE%\.claude\keep-awake\` и аккуратно добавляет хуки в `%USERPROFILE%\.claude\settings.json` (с бэкапом; чужие настройки и хуки сохраняются).
4. Регистрирует задачу `KeepAwake-Watchdog` (раз в минуту, скрытое окно, работает от батареи). Флаг `-RegisterWatchdog` нужен только для внешнего сторожа; плагин OpenCode и хуки Claude работают и без него.
5. Записывает `install.json` с абсолютными путями, чтобы установленный код не зависел от `PATH`.

Флаги: `-SkipOpenCode`, `-SkipClaude`, `-SkipClaudeHooks`, `-RegisterWatchdog`, `-RemoveWatchdog`.

### Проверка

```powershell
node "$env:USERPROFILE\.local\share\keep-awake\core.mjs" status
Get-Content "$env:USERPROFILE\.local\share\keep-awake\keep-awake.log" -Tail 20
```

Пока агент выполняет ход, в `status` будет аренда и процесс Awake с `ownedBy: keep-awake`. После завершения хода (и всех остальных активных сессий) аренды исчезнут, а процесс Awake остановится.

Ручная проверка:

```powershell
$core = "$env:USERPROFILE\.local\share\keep-awake\core.mjs"
node $core acquire opencode manual-test
node $core status      # процесс Awake запущен
node $core release opencode manual-test
node $core status      # аренд нет, Awake остановлен
```

В запущенном от администратора `powercfg /requests` при активной аренде будет виден `PowerToys.Awake.exe` в разделе `SYSTEM:`.

### Логи и состояние

| Что | Где |
| --- | --- |
| Лог ядра | `%USERPROFILE%\.local\share\keep-awake\keep-awake.log` |
| Лог плагина OpenCode | `%USERPROFILE%\.local\share\keep-awake\opencode-plugin.log` |
| Лог сторожа | `%USERPROFILE%\.local\share\keep-awake\watchdog.log` |
| Ошибки хука Claude | `%USERPROFILE%\.local\share\keep-awake\claude-hook.log` |
| Аренды, состояние Awake, лидер | `%USERPROFILE%\.local\state\keep-awake\` |

Логи ротируются на 1 МБ (бэкап `.1`). Ничего не передаётся по сети; идентификаторы сессий остаются только в локальных файлах состояния и логов.

### Настройка

Все параметры — необязательные переменные окружения:

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `KEEP_AWAKE_LEASE_MS` | `7200000` (2 ч) | Время жизни аренды и максимальное окно отказа |
| `KEEP_AWAKE_RENEW_MARGIN_MS` | `900000` (15 мин) | Когда перезапускать Awake со свежим лимитом |
| `KEEP_AWAKE_AWAKE_EXE` | автоопределение | Явный путь к `PowerToys.Awake.exe` |
| `KEEP_AWAKE_APP_DIR` | `%USERPROFILE%\.local\share\keep-awake` | Каталог установки/логов |
| `KEEP_AWAKE_STATE_DIR` | `%USERPROFILE%\.local\state\keep-awake` | Каталог аренд/состояния |
| `KEEP_AWAKE_DATA_DIR` | совпадает с каталогом приложения | Каталог логов |
| `KEEP_AWAKE_OPENCODE_HEARTBEAT_MS` | `300000` (5 мин) | Продление аренды плагином, пока сессии выполняются |
| `KEEP_AWAKE_OPENCODE_LEADER_TTL_MS` | `30000` | TTL файла лидера |
| `KEEP_AWAKE_OPENCODE_LEADER_TICK_MS` | `5000` | Интервал проверки лидера/фолловера |
| `KEEP_AWAKE_OPENCODE_CMD` | автоопределение | Путь к `opencode.cmd` для сторожа |

### Тесты

```powershell
node --test
```

Тесты используют встроенный раннер Node и проверяют ядро аренд на изолированном временном состоянии с фиктивным дочерним процессом — реальный Awake не запускается, настройки питания не меняются. CI гоняет те же тесты на Windows и Ubuntu с Node 20 и 24.

### Ограничения

- **Только Windows.** Бэкенды для macOS (`caffeinate`) и Linux (`systemd-inhibit`) пока не реализованы; ядро спроектировано так, чтобы платформенный бэкенд можно было добавить.
- **Закрытая крышка ноутбука всё равно усыпляет машину** в любой ОС. Оставьте крышку открытой с выключенным экраном или используйте внешний монитор.
- Экран может гаснуть (`--display-on false`); удерживается только сон системы. Блокировка экрана остаётся приватной.
- `PowerToys.Awake.exe` **одноэкземплярный**. Если уже запущен другой экземпляр Awake (например, модуль Awake самого PowerToys), ядро не сможет запустить свой и напишет предупреждение в лог. Держите модуль Awake в PowerToys выключенным.
- API событий/хуков OpenCode и Claude Code меняются. Плагин и сторож используют документированные публичные интерфейсы с запасными вариантами, но после крупного обновления может понадобиться небольшая правка адаптера.

### Удаление

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

Удаляет задачу Планировщика, плагин OpenCode, хуки Claude Code (делая бэкап `settings.json` и сохраняя чужие хуки), а также установленные каталоги ядра/состояния/логов. Флаг `-KeepData` оставляет установленное ядро и логи; `-SkipOpenCode` / `-SkipClaude` — не трогать соответствующую интеграцию.

### Безопасность и приватность

- Проект полностью локальный: без телеметрии, сетевых запросов и сторонних бинарников. Он запускает уже установленный у вас `PowerToys.Awake.exe`.
- `install.ps1` изменяет `%USERPROFILE%\.claude\settings.json` (создаётся бэкап с меткой времени) и регистрирует пользовательскую задачу Windows. Просматривайте скрипт перед запуском.
- Сторож вызывает локальный CLI `opencode api`, который использует собственные локальные учётные данные сервиса OpenCode; в репозиторий ничего не копируется.
- Секреты и личные данные в репозиторий не попадают. `.gitignore` исключает логи, состояние и `install.json`.

### Лицензия

[MIT](LICENSE)

---

## English

**English** | [Русский](#русский)

### The problem

Windows decides that a laptop is idle when nobody touches the keyboard. An AI agent can be in the middle of a long build, test run, or tool call while the screen is locked and the terminal is in the background — and Windows happily puts the machine to sleep. PowerToys Awake, Caffeine and Amphetamine can hold sleep, but they only do it while you remember to keep them on.

`agent-keep-awake` understands the difference between:

- an idle OpenCode/Claude Code window waiting for your next prompt, and
- an agent that is actually executing a turn.

### How it works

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

### Fail-safes

- **2-hour lease** (`KEEP_AWAKE_LEASE_MS`, default `7200000`): if a plugin, hook, or watchdog dies, the last Awake instance expires on its own within 2 hours and Windows can sleep again.
- **Renewal margin**: when less than 15 minutes remain and a lease was renewed, Awake is restarted with a fresh 2-hour `--time-limit`.
- **Stale lease cleanup**: the watchdog prunes `opencode` leases whose session is no longer reported as running.
- The task is allowed to run **on battery** and has "start when available" enabled.
- The OpenCode plugin uses only documented public surfaces (server events + `/api/session/active`), and fails soft if an event API changes after an OpenCode update.

### Requirements

- **Windows 10/11**
- **Node.js 20+**
- **PowerToys** with `PowerToys.Awake.exe` installed (`%LOCALAPPDATA%\PowerToys\PowerToys.Awake.exe` for per-user/Store installs, or `C:\Program Files\PowerToys\PowerToys.Awake.exe`).
- At least one supported agent:
  - OpenCode **2.6.x** (tested with 2.6.3)
  - Claude Code **2.1.x** (tested with 2.1.317)
- **The Awake module inside PowerToys must be disabled** (`PowerToys → Awake → Enable Awake = off`). `PowerToys.Awake.exe` is single-instance; the core launches its own instance. You do not need to keep the PowerToys app running.

### Install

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

### Verify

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

### Logs and state

| What | Where |
| --- | --- |
| Core log | `%USERPROFILE%\.local\share\keep-awake\keep-awake.log` |
| OpenCode plugin log | `%USERPROFILE%\.local\share\keep-awake\opencode-plugin.log` |
| Watchdog log | `%USERPROFILE%\.local\share\keep-awake\watchdog.log` |
| Claude hook errors | `%USERPROFILE%\.local\share\keep-awake\claude-hook.log` |
| Leases, awake state, leader lock | `%USERPROFILE%\.local\state\keep-awake\` |

Logs rotate at 1 MB (`.1` backup). Nothing is sent over the network; session IDs stay in local state/log files only.

### Configuration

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

### Tests

```powershell
node --test
```

The test suite uses Node's built-in test runner and exercises the core lease engine with isolated temporary state and a dummy child process — it never launches a real Awake instance or changes your power settings. CI runs the same tests on Windows and Ubuntu with Node 20 and 24.

### Limitations

- **Windows only.** macOS (`caffeinate`) and Linux (`systemd-inhibit`) backends are not implemented yet; the core is structured so a platform backend can be added.
- **Closed laptop lid still sleeps** on every OS. Leave the lid open with the display off or use an external monitor.
- The display is allowed to turn off (`--display-on false`); only system sleep is held. Locking the screen remains private.
- `PowerToys.Awake.exe` is **single-instance**. If another Awake instance (for example, PowerToys' own Awake module) is already running, the core cannot start its own instance and logs a warning. Keep the PowerToys Awake module off.
- OpenCode and Claude Code hook/event APIs evolve quickly. The plugin and watchdog use documented public surfaces with fallbacks, but a future major update may require a small adapter fix.

### Uninstall

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

This removes the scheduled task, the OpenCode plugin, the Claude Code hooks (restoring a backup of `settings.json` and keeping unrelated hooks), and the installed core/state/log folders. Pass `-KeepData` to keep the installed core and logs, or `-SkipOpenCode` / `-SkipClaude` to leave one integration untouched.

### Security and privacy

- The project is local-only: no telemetry, no network calls, no bundled third-party binaries. It launches the `PowerToys.Awake.exe` that is already installed on your machine.
- `install.ps1` modifies `%USERPROFILE%\.claude\settings.json` (timestamped backup is created) and registers a per-user Windows scheduled task. Review the script before running it.
- The watchdog calls the local `opencode api` CLI, which uses OpenCode's own local service credentials; nothing is copied into this repository.
- No secrets or personal data are committed. `.gitignore` excludes logs, state, and `install.json`.

### License

[MIT](LICENSE)
