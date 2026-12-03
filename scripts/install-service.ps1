# =====================================================================
# BCP Forensics Suite - register as a Windows service (NSSM)
# ---------------------------------------------------------------------
# Prerequisite: nssm.exe anywhere on PATH or next to this script.
#   Download: https://nssm.cc/download (nssm.exe -> this scripts\ folder)
#
# Run from an ELEVATED prompt:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-service.ps1
#
# What it does:
#   1. installs service "BCPForensics" running start.cmd (all first-run
#      logic - junctions, patch render, data dirs - is reused verbatim)
#   2. appends the real HTTP readiness probe to start.cmd once (idempotent)
#   3. sets restart-on-crash throttling and log rotation
#
# Uninstall: scripts\remove-service.ps1
# =====================================================================
param(
  [string]$ServiceName = 'BCPForensics',
  [string]$DisplayName = 'BCP Forensics Suite',
  [string]$Description = 'DeepSeek forensics workbench: web UI + analysis engine (start.cmd)'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot   # deploy root (scripts\..)
$StartCmd = Join-Path $Root 'start.cmd'

if (-not (Test-Path $StartCmd)) {
  Write-Error "start.cmd not found at $StartCmd"
}

# ---- locate nssm.exe ------------------------------------------------
$nssm = Get-Command nssm.exe -ErrorAction SilentlyContinue
if ($nssm -eq $null) {
  $local = Join-Path $PSScriptRoot 'nssm.exe'
  if (Test-Path $local) { $nssm = Get-Item $local }
}
if ($nssm -eq $null) {
  Write-Host ''
  Write-Host '[ERROR] nssm.exe not found.'
  Write-Host '        Put nssm.exe into this scripts\ folder (or PATH) and re-run.'
  Write-Host '        Download: https://nssm.cc/download'
  exit 1
}
$nssmPath = $nssm.Source

# ---- admin check ----------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host '[ERROR] Please run from an elevated (Administrator) prompt.'
  exit 1
}

# ---- readiness probe sanity ----------------------------------------
# start.cmd (this package) already carries the two-stage probe: TCP first,
# then HTTP-level against /bcp/login (any response = handler tree up).
$probe = Select-String -Path $StartCmd -Pattern '/bcp/login' -Quiet
if (-not $probe) {
  Write-Host '[WARN] start.cmd has no HTTP readiness probe - this package may be outdated.'
}

# ---- install the service -------------------------------------------
# NSSM must watch a process that stays alive: start.cmd returns once the
# server is ready, so the service runs the wrapper instead (it starts the
# suite, then babysits the HTTP endpoint; exiting triggers a throttled
# restart of the whole chain).
$Wrapper = Join-Path $PSScriptRoot 'service-wrapper.cmd'
if (-not (Test-Path $Wrapper)) {
  Write-Error 'scripts\service-wrapper.cmd not found; reinstall the deployment package.'
}

& $nssmPath stop $ServiceName 2>$null | Out-Null
& $nssmPath remove $ServiceName confirm 2>$null | Out-Null

& $nssmPath install $ServiceName cmd.exe
& $nssmPath set $ServiceName AppParameters /c "`"$Wrapper`""
& $nssmPath set $ServiceName AppDirectory $Root
& $nssmPath set $ServiceName DisplayName $DisplayName
& $nssmPath set $ServiceName Description $Description
& $nssmPath set $ServiceName AppExit Default Restart
& $nssmPath set $ServiceName AppRestartDelay 5000
& $nssmPath set $ServiceName AppStdout (Join-Path $Root 'data\logs\service-out.log')
& $nssmPath set $ServiceName AppStderr (Join-Path $Root 'data\logs\service-err.log')
& $nssmPath set $ServiceName AppRotateFiles 1
& $nssmPath set $ServiceName AppRotateOnline 1
& $nssmPath set $ServiceName AppRotateBytes 10485760
# Start automatically at boot; LocalSystem is fine (no domain account needed).
& $nssmPath set $ServiceName Start SERVICE_AUTO_START

Write-Host ''
Write-Host "[OK] Service '$ServiceName' installed."
Write-Host '     Start it now with:  net start $ServiceName'
Write-Host '     It will also start automatically at boot.'
