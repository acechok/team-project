@echo off
setlocal EnableExtensions EnableDelayedExpansion
set "ROOT=%~dp0"
cd /d "%ROOT%"
rem ROOTNS = deploy root without the trailing backslash (a trailing backslash
rem before a closing quote is parsed by PowerShell as an escaped quote)
set "ROOTNS=%ROOT:~0,-1%"

rem =====================================================================
rem BCP Forensics Suite - start
rem ---------------------------------------------------------------------
rem 1. loads config.cmd
rem 2. creates data\{workspace,uploads,logs} on first run
rem 3. creates the bcp profile plugin junctions on first run
rem 4. renders patch.template.yml into runtime\patch.yml
rem 5. launches the server in the background and waits until it listens
rem =====================================================================

call "%ROOT%config.cmd" quiet

if not exist "%ROOT%runtime\node\node.exe" (
  echo [ERROR] runtime\node\node.exe not found. The package is incomplete.
  exit /b 1
)
if not exist "%ROOT%runtime\python\python.exe" (
  echo [ERROR] runtime\python\python.exe not found. The package is incomplete.
  exit /b 1
)

rem ---- data directories (first run) -----------------------------------
for %%D in (workspace uploads logs) do (
  if not exist "%ROOT%data\%%D" mkdir "%ROOT%data\%%D"
)

rem ---- disk watermark ----------------------------------------------------
rem Evidence dbs, WAL journals and logs all grow on the deploy drive. Below
rem 5 GB the suite still starts (existing jobs may finish), but the operator
rem must see the warning before SQLite writes start failing mid-transaction.
rem Robustness: AV-injected "ANOMALY: use of REX.W" noise can corrupt the
rem captured stdout, so (a) only a pure numeric token is accepted and (b) a
rem failed/unparseable probe degrades to a warning instead of a bogus value.
rem ---- disk watermark (all parsing inside PowerShell; cmd never converts) --
rem Evidence dbs, WAL journals and logs all grow on the deploy drive. Below
rem 5 GB the suite still starts (existing jobs may finish), but the operator
rem must see the warning before SQLite writes start failing mid-transaction.
rem Design: the probe itself validates the number and prints ready-made
rem messages, so AV-injected console noise ("ANOMALY: use of REX.W") can
rem never leak into a cmd-side value conversion again.
set "FREE_GB="
for /f "delims=" %%L in ('powershell -NoProfile -Command "$d=Get-PSDrive -Name ($env:ROOT.Substring(0,1)) -ErrorAction SilentlyContinue; if($d -eq $null){exit 1}; $gb=[math]::Round($d.Free/1GB,1); if($gb -lt 5){Write-Output ('LOW|'+$gb)}else{Write-Output ('OK|'+$gb)}" 2^>nul') do set "FREE_LINE=%%L"
for /f "tokens=1,2 delims=|" %%A in ("%FREE_LINE%") do (
  set "FREE_VERDICT=%%A"
  set "FREE_GB=%%B"
)
if not "%FREE_VERDICT%"=="OK" if not "%FREE_VERDICT%"=="LOW" (
  echo [WARN] Could not read free disk space on %ROOT:~0,2% - check manually.
  goto disk_done
)
echo Free disk space on %ROOT:~0,2% : %FREE_GB% GB
if "%FREE_VERDICT%"=="LOW" (
  echo [WARN] Less than 5 GB free. Imports and analysis writes may fail.
  echo        Free space or move the deployment to a larger volume.
)
:disk_done

rem ---- rebuild node_modules junctions from manifest (first run) ---------
rem The zip cannot carry NTFS junctions; scripts\links.txt + this restore
rem step recreate the ~9000 pnpm links (no admin rights needed).
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\restore-links.ps1" -AppRoot "%ROOTNS%\app"
if errorlevel 1 (
  echo [ERROR] node_modules junction restore reported failures. See message above.
  pause
  exit /b 1
)

