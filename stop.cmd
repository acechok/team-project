@echo off
setlocal EnableExtensions EnableDelayedExpansion
set "ROOT=%~dp0"
call "%ROOT%config.cmd" quiet

echo Stopping BCP Forensics Suite on TCP port %BCP_PORT% ...

set "PIDS="
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%BCP_PORT% .*LISTENING"') do (
  echo !PIDS! | findstr /C:"%%P" >nul || set "PIDS=!PIDS! %%P"
)

if not defined PIDS (
  echo No process is listening on port %BCP_PORT%; nothing to stop.
  exit /b 0
)

for %%P in (%PIDS%) do (
  echo Killing tree of PID %%P ...
  taskkill /T /F /PID %%P >nul 2>&1
)

rem Fall back to PowerShell if taskkill left anything listening
set "STILL="
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%BCP_PORT% .*LISTENING"') do set "STILL=%%P"
if defined STILL (
  echo taskkill incomplete, forcing via PowerShell ...
  powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort %BCP_PORT% -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { taskkill /T /F /PID $_ | Out-Null; Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }"
)

echo Stopped.
exit /b 0
