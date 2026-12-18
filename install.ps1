param(
  [switch]$SkipOpenCode,
  [switch]$SkipClaude,
  [switch]$SkipClaudeHooks,
  [switch]$RegisterWatchdog,
  [switch]$RemoveWatchdog
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$homeDir = $env:USERPROFILE

$appDir = Join-Path $homeDir '.local\share\keep-awake'
$opencodePluginDir = Join-Path $homeDir '.config\opencode\plugins\keep-awake'
$claudeDir = Join-Path $homeDir '.claude\keep-awake'
$claudeSettings = Join-Path $homeDir '.claude\settings.json'

$nodeExe = (Get-Command node -ErrorAction Stop).Source
$opencodeCmd = $null
$cmd = Get-Command opencode.cmd -ErrorAction SilentlyContinue
if ($cmd) { $opencodeCmd = $cmd.Source }
if (-not $opencodeCmd) {
  $candidate = Join-Path $env:APPDATA 'npm\opencode.cmd'
  if (Test-Path $candidate) { $opencodeCmd = $candidate }
}
if (-not $opencodeCmd) { $opencodeCmd = 'opencode.cmd' }

$awakeCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'PowerToys\PowerToys.Awake.exe'),
  'C:\Program Files\PowerToys\PowerToys.Awake.exe',
  'C:\Program Files\PowerToys\modules\Awake\PowerToys.Awake.exe'
)
$awakeExe = $awakeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

New-Item -ItemType Directory -Force -Path $appDir, (Join-Path $appDir 'logs') | Out-Null

Copy-Item -Force (Join-Path $root 'core.mjs') (Join-Path $appDir 'core.mjs')
Copy-Item -Force (Join-Path $root 'watchdog.mjs') (Join-Path $appDir 'watchdog.mjs')

$installInfo = [ordered]@{
  version = '0.1.0'
  installedAt = (Get-Date).ToString('o')
  nodePath = $nodeExe
  corePath = (Join-Path $appDir 'core.mjs')
  watchdogPath = (Join-Path $appDir 'watchdog.mjs')
  awakeExe = $awakeExe
  opencodeCmd = $opencodeCmd
  opencodePluginDir = $opencodePluginDir
  claudeHookPath = (Join-Path $claudeDir 'claude-hook.mjs')
}
$installInfo | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $appDir 'install.json')

if (-not $SkipOpenCode) {
  New-Item -ItemType Directory -Force -Path $opencodePluginDir | Out-Null
  Copy-Item -Force (Join-Path $root 'adapters\opencode\keep-awake\index.ts') (Join-Path $opencodePluginDir 'index.ts')
  Write-Host "OpenCode plugin installed: $opencodePluginDir"
}

if (-not $SkipClaude) {
  New-Item -ItemType Directory -Force -Path $claudeDir | Out-Null
  Copy-Item -Force (Join-Path $root 'adapters\claude-code\claude-hook.mjs') (Join-Path $claudeDir 'claude-hook.mjs')
  Write-Host "Claude Code hook installed: $claudeDir"

  if (-not $SkipClaudeHooks) {
    & $nodeExe (Join-Path $root 'scripts\merge-claude-hooks.mjs') $claudeSettings (Join-Path $claudeDir 'claude-hook.mjs') $nodeExe
    if ($LASTEXITCODE -ne 0) { throw "Failed to merge Claude Code hooks (exit $LASTEXITCODE)" }
  }
}

if ($awakeExe) {
  Write-Host "PowerToys Awake found: $awakeExe"
} else {
  Write-Warning 'PowerToys.Awake.exe not found in known locations. Set KEEP_AWAKE_AWAKE_EXE or install PowerToys.'
}

$ownedAwakeState = $null
try {
  $statePath = Join-Path $homeDir '.local\state\keep-awake\awake.json'
  if (Test-Path $statePath) { $ownedAwakeState = Get-Content $statePath -Raw | ConvertFrom-Json }
} catch { }
$externalAwake = Get-Process -Name 'PowerToys.Awake' -ErrorAction SilentlyContinue | Where-Object {
  -not $ownedAwakeState -or $_.Id -ne $ownedAwakeState.pid
}
if ($externalAwake) {
  Write-Warning 'Another PowerToys.Awake process is running (not started by keep-awake). Disable the Awake module in PowerToys settings so the CLI can start its own instance.'
}

$taskName = 'KeepAwake-Watchdog'
if ($RemoveWatchdog) {
  try {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
    Write-Host "Watchdog task removed: $taskName"
  } catch {
    Write-Host "Watchdog task was not registered (or could not be removed): $($_.Exception.Message)"
  }
}

if ($RegisterWatchdog) {
  try {
    $watchdog = Join-Path $appDir 'watchdog.mjs'
    # wscript.exe is a GUI-subsystem host: it starts node with a hidden window, so Task Scheduler never flashes a console.
    $vbsPath = Join-Path $appDir 'watchdog-hidden.vbs'
    $vbsContent = @"
Set sh = CreateObject("WScript.Shell")
sh.Run """$nodeExe"" ""$watchdog""", 0, False
"@
    Set-Content -Encoding ASCII -Path $vbsPath -Value $vbsContent
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $action = New-ScheduledTaskAction -Execute $wscript -Argument "//B //Nologo `"$vbsPath`""
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Keep-awake watchdog (OpenCode active-session poll)' -Force | Out-Null
    Write-Host "Watchdog scheduled task registered: $taskName (every 1 minute, hidden window, works on battery)"
  } catch {
    Write-Warning "Could not register scheduled task ($($_.Exception.Message)). You can still run watchdog.mjs manually."
  }
}

Write-Host 'Install complete.'
Write-Host "Core/logs: $appDir"