rem ---- bcp profile seed (first run) --------------------------------------
rem The zip cannot ship dsh-home (accounts/audit/model-config runtime state),
rem but app-boot refuses to start without a valid profile dir ("profile bcp
rem does not exist"). Seed the four static profile files from templates on
rem first run; LLM providers are deliberately NOT seeded — the base route is
rem mirrored from config.cmd at startup, and model-page saves are runtime
rem writes into cordis.patch.yml by the host itself.
if not exist "%ROOT%dsh-home\profiles\bcp\package.json" (
  echo [INIT] First run: seeding bcp profile files...
  if not exist "%ROOT%dsh-home\profiles\bcp" mkdir "%ROOT%dsh-home\profiles\bcp"
  copy /y "%ROOT%scripts\profile-seed\package.json" "%ROOT%dsh-home\profiles\bcp\" >nul
  copy /y "%ROOT%scripts\profile-seed\cordis.yml" "%ROOT%dsh-home\profiles\bcp\" >nul
  copy /y "%ROOT%scripts\profile-seed\pnpm-workspace.yaml" "%ROOT%dsh-home\profiles\bcp\" >nul
  copy /y "%ROOT%scripts\profile-seed\cordis.patch.yml" "%ROOT%dsh-home\profiles\bcp\" >nul
)

rem ---- bcp profile plugin junctions (rebuilt every start; self-healing) --
set "PROFILE_NM=%ROOT%dsh-home\profiles\bcp\node_modules\@deepseek-ai"
if not exist "%PROFILE_NM%" mkdir "%PROFILE_NM%"
if exist "%PROFILE_NM%\dsh-bcp-bundle" rmdir "%PROFILE_NM%\dsh-bcp-bundle"
mklink /J "%PROFILE_NM%\dsh-bcp-bundle" "%ROOT%app\packages\bcp\bcp-bundle" >nul
if exist "%PROFILE_NM%\dsh-bcp-data-service" rmdir "%PROFILE_NM%\dsh-bcp-data-service"
mklink /J "%PROFILE_NM%\dsh-bcp-data-service" "%ROOT%app\packages\bcp\bcp-data-service" >nul
if exist "%PROFILE_NM%\dsh-bcp-forensics-tool" rmdir "%PROFILE_NM%\dsh-bcp-forensics-tool"
mklink /J "%PROFILE_NM%\dsh-bcp-forensics-tool" "%ROOT%app\packages\bcp\bcp-forensics-tool" >nul
if exist "%PROFILE_NM%\dsh-client-ui-forensics-nav" rmdir "%PROFILE_NM%\dsh-client-ui-forensics-nav"
mklink /J "%PROFILE_NM%\dsh-client-ui-forensics-nav" "%ROOT%app\packages\client\ui-forensics-nav" >nul

rem ---- render the patch overlay ----------------------------------------
powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\render-patch.ps1" -Root "%ROOTNS%" -Template "%ROOT%patch.template.yml" -Out "%ROOT%runtime\patch.yml" -LlmApiUrl "%LLM_API_URL%" -LlmApiKey "%LLM_API_KEY%" -LlmModel "%LLM_MODEL%" -LlmChatBaseUrl "%LLM_CHAT_BASE_URL%" -LlmChatContextLength "%LLM_CHAT_CONTEXT_LENGTH%" -LlmChatMaxTokens "%LLM_CHAT_MAX_TOKENS%"
if errorlevel 1 (
  echo [ERROR] patch rendering failed. Check config.cmd values.
  exit /b 1
)

rem ---- port availability ------------------------------------------------
set "PORT_BUSY="
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%BCP_PORT% .*LISTENING"') do (
  set "PORT_BUSY=%%P"
)
if defined PORT_BUSY (
  echo [ERROR] TCP port %BCP_PORT% is already in use by PID %PORT_BUSY%.
  echo         Stop that process first ^(e.g. run stop.cmd, or another
  echo         instance is still running^), or set BCP_PORT in config.cmd.
  exit /b 1
)

