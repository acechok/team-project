# =====================================================================
# BCP Forensics Suite - remove the Windows service
# Run from an ELEVATED prompt:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\remove-service.ps1
# =====================================================================
param([string]$ServiceName = 'BCPForensics')

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host '[ERROR] Please run from an elevated (Administrator) prompt.'
  exit 1
}

$nssm = Get-Command nssm.exe -ErrorAction SilentlyContinue
if ($nssm -eq $null) {
  $local = Join-Path $PSScriptRoot 'nssm.exe'
  if (Test-Path $local) { $nssm = Get-Item $local }
}
if ($nssm -eq $null) {
  Write-Host '[ERROR] nssm.exe not found (need it to remove the service cleanly).'
  exit 1
}

$running = (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) -ne $null
if ($running) {
  & $nssm.Source stop $ServiceName 2>$null | Out-Null
  Start-Sleep -Seconds 2
  & $nssm.Source remove $ServiceName confirm
  Write-Host "[OK] Service '$ServiceName' removed."
} else {
  Write-Host "Service '$ServiceName' is not installed; nothing to do."
}

# Best effort: make sure nothing is still bound to the port.
$root = Split-Path -Parent $PSScriptRoot
$config = Join-Path $root 'config.cmd'
if (Test-Path $config) {
  $line = Select-String -Path $config -Pattern 'set "BCP_PORT=(\d+)"' |
    Select-Object -First 1
  if ($line -ne $null -and $line.Matches[0].Groups[1].Success) {
    $port = $line.Matches[0].Groups[1].Value
    $stop = Join-Path $root 'stop.cmd'
    if (Test-Path $stop) { & cmd.exe /c "`"$stop`"" | Out-Null }
  }
}
Write-Host 'Done.'
