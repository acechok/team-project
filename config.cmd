@echo off
rem =====================================================================
rem BCP Forensics Suite - configuration
rem ---------------------------------------------------------------------
rem Edit the values below with Notepad. Keep the surrounding quotes.
rem All paths are derived from the deploy root automatically by start.cmd.
rem =====================================================================

rem ---- Web service -----------------------------------------------------
rem TCP port of the web UI. Default 3080.
if not defined BCP_PORT set "BCP_PORT=3082"

rem Bind address.
rem   * Local access on this machine only: leave 127.0.0.1
rem   * Access from other machines on the intranet: set this to ONE
rem     concrete IPv4 address of this machine's LAN interface, e.g.
rem         set "BCP_HOST=192.168.110.61"
rem     Wildcards (0.0.0.0 / ::) are rejected by the server on purpose.
if not defined BCP_HOST set "BCP_HOST=127.0.0.1"

rem Optional extra hostnames the browser may use to reach the server
rem (space separated). The bound IP itself is always trusted. Only needed
rem when clients reach the server through a DNS name / reverse proxy.
rem Example: set "BCP_TRUSTED_HOSTS=forensics.corp.local"
if not defined BCP_TRUSTED_HOSTS set "BCP_TRUSTED_HOSTS="

rem ---- Fixed launch token ----------------------------------------------
rem The URL that first opens the system carries a one-time token. By default
rem that token changes on every restart, so the URL in server.log changes
rem too. Intranet machines that reboot daily can pin ONE permanent token
rem here: the entry URL below then never changes - bookmark it once.
rem   * Must stay base64 text without + / = characters, at least 43 chars.
rem   * To rotate it, generate a new one with:
rem       node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
rem Leave EMPTY to keep a fresh random token on every start (old behavior).
if not defined BCP_LAUNCH_TOKEN set "BCP_LAUNCH_TOKEN=HnllgChLE83niMUa96yi-x-cbycCMjKUxWRCq26qc58"

rem ---- LLM endpoint (OpenAI-compatible, intranet model gateway) --------
rem Engine endpoint: only scheme + host[:port], no path. The engine appends
rem /chat/completions itself.
rem Zhipu GLM: base carries the full /api/paas/v4 path (no /v1 suffix ->
rem the auto-append below would add /v1; pin both values explicitly).
if not defined LLM_API_URL set "LLM_API_URL=https://open.bigmodel.cn/api/paas/v4"

rem API key for the endpoint. Fill in your intranet gateway key here.
if not defined LLM_API_KEY set "LLM_API_KEY=7657ccd13b634de3b0ad3fc04446e6e1.vpH0H7zJpXrsqG5Z"

rem Model name requested by the engine and by the chat session.
rem glm-5.3-flash rejected by this key (code 1113 insufficient balance);
rem glm-4-flash is the only model the key can currently call.
if not defined LLM_MODEL set "LLM_MODEL=glm-4-flash"

