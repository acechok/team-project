# =====================================================================
# BCP Forensics Suite - 旁路升级：把旧部署的数据搬到新解压目录
# ---------------------------------------------------------------------
# 设计前提：旧目录**原封不动**保留（当回滚快照），新包解压到另一个目录，
# 本脚本把 4 类不可重建的状态复制到新目录，然后你在新目录 start.cmd。
# 验证通过前不要删旧目录。
#
# 搬运清单（只搬这些，程序一律用新包自带的）：
#   <Old>\data\workspace\       账号/案件登记/检材库/归属/模型配置/报告/原件
#   <Old>\dsh-home\sessions\    AI 研判会话历史
#   <Old>\dsh-home\storages\    会话与工作区索引
#   <Old>\config.cmd            端口/绑定/LLM 端点与 Key/上下文窗口/入口令牌
# 不搬：data\uploads（上传缓存，可重导）、runtime\patch.yml（每次启动重渲染）
#
# 用法（在任意目录执行，默认只演练，不写任何文件）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File upgrade-migrate.ps1 -OldRoot D:\bcp-forensics-suite -NewRoot E:\bcp-2026\bcp-forensics-suite
#   确认打印的清单无误后加 -Apply 才真正复制。
#
# 参数：
#   -OldRoot     旧部署根（含 start.cmd 与 data\workspace）
#   -NewRoot     新包解压后的根（含 app\ 与 scripts\links.txt）
#   -BackupRoot  额外冷备落点，默认 <Old>\data\backups\upgrade-<时间戳>
#   -SkipBackup  跳过冷备（不建议）
#   -Apply       真正执行
#
# 安全：全程不删除旧目录任何东西；对 NewRoot 只做写入/覆盖，不删目录。
# =====================================================================
param(
  [Parameter(Mandatory = $true)][string]$OldRoot,
  [Parameter(Mandatory = $true)][string]$NewRoot,
  [string]$BackupRoot = '',
  [switch]$SkipBackup,
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

function Norm([string]$p) {
  return ([System.IO.Path]::GetFullPath($p)).TrimEnd('\')
}
function Show($msg, $color = 'Gray') {
  if ([string]::IsNullOrEmpty($msg)) { Write-Host ' '; return }
  Write-Host $msg -ForegroundColor $color
}
function FmtSize([double]$bytes) {
  if ($bytes -ge 1GB) { return ('{0:N2} GB' -f ($bytes / 1GB)) }
  if ($bytes -ge 1MB) { return ('{0:N1} MB' -f ($bytes / 1MB)) }
  return ('{0:N0} KB' -f ($bytes / 1KB))
}
function SizeOf([string]$p) {
  if (-not (Test-Path $p)) { return [double]0 }
  $s = (Get-ChildItem -Path $p -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
  if ($null -eq $s) { return [double]0 }
  return [double]$s
}

function RunRobo([string]$src, [string]$dst) {
  $roboArgs = @($src, $dst, '/E', '/XJ', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS')
  & robocopy @roboArgs 2>&1 | Out-Null
  return $LASTEXITCODE
}

$Old = Norm $OldRoot
$New = Norm $NewRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if ($BackupRoot -eq '') { $BackupRoot = Join-Path (Join-Path $Old 'data\backups') ("upgrade-$stamp") }
$Bak = Norm $BackupRoot

$mode = '演练（不会改动任何文件）'
if ($Apply) { $mode = '实际执行' }
Show "==============================================================" 'Cyan'
Show " BCP 旁路升级 - 数据搬运  模式：$mode" 'Cyan'
Show "==============================================================" 'Cyan'
Show "  旧部署根 : $Old"
Show "  新部署根 : $New"
Show "  冷备落点 : $Bak"
Show ""

# ---------- 1. 前置校验 ----------
$errs = New-Object System.Collections.ArrayList

if (-not (Test-Path $Old)) { [void]$errs.Add("旧部署根不存在：$Old") }
if (-not (Test-Path (Join-Path $Old 'data\workspace'))) { [void]$errs.Add("旧根下没有 data\workspace，这个路径不是部署根：$Old") }
if (-not (Test-Path $New)) { [void]$errs.Add("新部署根不存在（先把新包解压出来）：$New") }
if (-not (Test-Path (Join-Path $New 'app'))) { [void]$errs.Add("新根下没有 app\，新包没解压完整：$New") }
if (-not (Test-Path (Join-Path $New 'scripts\links.txt'))) { [void]$errs.Add("新根下没有 scripts\links.txt，新包不完整：$New") }

if ($Old -eq $New) {
  [void]$errs.Add("新旧根是同一个目录（$Old）。原地升级请按 README 第 13.2 节手工换程序，不要用本脚本。")
}

if ($errs.Count -gt 0) {
  Show "前置检查未通过：" 'Red'
  foreach ($e in $errs) { Show "   - $e" 'Red' }
  exit 1
}

# 服务是否还在跑：旧根 config.cmd 里的端口若能连上，说明没 stop
$oldCfg = Join-Path $Old 'config.cmd'
$warn = New-Object System.Collections.ArrayList
if (Test-Path $oldCfg) {
  $port = ''
  foreach ($line in Get-Content $oldCfg -ErrorAction SilentlyContinue) {
    if ($line -match '^\s*set\s+"?BCP_PORT=(\d+)') { $port = $matches[1] }
  }
  if ($port -ne '') {
    $alive = $false
    try {
      $c = New-Object System.Net.Sockets.TcpClient
      $iar = $c.BeginConnect('127.0.0.1', [int]$port, $null, $null)
      $ok = $iar.AsyncWaitHandle.WaitOne(800, $false)
      if ($ok) { $c.EndConnect($iar); $alive = $true }
      $c.Close()
    } catch { $alive = $false }
    if ($alive) {
      [void]$warn.Add("端口 $port 仍在监听 —— 旧服务没停。复制出来的 SQLite 可能带脏 WAL，请先 stop.cmd 再执行。")
    }
  }
}

# 容量提示
$sizeWs = SizeOf (Join-Path $Old 'data\workspace')
$sizeSs = SizeOf (Join-Path $Old 'dsh-home\sessions')
$sizeSt = SizeOf (Join-Path $Old 'dsh-home\storages')
$totalSize = $sizeWs + $sizeSs + $sizeSt
Show ("旧数据体积：workspace {0} / sessions {1} / storages {2}" -f (FmtSize $sizeWs), (FmtSize $sizeSs), (FmtSize $sizeSt))
$driveNew = (Get-Item $New).PSDrive
$driveOld = (Get-Item $Old).PSDrive
if ($driveNew) {
  $freeNew = (Get-PSDrive $driveNew.Name -ErrorAction SilentlyContinue).Free
  if ($freeNew -and $freeNew -lt $totalSize) {
    [void]$warn.Add("新根所在盘 $($driveNew.Name): 可用 $(FmtSize $freeNew)，要搬的数据 $(FmtSize $totalSize)，可能不够。")
  }
}
if ($driveOld -and -not $SkipBackup) {
  $freeOld = (Get-PSDrive $driveOld.Name -ErrorAction SilentlyContinue).Free
  if ($freeOld -and $freeOld -lt $totalSize) {
    [void]$warn.Add("冷备要写到 $Bak（$($driveOld.Name):），该盘可用 $(FmtSize $freeOld) 可能不够；可用 -BackupRoot 指到别的盘，或 -SkipBackup。")
  }
}
foreach ($w in $warn) { Show "注意: $w" 'Yellow' }
Show ""

# ---------- 2. 计划清单 ----------
$plan = @(
  @{ Name = 'data\workspace';    Src = (Join-Path $Old 'data\workspace');     Dst = (Join-Path $New 'data\workspace');     Must = $true  },
  @{ Name = 'dsh-home\sessions'; Src = (Join-Path $Old 'dsh-home\sessions'); Dst = (Join-Path $New 'dsh-home\sessions'); Must = $true  },
  @{ Name = 'dsh-home\storages'; Src = (Join-Path $Old 'dsh-home\storages'); Dst = (Join-Path $New 'dsh-home\storages'); Must = $false }
)

Show "搬运清单：" 'Cyan'
foreach ($p in $plan) {
  $exists = Test-Path $p.Src
  if (-not $exists) {
    if ($p.Must) { Show ("  [X] {0,-20} 源不存在" -f $p.Name) 'Red' }
    else { Show ("  [-] {0,-20} 源不存在（跳过）" -f $p.Name) 'DarkGray' }
    continue
  }
  $n = (Get-ChildItem -Path $p.Src -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count
  Show ("  ->  {0,-20} {1,7} 个文件  ->  {2}" -f $p.Name, $n, $p.Dst)
}
if (Test-Path $oldCfg) {
  Show ("  ->  {0,-20} {1,7}         ->  {2}" -f 'config.cmd', 1, (Join-Path $New 'config.cmd'))
} else {
  Show "  [-] config.cmd            源不存在（沿用新包出厂默认）" 'DarkGray'
}

$linksFlag = Join-Path $New 'runtime\.links-restored'
if (Test-Path $linksFlag) {
  Show "  [删] runtime\.links-restored 已存在 -> 将删除（否则新包首启跳过 junction 重建，起不来）" 'Yellow'
}
Show ""

if (-not $Apply) {
  Show "以上为演练结果，未改动任何文件。确认无误后加 -Apply 真正执行：" 'Green'
  Show "  powershell -NoProfile -ExecutionPolicy Bypass -File upgrade-migrate.ps1 -OldRoot `"$Old`" -NewRoot `"$New`" -Apply" 'Green'
  exit 0
}

# ---------- 3. 冷备（旧数据先留一份，独立于新根） ----------
if (-not $SkipBackup) {
  Show "[1/4] 冷备旧数据 -> $Bak" 'Cyan'
  New-Item -ItemType Directory -Path $Bak -Force | Out-Null
  $rc = @()
  $rc += (RunRobo (Join-Path $Old 'data\workspace') (Join-Path $Bak 'workspace'))
  if (Test-Path (Join-Path $Old 'dsh-home\sessions')) {
    $rc += (RunRobo (Join-Path $Old 'dsh-home\sessions') (Join-Path $Bak 'sessions'))
  }
  if (Test-Path (Join-Path $Old 'dsh-home\storages')) {
    $rc += (RunRobo (Join-Path $Old 'dsh-home\storages') (Join-Path $Bak 'storages'))
  }
  if (Test-Path $oldCfg) { Copy-Item $oldCfg (Join-Path $Bak 'config.cmd') -Force }
  $bad = @($rc | Where-Object { $_ -ge 8 })
  if ($bad.Count -gt 0) {
    Show "冷备失败（robocopy 退出码 $($bad -join ',')），已中止，旧数据未改动。" 'Red'
    exit 1
  }
  Show ("    OK  robocopy 退出码 {0}（0-7 均视为成功）" -f ($rc -join ',')) 'Green'
} else {
  Show "[1/4] 已跳过冷备（-SkipBackup）" 'Yellow'
}

# ---------- 4. 复制到新根 ----------
Show "[2/4] 复制数据到新部署根" 'Cyan'
foreach ($p in $plan) {
  if (-not (Test-Path $p.Src)) { continue }
  New-Item -ItemType Directory -Path $p.Dst -Force | Out-Null
  $code = (RunRobo $p.Src $p.Dst)
  if ($code -ge 8) {
    Show "复制 $($p.Name) 失败（robocopy=$code）。旧数据未改动，新根可从包里重新解压。" 'Red'
    exit 1
  }
  Show ("    OK  {0}  (robocopy={1})" -f $p.Name, $code) 'Green'
}
if (Test-Path $oldCfg) {
  Copy-Item $oldCfg (Join-Path $New 'config.cmd') -Force
  Show "    OK  config.cmd 已用旧配置覆盖新包默认" 'Green'
} else {
  Show "    --  config.cmd 源不存在，保留新包默认配置" 'DarkGray'
}

# ---------- 5. 清首启标记 + 路径改写 ----------
Show "[3/4] 清理首启标记" 'Cyan'
if (Test-Path $linksFlag) {
  Remove-Item $linksFlag -Force
  Show "    已删除 runtime\.links-restored -> 下次 start.cmd 会重建约 9000 条 junction" 'Green'
} else {
  Show "    标记不存在（无需处理）" 'DarkGray'
}

if ($Old -ne $New) {
  Show "[4/4] 部署根路径变了 -> 改写 AI 会话目录名" 'Cyan'
  $mig = Join-Path $New 'scripts\migrate-sessions.ps1'
  if (Test-Path $mig) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $mig -DshHome (Join-Path $New 'dsh-home') -OldRoot $Old -NewRoot $New -WorkspaceRel 'data\workspace' -Apply
    if ($LASTEXITCODE -ge 1) {
      Show "会话目录改写未完全成功（退出码 $LASTEXITCODE）。案件/检材/报告不受影响，仅历史会话可能索引不到。" 'Yellow'
    }
  } else {
    Show "新包缺少 scripts\migrate-sessions.ps1，会话目录名未改写（历史会话可能索引不到）" 'Yellow'
  }
} else {
  Show "[4/4] 路径相同，无需改写会话目录名" 'DarkGray'
}

# ---------- 6. 收尾指引 ----------
Show ""
Show "==============================================================" 'Cyan'
Show " 完成。接下来在新目录启动：" 'Cyan'
Show "==============================================================" 'Cyan'
Show "  cd `"$New`""
Show "  start.cmd"
Show ""
Show " 首启要重建 junction，1~3 分钟；日志出现 'dsh web:' 才算起完。"
Show ""
Show " 验收 4 项（缺一不可）："
Show "   1) 版本：浏览器打开 http://127.0.0.1:<端口>/bcp/api/version 返回 {`"version`":`"2.3`"}"
Show "   2) 账号：原 admin + 原密码能登录"
Show "   3) 案件与检材：条数与升级前一致，点开检材能看到记录数"
Show "   4) AI 会话：进案件 -> AI 分析 -> 能看到升级前的历史会话"
Show ""
Show " 全部通过后再删旧目录 $Old（它是回滚快照）。"
Show " 冷备位置：$Bak"
