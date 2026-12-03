# =====================================================================
# restore-links.ps1 - recreate pnpm junctions from scripts\links.txt
# Called automatically by start.cmd on first run (marker-based).
# The zip archive cannot carry NTFS junctions, so they are rebuilt here.
# No admin rights required: junctions are unprivileged reparse points.
# =====================================================================
param(
  [Parameter(Mandatory = $true)][string]$AppRoot
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$manifest = Join-Path $scriptDir 'links.txt'
$marker = Join-Path (Split-Path -Parent $scriptDir) 'runtime\.links-restored'

if (-not (Test-Path -LiteralPath $manifest)) {
  Write-Host '[restore-links] manifest missing, skipping'
  exit 0
}
if (Test-Path -LiteralPath $marker) {
  exit 0
}

# Fail fast: a wrong app root must abort loudly, never silently skip all
# links and stamp a healthy-looking marker.
$resolved = Resolve-Path -LiteralPath $AppRoot -ErrorAction SilentlyContinue
if ($null -eq $resolved -or [string]::IsNullOrWhiteSpace($resolved.Path)) {
  Write-Host "[restore-links] [ERROR] AppRoot does not exist: $AppRoot"
  Write-Host '[restore-links]        Nothing was restored. Check the deployment directory layout.'
  exit 1
}
$appRoot = $resolved.Path.TrimEnd('\') + '\'

# Sanity probe: the manifest always contains node_modules links; if the
# app root were wrong-but-existing, every parent would be missing and we
# would churn through 9000 skips without creating anything.
$probeRel = 'node_modules\.pnpm'
if (-not (Test-Path -LiteralPath (Join-Path $appRoot $probeRel))) {
  Write-Host "[restore-links] [ERROR] AppRoot does not look like the app tree (missing $probeRel): $AppRoot"
  exit 1
}

$created = 0
$failed = 0
$missing = 0

foreach ($line in [System.IO.File]::ReadAllLines($manifest)) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $idx = $line.IndexOf("`t")
  if ($idx -lt 1) { continue }
  $rel = $line.Substring(0, $idx)
  $trel = $line.Substring($idx + 1)
  $dest = Join-Path $appRoot $rel
  $target = Join-Path $appRoot $trel
  if (Test-Path -LiteralPath $dest) { continue }
  $destParent = Split-Path -Parent $dest
  if (-not (Test-Path -LiteralPath $destParent)) {
    # pnpm junctions nest: a scope dir (e.g. ...\node_modules\@esbuild) is
    # itself a junction location whose parent chain the manifest does not
    # list. Create the missing parent chain instead of skipping forever.
    try {
      New-Item -ItemType Directory -Path $destParent -Force -ErrorAction Stop | Out-Null
    } catch {
      $failed++
      if ($failed -le 10) {
        Write-Host "[restore-links] FAIL(parent): $destParent : $($_.Exception.Message)"
      }
      continue
    }
  }
  if (-not (Test-Path -LiteralPath $target)) {
    # dangling in the source tree as well (optional platform packages,
    # e.g. macOS-only fsevents); recreating them would fail everywhere
    $missing++
    continue
  }
  try {
    New-Item -ItemType Junction -Path $dest -Value $target -ErrorAction Stop | Out-Null
    $created++
  } catch {
    $failed++
    if ($failed -le 10) {
      Write-Host "[restore-links] FAIL: $dest -> $target : $($_.Exception.Message)"
    }
  }
}

Write-Host "[restore-links] created=$created failed=$failed skipped(dangling/missing)=$missing"

if ($failed -gt 0) {
  Write-Host '[restore-links] [ERROR] some links failed to create; NOT stamping marker.'
  Write-Host '[restore-links] Fix the issue and re-run start.cmd to retry.'
  exit 1
}

# A healthy first run creates ~9000 links and skips ~321 known-dangling
# entries (macOS-only optional deps). created=0 together with a large
# missing count means the restore did not actually happen: refuse to
# stamp the marker so the next start retries instead of silently skipping.
if ($missing -gt 500) {
  Write-Host '[restore-links] [ERROR] created=0 with an abnormal missing count; the app tree looks wrong.'
  Write-Host '[restore-links] NOT stamping marker. Verify the package was fully extracted and re-run start.cmd.'
  exit 1
}

New-Item -ItemType File -Path $marker -Force | Out-Null
exit 0
