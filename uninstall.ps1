param(
  [switch]$KeepData,
  [switch]$SkipOpenCode,
  [switch]$SkipClaude
)

$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$homeDir = $env:USERPROFILE

$appDir = Join-Path $homeDir '.local\share\keep-awake'
$opencodePluginDir = Join-Path $homeDir '.config\opencode\plugins\keep-awake'
$claudeDir = Join-Path $homeDir '.claude\keep-awake'
$claudeSettings = Join-Path $homeDir '.claude\settings.json'
$stateDir = Join-Path $homeDir '.local\state\keep-awake'
$taskName = 'KeepAwake-Watchdog'

# 1. Remove the scheduled watchdog task.
try {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
  Write-Host "Removed scheduled task: $taskName"
} catch {
  Write-Host "Scheduled task not present (or could not be removed): $($_.Exception.Message)"
}

# 2. Stop the Awake process if it was started by keep-awake.
$statePath = Join-Path $stateDir 'awake.json'
if (Test-Path $statePath) {
  try {
    $owned = Get-Content $statePath -Raw | ConvertFrom-Json
    if ($owned -and $owned.pid -and (Get-Process -Id $owned.pid -ErrorAction SilentlyContinue)) {
      Stop-Process -Id $owned.pid -Force -ErrorAction SilentlyContinue
      Write-Host "Stopped keep-awake-owned Awake process (pid $($owned.pid))"
    }
  } catch {
    Write-Warning "Could not read/stop owned Awake state: $($_.Exception.Message)"
  }
}

$nodeExe = $null
try { $nodeExe = (Get-Command node -ErrorAction Stop).Source } catch { }

# 3. Remove the OpenCode plugin.
if (-not $SkipOpenCode) {
  if (Test-Path $opencodePluginDir) {
    Remove-Item -Recurse -Force $opencodePluginDir
    Write-Host "Removed OpenCode plugin: $opencodePluginDir"
  }
}

# 4. Remove the Claude Code hooks and adapter.
if (-not $SkipClaude) {
  $mergeScript = Join-Path $root 'scripts\merge-claude-hooks.mjs'
  if ($nodeExe -and (Test-Path $mergeScript) -and (Test-Path $claudeSettings)) {
    & $nodeExe $mergeScript '--remove' $claudeSettings (Join-Path $claudeDir 'claude-hook.mjs') $nodeExe
  }
  if (Test-Path $claudeDir) {
    Remove-Item -Recurse -Force $claudeDir
    Write-Host "Removed Claude Code hook adapter: $claudeDir"
  }
}

# 5. Remove app, state and logs (unless -KeepData).
if (-not $KeepData) {
  foreach ($dir in @($appDir, $stateDir)) {
    if (Test-Path $dir) {
      Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
      Write-Host "Removed: $dir"
    }
  }
}

Write-Host 'Uninstall complete.'
