---
description: "Model-facing BCP forensic tools over the Host ctx.bcp engine service: autonomous analysis lifecycle plus the clue library and event chains, all bound to the calling Session's evidence task."
kind: "package-reference"
---
# BCP Forensics Tool

## Summary

`@deepseek-ai/dsh-bcp-forensics-tool` registers the BCP tools in the mounting scope, so an agent preset decides which agents receive them. The calling Agent's Session resolves the evidence task through `ctx.bcp.taskForSession` - the model never supplies a task id - and every tool returns a `oneOf([success, error])` value instead of throwing, with the stable `{ code, message }` envelope for refusals. The analyzer behind `bcp_run_analysis` is the engine's original self-directed loop: it chooses modules, keywords, and its own stopping point; the tool only submits it and returns the accepted job.

## Use this package

| Tool | Purpose |
|---|---|
| `bcp_run_analysis` | Submit one autonomous analysis over the bound evidence; `focus`/`mode`/`modules` optionally steer it; returns the accepted job immediately |
| `bcp_analysis_status` | Read one job's status, phase, percent, latest finding, report id, and clue count |
| `bcp_analysis_cancel` | Cancel one job; persisted clues are preserved |
| `bcp_query_clues` | Page the clue library by type, grade, review status, keyword, or cited record |
| `bcp_save_clue` | File one clue anchored to existing records; two or more modules count as 多证据印证 |
| `bcp_build_chain` | Assemble one crime-event chain (who, where, when, what) over saved clue ids |
| `bcp_export_report` | Write an HTML/Markdown/JSON report file: `content` is model-authored per the user's request (no fixed template); omitting `content` renders the legacy clue-library template; result gives a downloadable path/URL |
| `bcp_kb_search` | Search the reference knowledge base (slang, law, case experience, platform notes); reference only, never evidence |

The trigger and write tools declare no `isConcurrencySafe`, so they are exclusive by default; the query tools only read and have no side effects. Each tool checks `exec.signal.aborted` before calling the service and maps an unexpected failure to a stable `internal_error`, never to an exception the model must parse.

## Known Limitations and Deferred Work

The fine-grained retrieval tools are deliberately absent: browsing and keyword search belong to the evidence-center page, and `bcp_run_analysis` calls the whole autonomous loop rather than a step sequence the model assembles. `bcp_save_clue` only accepts record ids that already exist in the task, so a model cannot invent evidence; it refuses unknown ids with `record_not_found`. Clue types are free-form Chinese labels rather than a closed enum, matching the engine and investigators; a caller filtering by `clue_type` must use the label the clue actually carries. Progress is polled through `bcp_analysis_status`; there is no push notification to the model, and the page's live progress is a separate channel.
