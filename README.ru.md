# agent-keep-awake

[![test](https://github.com/grinch-lab/agent-keep-awake/actions/workflows/ci.yml/badge.svg)](https://github.com/grinch-lab/agent-keep-awake/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Не даёт ноутбуку с Windows уснуть, только пока AI-агент реально работает** — а не просто потому, что открыто окно терминала.

Поддерживает **OpenCode** и **Claude Code** на Windows и использует **PowerToys Awake** как системный бэкенд удержания сна.

> [English](README.md) | Русский

[![Демонстрация agent-keep-awake](docs/demo.gif)](docs/demo.gif)

*Стилизованная терминальная демонстрация хода OpenCode (иллюстрация): анимация проигрывается один раз и останавливается. Нажмите на неё, чтобы открыть заново и перезапустить. Пока агент выполняется, держится аренда и `PowerToys.Awake.exe` не даёт системе уснуть; после завершения хода аренда снимается и Awake останавливается.*

## Проблема

Windows считает ноутбук простаивающим, когда никто не трогает клавиатуру. AI-агент в это время может выполнять долгую сборку, тесты или цепочку инструментов, а экран заблокирован и терминал свёрнут — и Windows спокойно уходит в сон. PowerToys Awake, Caffeine и Amphetamine умеют удерживать сон, но только пока вы не забыли их включить.

`agent-keep-awake` различает:

- открытое окно OpenCode/Claude Code, которое просто ждёт ваш следующий промпт;
- агента, который действительно выполняет ход.

## Как работает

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

## Предохранители

- **Аренда на 2 часа** (`KEEP_AWAKE_LEASE_MS`, по умолчанию `7200000`): если плагин, хук или сторож сломались, последний запущенный Awake истечёт сам в течение 2 часов, и Windows снова сможет уснуть.
- **Порог продления**: когда до конца аренды остаётся ≤ 15 минут и она была продлена, Awake перезапускается со свежим лимитом 2 часа.
- **Очистка завершенных аренд**: сторож удаляет аренды `opencode`, чьи сессии OpenCode больше не считает выполняющимися.
- Задача разрешена **при работе от батареи** и запускается при первой возможности, если была пропущена.
- Плагин OpenCode использует только документированные публичные интерфейсы (события сервера + `/api/session/active`) и мягко деградирует, если API изменится после обновления.

## Требования

- **Windows 10/11**
- **Node.js 20+**
- **PowerToys** с установленным `PowerToys.Awake.exe` (`%LOCALAPPDATA%\PowerToys\PowerToys.Awake.exe` для per-user/Store-установки или `C:\Program Files\PowerToys\PowerToys.Awake.exe`).
- Хотя бы один агент:
  - OpenCode **2.6.x** (проверено на 2.6.3)
  - Claude Code **2.1.x** (проверено на 2.1.317)
- **Модуль Awake внутри PowerToys должен быть выключен** (`PowerToys → Awake → Enable Awake = off`). `PowerToys.Awake.exe` одноэкземплярный; ядро запускает свой экземпляр. Сам PowerToys держать запущенным не нужно.

## Установка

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

## Проверка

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

## Логи и состояние

| Что | Где |
| --- | --- |
| Лог ядра | `%USERPROFILE%\.local\share\keep-awake\keep-awake.log` |
| Лог плагина OpenCode | `%USERPROFILE%\.local\share\keep-awake\opencode-plugin.log` |
| Лог сторожа | `%USERPROFILE%\.local\share\keep-awake\watchdog.log` |
| Ошибки хука Claude | `%USERPROFILE%\.local\share\keep-awake\claude-hook.log` |
| Аренды, состояние Awake, лидер | `%USERPROFILE%\.local\state\keep-awake\` |

Логи ротируются на 1 МБ (бэкап `.1`). Ничего не передаётся по сети; идентификаторы сессий остаются только в локальных файлах состояния и логов.

## Настройка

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

## Тесты

```powershell
node --test
```

Тесты используют встроенный раннер Node и проверяют ядро аренд на изолированном временном состоянии с фиктивным дочерним процессом — реальный Awake не запускается, настройки питания не меняются. CI гоняет те же тесты на Windows и Ubuntu с Node 20 и 24.

## Ограничения

- **Только Windows.** Бэкенды для macOS (`caffeinate`) и Linux (`systemd-inhibit`) пока не реализованы; ядро спроектировано так, чтобы платформенный бэкенд можно было добавить.
- **Закрытая крышка ноутбука всё равно усыпляет машину** в любой ОС. Оставьте крышку открытой с выключенным экраном или используйте внешний монитор.
- Экран может гаснуть (`--display-on false`); удерживается только сон системы. Блокировка экрана остаётся приватной.
- `PowerToys.Awake.exe` **одноэкземплярный**. Если уже запущен другой экземпляр Awake (например, модуль Awake самого PowerToys), ядро не сможет запустить свой и напишет предупреждение в лог. Держите модуль Awake в PowerToys выключенным.
- API событий/хуков OpenCode и Claude Code меняются. Плагин и сторож используют документированные публичные интерфейсы с запасными вариантами, но после крупного обновления может понадобиться небольшая правка адаптера.

## Удаление

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

Удаляет задачу Планировщика, плагин OpenCode, хуки Claude Code (делая бэкап `settings.json` и сохраняя чужие хуки), а также установленные каталоги ядра/состояния/логов. Флаг `-KeepData` оставляет установленное ядро и логи; `-SkipOpenCode` / `-SkipClaude` — не трогать соответствующую интеграцию.

## Безопасность и приватность

- Проект полностью локальный: без телеметрии, сетевых запросов и сторонних бинарников. Он запускает уже установленный у вас `PowerToys.Awake.exe`.
- `install.ps1` изменяет `%USERPROFILE%\.claude\settings.json` (создаётся бэкап с меткой времени) и регистрирует пользовательскую задачу Windows. Просматривайте скрипт перед запуском.
- Сторож вызывает локальный CLI `opencode api`, который использует собственные локальные учётные данные сервиса OpenCode; в репозиторий ничего не копируется.
- Секреты и личные данные в репозиторий не попадают. `.gitignore` исключает логи, состояние и `install.json`.

## Лицензия

[MIT](LICENSE)
