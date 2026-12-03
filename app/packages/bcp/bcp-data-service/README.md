---
description: "Host service owning the embedded Python BCP engine: one managed child process behind a JSON-lines bridge, the autonomous-analysis job lifecycle, the evidence-center read model, and the /bcp page."
kind: "package-reference"
---
# BCP Data Service

## Summary

`@deepseek-ai/dsh-bcp-data-service` owns the Host `ctx.bcp` service. The Python BCP engine is vendored under `assets/engine` and launched lazily through the `subprocess` seam behind `assets/bridge/bcp_bridge.py`, a newline-delimited JSON protocol; the service keeps one child per Host, correlates replies by request id, and forwards unsolicited progress frames. It maps a caller Session to an evidence task - the model never names a task - and exposes the autonomous-analysis lifecycle (`prepare`/`startAnalysis`/`status`/`cancel`) plus the evidence-center reads. It also registers the self-contained evidence-center page at `/bcp`, whose assets are package content with no build step.

## Use this package

Mounting the plugin starts nothing; the first call spawns the engine, and disposing the plugin fiber tears the child down. The evidence task binding is per Session: `bindTask(sessionId, taskId)` records it and `taskForSession(sessionId)` resolves it, so every model-facing tool and page read addresses one task without a caller-supplied id. `prepareTask` parses an uploaded BCP archive into a task database, `startAnalysis` submits an autonomous analysis run, and `status`/`cancel` read and stop it. The reads `modules`, `browse`, `locate`, `search`, `chatPlatforms`, `chatConversations`, and `chatTimeline` back the evidence-center navigation, record table, record modal, keyword search, and chat timeline. `queryClues`, `saveClue`, `updateClueStatus`, `buildChain`, `queryChains`, `exportReport`, and `reportFile` back the clue library, event chains, and report download. `kbSearch` reads the reference knowledge base (slang dictionaries, law summaries, case experience, platform notes); it is interpretation aid, never case evidence.

The page is served beside the shipped SPA: `GET /bcp` returns `index.html`, and the `/bcp/` prefix serves `app.css`, `app.js`, and the JSON API. Both routes ask the composition's `connection.requestRejection` first when that service exists, so the page inherits the same Host/Origin and login-token fence as the shipped routes.

### Config

| Field | Default | Meaning |
|---|---|---|
| `pythonExecutable` | `python` on Windows, `python3` elsewhere | Interpreter that runs the bridge script |
| `bridgeScript` | `../assets/bridge/bcp_bridge.py` | Absolute path to the bridge entry |
| `engineRoot` | `../assets/engine` | Child working directory: the vendored engine |
| `engineEnv` | `{}` | Extra environment merged over the scrubbed parent environment (`BCP_WORK_DIR`, `LLM_API_URL`, `LLM_API_KEY`, ...) |
| `requestTimeoutMs` | `30000` | Per-request reply deadline |
| `graceMs` | `5000` | TERM-to-KILL grace for the managed child |
| `captureBytes` | `1048576` | In-memory capture cap per output stream |

### Bridge operations

`ping`, `prepareTask`, `startAnalysis`, `analysisStatus`, `cancelAnalysis`, `listTasks`, `modules`, `browse`, `locate`, `search`, `chatPlatforms`, `chatConversations`, `chatTimeline`, `queryClues`, `saveClue`, `updateClueStatus`, `buildChain`, `queryChains`, `exportReport`, `reportPath`, `kbSearch`. Every operation answers one frame keyed by request id; analysis progress arrives as unsolicited `progress` frames on the same stream.

### Page API

`GET tasks|modules|browse|locate|search|chatPlatforms|chatConversations|chatTimeline|clues|chains|report` and `POST prepare|clue|clueStatus|chain|export`. Every read takes `task`; the writes take it in the JSON body or fall back to the query string. Errors use the shared `{ error: { code, message } }` envelope with the code mapped to an HTTP status.

## Known Limitations and Deferred Work

**Deployment requirement — server timezone.** The engine parses numeric epoch timestamps as absolute UTC anchors but parses 14-digit compact and ISO strings against the **server's local timezone**. If the analysis host's timezone differs from the collection side's (a cloud VM defaulting to UTC is the common case), records from the two source shapes shift hours apart in display, deep-night anomaly bucketing, and event windows — with no warning. Until a `BCP_TZ` override lands, the analysis host must run the same timezone as the collection side (on Windows: `Set-TimeZone 'China Standard Time'`).

The page fence is only the composition's `connection.requestRejection`; per-user task ownership and a task allowlist are deferred to the deployment gateway. `POST /bcp/api/prepare` accepts a server-side `sourcePath` because evidence archives already live on the analysis host, so it reads any path the Host user can read - restrict access to `/bcp` at the gateway. Session-to-task bindings live in Host memory, so a restart requires rebinding each session. One engine child per Host serializes requests through one pipe, and Python-side analysis concurrency is bounded by the engine's `BCP_MAX_CONCURRENT`. The vendored engine needs its Python dependencies available to the configured interpreter; the bundle does not install them, and `assets/engine/requirements.txt` is the offline-install manifest (`pip download` on a connected host, `pip install --no-index --find-links` on the target). Rendered reports accumulate under the engine's report directory with no automatic retention policy.
