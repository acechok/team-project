# =====================================================================
# BCP Forensics Suite - AI session directory migration
# ---------------------------------------------------------------------
# Why this exists:
#   AI conversation history is stored per *project directory*:
#       <DSH_HOME>\sessions\<projectKey(cwd)>\session-<id>\session.v4.jsonl.zstd
#   projectKey() encodes the ABSOLUTE case working directory, e.g.
#       D:\bcp\data\workspace\cases\case_mw3cc4wbpxbp
#         -> --D-bcp-data-workspace-cases-case_mw3cc4wbpxbp--
#   Move the deployment root to another folder/drive and every stored
#   directory name still points at the OLD path, so the UI cannot index
#   the old conversations any more (files stay on disk, they just become
#   invisible). This script renames those directories old path -> new path.
#
# Usage (dry run by default - it only PRINTS what it would do):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\migrate-sessions.ps1 `
#     -DshHome D:\new-root\dsh-home -OldRoot D:\old-root -NewRoot D:\new-root
#   ...add -Apply to actually rename.
#
# Safety:
#   * never deletes anything; only Rename-Item
#   * skips a pair when the target name already exists (prints CONFLICT)
#   * safe to re-run: already-migrated pairs report SKIP
# =====================================================================
param(
  [Parameter(Mandatory = $true)][string]$DshHome,
  [Parameter(Mandatory = $true)][string]$OldRoot,
  [Parameter(Mandatory = $true)][string]$NewRoot,
  # Workspace directory relative to the deployment root. A packaged
  # deployment renders BCP_WORK_DIR as <root>\data\workspace; a source-tree
  # dev run may use e.g. <root>\workspace. Only used to enumerate case dirs.
  [string]$WorkspaceRel = 'data\workspace',
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

# ---- projectKey(): must stay byte-identical to
# packages/session/session-persistence-jsonl/src/format.ts -----------------
# separators (/ \ :) collapse into one '-'; [A-Za-z0-9._-] kept as-is;
# anything else becomes '~' + 4-digit uppercase hex; leading '-' stripped;
# truncated to 251 chars; wrapped in '--'.
function Get-ProjectKey([string]$Cwd) {
  if ([string]::IsNullOrEmpty($Cwd)) { throw 'cannot encode an empty project path' }
  $sb = New-Object System.Text.StringBuilder
  $separatorRun = $false
  foreach ($ch in $Cwd.ToCharArray()) {
    $code = [int]$ch
    if ($ch -eq [char]0x2F -or $ch -eq [char]0x5C -or $ch -eq [char]0x3A) {
      if (-not $separatorRun) { [void]$sb.Append('-') }
      $separatorRun = $true
    } elseif ($ch -ne [char]0x7E -and ([string]$ch -match '^[A-Za-z0-9._-]$')) {
      [void]$sb.Append($ch)
      $separatorRun = $false
    } else {
      [void]$sb.Append('~' + $code.ToString('X4'))
      $separatorRun = $false
    }
  }
  $slug = $sb.ToString() -replace '^-+', ''
  if ([string]::IsNullOrEmpty($slug)) { $slug = 'root' }
  if ($slug.Length -gt 251) { $slug = $slug.Substring(0, 251) }
  return "--$slug--"
}

function Normalize-Root([string]$Path) {
  $full = [System.IO.Path]::GetFullPath($Path)
  return $full.TrimEnd('\', '/')
}

$OldRoot = Normalize-Root $OldRoot
$NewRoot = Normalize-Root $NewRoot
$SessionsRoot = Join-Path (Normalize-Root $DshHome) 'sessions'

if (-not (Test-Path $SessionsRoot)) {
  Write-Host "[SKIP] no sessions directory: $SessionsRoot"
  Write-Host "       nothing to migrate (fresh deployment)."
  exit 0
}
if ($OldRoot -eq $NewRoot) {
  Write-Host "[SKIP] OldRoot and NewRoot are identical - nothing to rename."
  exit 0
}

# Candidate project directories = every case workspace that exists in the
# NEW tree, plus the workspace root itself. Their relative suffix is what
# we carry over to the old root to rebuild the old key.
$WsRoot = Join-Path $NewRoot $WorkspaceRel
$suffixes = New-Object System.Collections.ArrayList
[void]$suffixes.Add($WorkspaceRel)
$casesDir = Join-Path $WsRoot 'cases'
if (Test-Path $casesDir) {
  foreach ($d in Get-ChildItem -Path $casesDir -Directory -ErrorAction SilentlyContinue) {
    [void]$suffixes.Add("$WorkspaceRel\cases\$($d.Name)")
  }
}

$plan = New-Object System.Collections.ArrayList
foreach ($suffix in $suffixes) {
  $oldCwd = Join-Path $OldRoot $suffix
  $newCwd = Join-Path $NewRoot $suffix
  $oldKey = Get-ProjectKey $oldCwd
  $newKey = Get-ProjectKey $newCwd
  if ($oldKey -eq $newKey) { continue }
  $oldPath = Join-Path $SessionsRoot $oldKey
  $newPath = Join-Path $SessionsRoot $newKey
  if (-not (Test-Path $oldPath)) { continue }
  if (Test-Path $newPath) {
    [void]$plan.Add([pscustomobject]@{ Action = 'CONFLICT'; Old = $oldKey; New = $newKey })
    continue
  }
  [void]$plan.Add([pscustomobject]@{ Action = 'RENAME'; Old = $oldKey; New = $newKey })
}

if ($plan.Count -eq 0) {
  Write-Host "[OK] nothing to migrate: no session directory matches an old path"
  Write-Host "     under $OldRoot"
  exit 0
}

Write-Host ""
Write-Host "Session directories under: $SessionsRoot"
Write-Host ("Mode: " + $(if ($Apply) { 'APPLY (will rename)' } else { 'DRY RUN (no change)' }))
Write-Host ""
foreach ($item in $plan) {
  Write-Host ("  [{0,-8}] {1}" -f $item.Action, $item.Old)
  Write-Host ("             -> {0}" -f $item.New)
}

$conflicts = @($plan | Where-Object { $_.Action -eq 'CONFLICT' }).Count
$renames = @($plan | Where-Object { $_.Action -eq 'RENAME' }).Count
Write-Host ""
Write-Host "summary: rename=$renames conflict=$conflicts"
if ($conflicts -gt 0) {
  Write-Host "[WARN] CONFLICT pairs already have a directory under the new key."
  Write-Host "       Merge them by hand (move session-* subdirs) - this script"
  Write-Host "       will not overwrite existing history."
}

if (-not $Apply) {
  Write-Host ""
  Write-Host "Dry run only. Re-run with -Apply to perform the renames."
  exit 0
}

$failed = 0
foreach ($item in $plan) {
  if ($item.Action -ne 'RENAME') { continue }
  try {
    Rename-Item -Path (Join-Path $SessionsRoot $item.Old) -NewName $item.New -ErrorAction Stop
    Write-Host ("  [OK]     {0} -> {1}" -f $item.Old, $item.New)
  } catch {
    $failed += 1
    Write-Host ("  [FAIL]   {0}: {1}" -f $item.Old, $_.Exception.Message)
  }
}
Write-Host ""
if ($failed -gt 0) {
  Write-Host "[ERROR] $failed rename(s) failed. Service is safe to start; the"
  Write-Host "        affected conversations will still be invisible."
  exit 1
}
Write-Host "[OK] migration complete. Start the suite and check the session list."
exit 0
