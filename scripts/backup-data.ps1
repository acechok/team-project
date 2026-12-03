# =====================================================================
# BCP Forensics Suite - data backup
# ---------------------------------------------------------------------
# Copies the live state that cannot be rebuilt from packages:
#   data\workspace\*.json / *.db        case registry, users, sessions,
#                                       model profiles + evidence dbs
#   runtime\patch.yml                   rendered config (documents LLM settings)
#
# data\uploads\ is skipped: it caches source archives, re-derivable by
# importing the package again.
#
# SQLite WAL: evidence dbs may have -wal/-shm sidecars; they are copied
# together with the db so the snapshot is consistent. Copying happens
# without stopping the server: a just-written db may race, which the
# -wal copy absorbs in practice; for a guaranteed-cold backup run this
# script right after stop.cmd.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-data.ps1 [-Keep 30]
#
# Schedule daily at 02:00 (run once, elevated; <root> is the deploy root):
#   schtasks /Create /TN "BCP-Backup" /SC DAILY /ST 02:00 /TR
#     "powershell -NoProfile -ExecutionPolicy Bypass -File <root>\scripts\backup-data.ps1"
# =====================================================================
param([int]$Keep = 30)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Workspace = Join-Path $Root 'data\workspace'
$BackupRoot = Join-Path $Root 'data\backups'

if (-not (Test-Path $Workspace)) {
  Write-Host "[ERROR] $Workspace not found - run start.cmd once first."
  exit 1
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$Dest = Join-Path $BackupRoot $stamp
New-Item -ItemType Directory -Path $Dest -Force | Out-Null

# Small, irreplaceable state: every file in the workspace root (users.json,
# cases registry, model profiles, task dbs and their WAL sidecars live here).
$copied = 0
foreach ($file in Get-ChildItem -Path $Workspace -File -ErrorAction SilentlyContinue) {
  Copy-Item -Path $file.FullName -Destination (Join-Path $Dest $file.Name) -Force
  $copied += 1
}
# -wal/-shm sidecars named after dbs also sit in the root; already covered.

# Rendered patch: documents which LLM endpoint this deployment used.
$patch = Join-Path $Root 'runtime\patch.yml'
if (Test-Path $patch) {
  Copy-Item -Path $patch -Destination (Join-Path $Dest 'patch.yml') -Force
  $copied += 1
}

$size = (Get-ChildItem -Path $Dest -Recurse | Measure-Object -Property Length -Sum).Sum
$sizeMb = [math]::Round($size / 1MB, 1)
Write-Host "[OK] backup -> $Dest ($copied files, $sizeMb MB)"

# Retention: delete backups older than $Keep days (backup dirs only).
if ($Keep -gt 0) {
  $cutoff = (Get-Date).AddDays(-$Keep)
  foreach ($old in Get-ChildItem -Path $BackupRoot -Directory -ErrorAction SilentlyContinue) {
    if ($old.LastWriteTime -lt $cutoff) {
      Remove-Item -Path $old.FullName -Recurse -Force -Confirm:$false
      Write-Host "     pruned $($old.Name)"
    }
  }
}
