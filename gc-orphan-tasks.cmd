@echo off
rem =====================================================================
rem BCP Forensics Suite - disk health check
rem ---------------------------------------------------------------------
rem Lists orphan evidence dbs (left behind by an interrupted parse) and
rem flags half-parsed evidence that is registered but incomplete.
rem
rem   gc-orphan-tasks.cmd            list only (safe, default)
rem   gc-orphan-tasks.cmd --delete   also delete the orphan db files
rem
rem Port / token / account are inherited from config.cmd. If the admin
rem password was changed, pass it: gc-orphan-tasks.cmd --pass yourpassword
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
node "%ROOT%\scripts\gc-orphan-tasks.mjs" %*
exit /b %ERRORLEVEL%
