@echo off
rem =====================================================================
rem BCP Forensics Suite - service wrapper (NSSM runs THIS, not start.cmd)
rem ---------------------------------------------------------------------
rem start.cmd brings the server up and returns; a console service needs a
rem process that stays alive so NSSM can monitor it. This wrapper:
rem   1. runs start.cmd (junctions, patch render, launch, readiness probes)
rem   2. then keeps watching the HTTP endpoint while the server lives
rem   3. exits when the server dies -> NSSM restarts the whole wrapper
rem =====================================================================
setlocal EnableExtensions EnableDelayedExpansion
set "ROOT=%~dp0..\.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"
call "%ROOT%config.cmd" quiet

echo [%date% %time%] service wrapper: starting suite...
call "%ROOT%start.cmd"
if errorlevel 1 (
  echo [%date% %time%] service wrapper: start.cmd failed; exiting so NSSM restarts.
  exit /b 1
)

rem Readiness passed inside start.cmd; now babysit. Poll every ~6 s; the
rem same HTTP-level check start.cmd uses (any response = handler alive).
:watch
powershell -NoProfile -Command "$deadline=(Get-Date).AddSeconds(30); while((Get-Date) -lt $deadline){ try { $r=Invoke-WebRequest -Uri ('http://127.0.0.1:%BCP_PORT%/bcp/login') -UseBasicParsing -TimeoutSec 3; if($r.StatusCode -ge 200){ exit 0 } } catch { if($_.Exception.Response -ne $null){ exit 0 } }; Start-Sleep -Seconds 3 } exit 1"
if errorlevel 1 (
  echo [%date% %time%] service wrapper: server stopped answering; exiting for restart.
  exit /b 1
)
timeout /t 5 /nobreak >nul
goto :watch