rem Chat session provider base URL (web chat route). Must be the FULL base
rem including the version path when the gateway wants one (e.g. both
rem LLM_API_URL and this value end with /v1). Auto-append below only when
rem LLM_API_URL has no version path, so the two chains can never disagree:
rem   summary  reads LLM_API_URL        -> <LLM_API_URL>/chat/completions
rem   chat     reads LLM_CHAT_BASE_URL  -> <LLM_CHAT_BASE_URL>/chat/completions
rem (The old blind "%LLM_API_URL%/v1" append made /v1-in-URL deployments hit
rem /v1/v1/chat/completions on the chat side - summary worked, chat 404'd.)
if not defined LLM_CHAT_BASE_URL (
  set "LLM_CHAT_BASE_URL=%LLM_API_URL%"
  if "%LLM_API_URL:~-3%" NEQ "/v1" if "%LLM_API_URL:~-3%" NEQ "/v4" set "LLM_CHAT_BASE_URL=%LLM_API_URL%/v1"
)

rem The deployment default chat route's real window/output caps. The old
rem build hardcoded 131072/32768 for the invisible "DeepSeek" default route,
rem which misdescribed conservative gateways (the host budgets output as
rem window - input; an overstated window silently truncates long turns).
rem Ask your gateway admin for the two real numbers and fill them here;
rem model profiles created on the model page carry their own values.
if not defined LLM_CHAT_CONTEXT_LENGTH set "LLM_CHAT_CONTEXT_LENGTH=128000"
if not defined LLM_CHAT_MAX_TOKENS set "LLM_CHAT_MAX_TOKENS=4096"

rem ---- Multi-user resource caps (optional) -----------------------------
rem Resident per-task caches in the data bridge. The store pool keeps
rem per-task sqlite connections open; evicted tasks must pay a full
rem reopen (WAL setup + migration + index backfill) on their next visit,
rem which shows up as "occasionally slow case loading". The default is
rem sized for ~20 concurrent accounts on a 16GB machine: 16 slots cost
rem ~3.2GB worst-case upper bound, well below actual use (module counts
rem are now materialized, so slots are lighter than the estimate).
rem One cache slot is ~tens of MB. Touch these only if the box runs out
rem of memory (lower them) or users report "results recompute after
rem revisiting" (raise STORES_CAP first). Memory budget details:
rem README-部署.md, section "内存预算".
if not defined BCP_STORES_CAP set "BCP_STORES_CAP=16"
if not defined BCP_CACHE_CAP set "BCP_CACHE_CAP=96"

rem ---- Import concurrency ----------------------------------------------
rem Packages entering the parse engine at the same time. Parsing is the
rem CPU/disk-heavy phase; serial-by-default protects throughput of the
rem running import and keeps per-package latency stable. 2 overlaps two
rem imports nicely on a 4-core SSD box (typical ~20-account deployment);
rem keep 1 only on HDD or when a single huge package monopolizes the disk.
rem Hard cap is 4 (enforced server-side).
if not defined BCP_IMPORT_CONCURRENCY set "BCP_IMPORT_CONCURRENCY=2"

rem ---- Disk precheck (P0-8) --------------------------------------------
rem Library bytes as a multiple of the source package. 120 was calibrated on
rem TEXT-ONLY packages (4 MB zip -> 400 MB db). Real forensic packages are
rem mostly photos/videos, which are copied to media storage 1:1 with ZERO
rem growth - only the small .bcp text files inside grow ~100x. A 635 MB
rem package (82% mp4) needs ~5 GB, not 79 GB, so the default refused valid
rem media packages on small disks. 10 covers text-only packages on disks
rem with >= ~2.5 GB free (the 2 GB reserve below absorbs the rest).
rem Tune: raise toward 120 only if disks are large and you want max safety.
if not defined BCP_DISK_FACTOR set "BCP_DISK_FACTOR=10"

rem ---------------------------------------------------------------------
if "%~1"=="quiet" exit /b 0

echo Current configuration:
echo   BCP_PORT            = %BCP_PORT%
echo   BCP_HOST            = %BCP_HOST%
echo   BCP_TRUSTED_HOSTS   = %BCP_TRUSTED_HOSTS%
if defined BCP_LAUNCH_TOKEN (echo   BCP_LAUNCH_TOKEN    = ^(set, fixed entry URL^)) else echo   BCP_LAUNCH_TOKEN    = ^(EMPTY - new token each start^)
echo   LLM_API_URL         = %LLM_API_URL%
if defined LLM_API_KEY (echo   LLM_API_KEY         = ^(set, hidden^)) else echo   LLM_API_KEY         = ^(EMPTY - edit config.cmd^)
echo   LLM_MODEL           = %LLM_MODEL%
echo   LLM_CHAT_BASE_URL   = %LLM_CHAT_BASE_URL%
echo   LLM_CHAT_CONTEXT    = %LLM_CHAT_CONTEXT_LENGTH% / max out %LLM_CHAT_MAX_TOKENS%
echo   BCP_STORES_CAP      = %BCP_STORES_CAP%   (resident task stores, memory budget in README)
echo   BCP_CACHE_CAP       = %BCP_CACHE_CAP%   (per-task answer cache slots)
echo   BCP_IMPORT_CONCURRENCY = %BCP_IMPORT_CONCURRENCY%   (packages parsing at once, cap 4)
rem Import deadline (ms). Left unset the service uses 1800000 (30 min); set it
rem here, not in runtime\patch.yml, when one very large package needs longer.
if defined BCP_PREPARE_TIMEOUT_MS (echo   BCP_PREPARE_TIMEOUT_MS = %BCP_PREPARE_TIMEOUT_MS%) else echo   BCP_PREPARE_TIMEOUT_MS = ^(default 1800000^)
rem Queue deadline (ms) is a separate knob: it bounds how long a package may
rem wait for the import gate (default 1800000). Raise it only when several
rem large packages are queued back to back on purpose.
if defined BCP_IMPORT_QUEUE_TIMEOUT_MS (echo   BCP_IMPORT_QUEUE_TIMEOUT_MS = %BCP_IMPORT_QUEUE_TIMEOUT_MS%) else echo   BCP_IMPORT_QUEUE_TIMEOUT_MS = ^(default 1800000^)
rem Disk precheck before an import (P0-8). The factor below (BCP_DISK_FACTOR=10)
rem is calibrated for real packages that are mostly photos/videos: media is
rem copied 1:1 with zero growth, only the small .bcp text files grow ~100x.
rem (The old 120 was measured on text-only packages: 4 MB zip -> 400 MB db.)
rem A package is refused up front - with the numbers spelled out - when free
rem space cannot cover factor x source + reserve(2048 MB).
if defined BCP_DISK_FACTOR (echo   BCP_DISK_FACTOR      = %BCP_DISK_FACTOR%) else echo   BCP_DISK_FACTOR      = ^(default 10^)
rem Free space to keep after an import, in MB. Default 2048.
if defined BCP_DISK_RESERVE_MB (echo   BCP_DISK_RESERVE_MB  = %BCP_DISK_RESERVE_MB%) else echo   BCP_DISK_RESERVE_MB  = ^(default 2048^)
echo.
echo Edit this file (config.cmd) in Notepad to change values.
exit /b 0