rem ---- environment ------------------------------------------------------
rem Bundled runtimes first on PATH; isolated DSH_HOME inside the package.
set "PATH=%ROOT%runtime\node;%ROOT%runtime\python;%PATH%"
set "DSH_HOME=%ROOT%dsh-home"
rem Default dsh sandbox to danger-full-access: uploaded pdf/docx attachments
rem live under DSH_HOME (outside the case workspace); workspace-write makes the
rem AI hit a per-call approval popup on every read. danger-full-access drops the
rem popup (approval policy flips to 'never'). Overridable in config.cmd or env.
if not defined DSH_PERMISSION_MODE set "DSH_PERMISSION_MODE=danger-full-access"
if defined LLM_API_KEY set "DEEPSEEK_API_KEY=%LLM_API_KEY%"

rem ---- optional trusted hosts -------------------------------------------
set "TRUSTED_ARGS="
for %%H in (%BCP_TRUSTED_HOSTS%) do set "TRUSTED_ARGS=!TRUSTED_ARGS! --trusted-host %%H"

rem ---- launch (background, log to data\logs\server.log) -----------------
if not exist "%ROOT%data\logs\server.log" type nul > "%ROOT%data\logs\server.log"
pushd "%ROOT%app"
start "bcp-server" /MIN cmd /c "node --import tsx/esm apps/cli/src/bin.ts --profile bcp --patch ""%ROOT%runtime\patch.yml"" --port %BCP_PORT% --host %BCP_HOST%!TRUSTED_ARGS! --no-open >> ""%ROOT%data\logs\server.log"" 2>&1"
popd

echo Server is starting on port %BCP_PORT%, waiting for readiness...

rem ---- readiness probe 1: TCP level (port bound) ------------------------
powershell -NoProfile -Command "$deadline=(Get-Date).AddSeconds(180); while((Get-Date) -lt $deadline){ $c=New-Object Net.Sockets.TcpClient; try{ $c.Connect('127.0.0.1',%BCP_PORT%); if($c.Connected){ $c.Close(); exit 0 } }catch{} finally{ $c.Dispose() }; Start-Sleep -Seconds 2 } exit 1"
if errorlevel 1 (
  echo [ERROR] Server did not bind TCP %BCP_PORT% within 180 s.
  echo         Inspect the log: data\logs\server.log
  exit /b 1
)

rem ---- readiness probe 2: HTTP level (auth + plugin routes registered) --
rem The port can accept connections a few seconds before the HTTP handler
rem tree (and the bcp plugin's routes) is live; a user who opens the page in
rem that window would see a bare 401. Poll until /bcp/login answers with any
rem HTTP status - any response at all means the handler is up.
powershell -NoProfile -Command "$deadline=(Get-Date).AddSeconds(240); while((Get-Date) -lt $deadline){ try { $r=Invoke-WebRequest -Uri ('http://127.0.0.1:%BCP_PORT%/bcp/login') -UseBasicParsing -TimeoutSec 3; if($r.StatusCode -ge 200){ exit 0 } } catch { if($_.Exception.Response -ne $null){ exit 0 } }; Start-Sleep -Seconds 2 } exit 1"
if errorlevel 1 (
  echo [ERROR] HTTP endpoint did not become ready within 240 s.
  echo         Inspect the log: data\logs\server.log
  exit /b 1
)

echo.
echo ============================================================
echo  BCP Forensics Suite is running.
if "%BCP_HOST%"=="127.0.0.1" (
  echo  Open:  http://localhost:%BCP_PORT%/
) else (
  echo  Open:  http://%BCP_HOST%:%BCP_PORT%/   ^(local^)
  echo         http://localhost:%BCP_PORT%/ may also work on this machine.
)
if defined BCP_LAUNCH_TOKEN (
  echo.
  echo  Fixed entry URL ^(bookmark this one, it survives restarts^):
  if "%BCP_HOST%"=="127.0.0.1" (
    echo    http://localhost:%BCP_PORT%/?token=%BCP_LAUNCH_TOKEN%
  ) else (
    echo    http://%BCP_HOST%:%BCP_PORT%/?token=%BCP_LAUNCH_TOKEN%
  )
)
echo  Stop:  run stop.cmd
echo  Log:   data\logs\server.log
echo ============================================================
exit /b 0
