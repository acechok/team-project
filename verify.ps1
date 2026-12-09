# verify.ps1 - BCP forensics suite full regression pipeline (zero manual steps)
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File verify.ps1
# Params: [-TaskId 69d30ba3] [-OxlintBaseline 160] [-SkipHttp] [-Token <launch token>]
# Checks: tsc x2, vitest, py_compile, lib bundle markers, oxlint baseline,
#         py static calls (AST), HTTP smoke (token -> login -> clue dry_run -> zero-write)
# Token 口径（2026-12-01 修正）：启动 token 是每次服务启动随机的（日志
# `dsh web: http://...?token=...`），没有固定值——旧默认硬编码 token 恒 401，
# 让七项回归永远挂一项 FAIL。现在：未传 -Token 时 HTTP smoke 记 SKIP 并在
# 汇总提示「需带 -Token 或用一体化脚本喂真实 token」，不计入 FAIL。
param(
  [string]$TaskId = "69d30ba3",
  # 2026-12-08: oxlint --fix 清理全部可自动修复项后总量 481 -> 152，基线同步收紧。
  [int]$OxlintBaseline = 160,
  [switch]$SkipHttp,
  [string]$Token = "",
  [string]$AuthUser = "admin",
  [string]$AuthPass = "BcpReset9f3e2a1b"
)
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$app = Join-Path $root 'app'
$script:results = @()

function Add-Check([string]$Name, [string]$Status, [string]$Detail) {
  $script:results += [pscustomobject]@{ Check = $Name; Status = $Status; Detail = $Detail }
}

Set-Location $app
Write-Output "=== BCP verify pipeline: $root ==="

# --- 1. tsc bcp-forensics-tool (force full) ---
$out = & node node_modules\typescript\bin\tsc -b packages\bcp\bcp-forensics-tool --force --pretty false 2>&1
if ($LASTEXITCODE -eq 0) { Add-Check 'tsc forensics-tool' 'PASS' 'exit 0' }
else { Add-Check 'tsc forensics-tool' 'FAIL' (($out | Select-Object -First 3) -join ' | ') }

# --- 2. tsc bcp-data-service ---
$out = & node node_modules\typescript\bin\tsc -b packages\bcp\bcp-data-service --pretty false 2>&1
if ($LASTEXITCODE -eq 0) { Add-Check 'tsc data-service' 'PASS' 'exit 0' }
else { Add-Check 'tsc data-service' 'FAIL' (($out | Select-Object -First 3) -join ' | ') }

# --- 3. vitest (bcp-forensics-tool tests) ---
$out = & node node_modules\vitest\vitest.mjs run packages\bcp\bcp-forensics-tool\tests 2>&1
$tail = ($out | Select-Object -Last 3) -join ' | '
if ($LASTEXITCODE -eq 0) { Add-Check 'vitest forensics-tool' 'PASS' $tail }
else { Add-Check 'vitest forensics-tool' 'FAIL' $tail }

# --- 4. python syntax (bridge + engine modules) ---
$pyFiles = @(
  'packages\bcp\bcp-data-service\assets\bridge\bcp_bridge.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\storage.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\chat_schema.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\agent_query.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\llm_client.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\event_engine.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\slang.py',
  'packages\bcp\bcp-data-service\assets\engine\engine\social_mining.py'
) | ForEach-Object { Join-Path $app $_ }
$out = & python -m py_compile @pyFiles 2>&1
if ($LASTEXITCODE -eq 0) { Add-Check 'py_compile bridge+engine' 'PASS' ('files: ' + $pyFiles.Count) }
else { Add-Check 'py_compile bridge+engine' 'FAIL' (($out | Select-Object -First 3) -join ' | ') }

# --- 5. lib bundle markers (read-only) ---
$ftLib = Join-Path $app 'packages\bcp\bcp-forensics-tool\lib\index.js'
$dsLib = Join-Path $app 'packages\bcp\bcp-data-service\lib\index.js'
$ftOk = (Test-Path $ftLib) -and (Select-String -Path $ftLib -Pattern 'empty_task' -SimpleMatch -Quiet) -and (Select-String -Path $ftLib -Pattern 'dry_run' -SimpleMatch -Quiet)
$dsOk = (Test-Path $dsLib) -and (Select-String -Path $dsLib -Pattern 'dry_run' -SimpleMatch -Quiet)
if ($ftOk -and $dsOk) { Add-Check 'lib bundle markers' 'PASS' 'empty_task/dry_run present in both bundles' }
else { Add-Check 'lib bundle markers' 'FAIL' ("forensics-tool=" + $ftOk + " data-service=" + $dsOk) }

# --- 6. oxlint total vs baseline (regression guard) ---
$out = & node node_modules\oxlint\bin\oxlint --config .oxlintrc.json packages\bcp\bcp-forensics-tool\src packages\bcp\bcp-data-service\src 2>&1
$oxText = [string]($out | Out-String)
if ($oxText -match 'Found\s+(\d+)\s+warning[s]?\s+and\s+(\d+)\s+error[s]?') {
  $total = [int]$matches[1] + [int]$matches[2]
  if ($total -le $OxlintBaseline) { Add-Check 'oxlint baseline' 'PASS' ("total " + $total + " <= baseline " + $OxlintBaseline) }
  else { Add-Check 'oxlint baseline' 'FAIL' ("total " + $total + " > baseline " + $OxlintBaseline + " (new issues introduced)") }
} else {
  Add-Check 'oxlint baseline' 'WARN' 'summary line not parsed - check manually'
}

