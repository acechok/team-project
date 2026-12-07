@echo off
rem =====================================================================
rem BCP forensics server launcher for Task Scheduler (survives agent
rem sessions / console logoff). All paths are derived from this file's
rem own location - no hardcoded drive letters, relocation-safe.
rem The launch token and API key are read from config.cmd (single source
rem of truth); edit config.cmd, not this file.
rem =====================================================================
setlocal EnableExtensions
set "ROOT=%~dp0"
set "ROOTNS=%ROOT:~0,-1%"
call "%ROOT%config.cmd" quiet
if not defined BCP_PORT set "BCP_PORT=3082"
if not defined BCP_HOST set "BCP_HOST=127.0.0.1"
if defined LLM_API_KEY set "DEEPSEEK_API_KEY=%LLM_API_KEY%"
set "DSH_HOME=%ROOT%dsh-home"
rem Default dsh sandbox to danger-full-access: uploaded pdf/docx attachments
rem live under DSH_HOME (outside the case workspace), so workspace-write makes
rem the AI hit a per-call approval popup on every read. danger-full-access drops
rem the popup (approval policy flips to 'never'). Overridable in config.cmd.
if not defined DSH_PERMISSION_MODE set "DSH_PERMISSION_MODE=danger-full-access"
set "PATH=%ROOT%runtime\node;%ROOT%runtime\python;%PATH%"
set "NO_PROXY=127.0.0.1,localhost,::1"
if not exist "%ROOT%data\logs" mkdir "%ROOT%data\logs"
cd /d "%ROOT%app"
"%ROOT%runtime\node\node.exe" --import tsx/esm apps/cli/src/bin.ts --profile bcp --patch "%ROOT%runtime\patch.yml" --port %BCP_PORT% --host %BCP_HOST% --no-open 1>> "%ROOT%data\logs\server.log" 2>> "%ROOT%data\logs\server.err.log"
