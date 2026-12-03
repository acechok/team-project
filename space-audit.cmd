@echo off
rem =====================================================================
rem BCP Forensics Suite - disk audit / old data cleanup
rem ---------------------------------------------------------------------
rem Read-only by default. Nothing is deleted unless you pass --clean.
rem
rem   space-audit.cmd                      audit only (safe, default)
rem   space-audit.cmd --top 20             also list the 20 biggest files
rem   space-audit.cmd --clean uploads      drop upload cache (re-importable)
rem   space-audit.cmd --clean snapshots    keep newest N clue snapshots
rem   space-audit.cmd --clean reports      keep newest N reports per task
rem   space-audit.cmd --clean all          all three of the above
rem   space-audit.cmd --vacuum             reclaim db holes (service must be stopped)
rem
rem Keeps: BCP_SNAP_KEEP (default 2), BCP_REPORT_KEEP (default 3).
rem =====================================================================
setlocal EnableExtensions
set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"

call "%ROOT%\config.cmd" quiet
if not exist "%ROOT%\runtime\node\node.exe" (
  echo [ERROR] runtime\node\node.exe not found. The package is incomplete.
  exit /b 1
)

set "PATH=%ROOT%\runtime\node;%PATH%"
node "%ROOT%\scripts\space-audit.mjs" %*
exit /b %ERRORLEVEL%