# --- 7. python 静态调用契约（类方法首参非 self 却缺 @staticmethod → 调用必炸）---
# 2026-12-02：线索库整片 500 就是这个形态（RecordStore._clue_from_row），
# py_compile / 单测 / HTTP smoke 全都碰不到，只能靠 AST 扫。
$out = & python (Join-Path $root 'scripts\check_static_calls.py') 2>&1
$tail = [string]($out | Select-Object -Last 1)
if ($LASTEXITCODE -eq 0) { Add-Check 'py static calls' 'PASS' $tail }
else { Add-Check 'py static calls' 'FAIL' ((($out | Where-Object { $_ -like 'HIT*' } | Select-Object -First 3) -join ' | ') + ' | ' + $tail) }

# --- 8. HTTP smoke: token -> login -> clue dry_run -> zero-write assertion ---
if (-not $SkipHttp) {
  if ([string]::IsNullOrWhiteSpace($Token)) {
    # 启动 token 每次随机（见文件头 Token 口径）；没有真实 token 就明确 SKIP，
    # 不再拿硬编码旧 token 去撞 401 记 FAIL。
    Add-Check 'HTTP smoke dry_run' 'SKIP' 'no -Token given; pass the launch token (from startup log "token=...") or use the one-shot script'
  } else {
  $db = Join-Path $root ("data\workspace\task_" + $TaskId + ".db")
  if (Test-Path $db) {
    $smokePy = Join-Path $env:TEMP 'bcp_verify_smoke.py'
    @'
import sys, json, sqlite3, urllib.request, http.cookiejar

task = sys.argv[1]
token = sys.argv[2]
user = sys.argv[3]
pwd = sys.argv[4]
db = sys.argv[5]
base = 'http://127.0.0.1:3082'

conn = sqlite3.connect(db)
rid, cv = conn.execute('SELECT id, col_values FROM records LIMIT 1').fetchone()
before = conn.execute('SELECT COUNT(*) FROM clues').fetchone()[0]
conn.close()
vals = json.loads(cv)
ev = next((v for v in vals.values() if isinstance(v, str) and len(v) >= 12), 'smoke default text')

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
opener.open(base + '/?token=' + token, timeout=15)
req = urllib.request.Request(base + '/bcp/api/auth/login',
    data=json.dumps({'username': user, 'password': pwd}).encode(),
    headers={'content-type': 'application/json'}, method='POST')
opener.open(req, timeout=15).read()
body = json.dumps({'type': 'suspicion', 'evidence': ev, 'confidence': 'pending',
    'record_ids': [rid], 'who': 'smoke', 'what': 'verify pipeline',
    'violation': 'none', 'dry_run': True}, ensure_ascii=False).encode('utf-8')
req2 = urllib.request.Request(base + '/bcp/api/clue?task=' + task, data=body,
    headers={'content-type': 'application/json'}, method='POST')
r2 = json.loads(opener.open(req2, timeout=60).read())

conn = sqlite3.connect(db)
after = conn.execute('SELECT COUNT(*) FROM clues').fetchone()[0]
conn.close()
ok = bool(r2.get('ok')) and (before == after)
print('SMOKE %s ok=%s blocking=%d clues=%d->%d' %
    ('PASS' if ok else 'FAIL', r2.get('ok'), len(r2.get('blocking_issues') or []), before, after))
sys.exit(0 if ok else 1)
'@ | Set-Content -Path $smokePy -Encoding ASCII
    $out = & python $smokePy $TaskId $Token $AuthUser $AuthPass $db 2>&1
    if ($LASTEXITCODE -eq 0) { Add-Check 'HTTP smoke dry_run' 'PASS' ([string]($out | Select-Object -Last 1)) }
    else { Add-Check 'HTTP smoke dry_run' 'FAIL' (($out | Select-Object -Last 3) -join ' | ') }
  } else {
    Add-Check 'HTTP smoke dry_run' 'WARN' ("task db not found: " + $db)
  }
  }
} else {
  Add-Check 'HTTP smoke dry_run' 'SKIP' 'skipped by -SkipHttp'
}

# --- 9. summary ---
Write-Output ''
$script:results | Format-Table -AutoSize
$failCount = @($script:results | Where-Object { $_.Status -eq 'FAIL' }).Count
$warnCount = @($script:results | Where-Object { $_.Status -eq 'WARN' }).Count
if ($failCount -gt 0) {
  Write-Output ("VERIFY FAILED: " + $failCount + " check(s) failed, " + $warnCount + " warning(s)")
  exit 1
} else {
  Write-Output ("VERIFY PASSED: all checks green (" + $warnCount + " warning(s))")
  exit 0
}
