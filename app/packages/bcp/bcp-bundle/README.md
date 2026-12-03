---
description: "The BCP electronic-evidence platform bundled as one dsh profile: the embedded engine service, the forensic agent preset, and the evidence-center page."
kind: "bundle-reference"
---
# BCP Bundle

## Summary

`@deepseek-ai/dsh-bcp-bundle` is the BCP electronic-evidence platform as a single dsh profile bundle. Its substance is `cordis.patch.yml` (the engine service plus the default preset selection) and `presets/bcp.patch.yml` (the offline `bcp` agent), declared by the `dsh.bundle.patch` manifest field and resolved by the profile composer. It carries no runtime API. Loading the bundle gives a deployment the embedded BCP engine, the `bcp` analyst preset, and the `/bcp` evidence-center page; the analyst's only write/execute surface is the BCP engine tools, which keeps an intranet deployment free of outbound calls and file mutation.

## Use this package

The bundle sets `agent-preset-registry.default` to `bcp`, so sessions created after loading use the forensic analyst. The preset is offline: no web tools, and filesystem access is read-only. Loading the `bcp-data-service` row starts nothing; the engine spawns on first use and is one managed Python child per Host.

### Deployment configuration

| Entry | Default | Meaning |
|---|---|---|
| `bcp-data-service.config.pythonExecutable` | `python` on Windows, `python3` elsewhere | Interpreter for the bridge |
| `bcp-data-service.config.engineEnv` | `{}` | Environment merged over the scrubbed parent environment; set `BCP_WORK_DIR`, `BCP_UPLOAD_DIR`, `BCP_LOG_DIR`, and the `LLM_API_URL`/`LLM_API_KEY`/`LLM_MODEL` endpoint keys at deployment |

For an intranet deployment, set `engineEnv.LLM_API_URL` to the internal DeepSeek-compatible endpoint and `engineEnv.LLM_API_KEY` to its key; the engine then inherits them for analysis. When no key is configured the engine degrades to local rule-based analysis without failing.

### Intranet offline deployment

Prepare everything on a connected machine whose OS, CPU architecture and Python minor version match the target host, then carry the workspace and the wheelhouse in.

1. **Node/pnpm** — the repository requires Node `^22.19.0 || >=24.0.0` and `pnpm@11.28.5`. Install both offline (Node MSI/tarball, `corepack enable`), then run `pnpm install --frozen-lockfile && pnpm build` on the connected machine. Ship the workspace with `node_modules/` and the built `dist/` directories; the target only runs `dsh plugin --profile bcp add file:<path>` and `dsh --profile bcp web`.
2. **Python engine** — the bridge needs `packages/bcp/bcp-data-service/assets/engine/requirements.txt`. Build the wheelhouse connected: `python -m pip download -r requirements.txt -d wheelhouse`; install on the target: `python -m venv <venv>` then `python -m pip install --no-index --find-links <wheelhouse> -r requirements.txt`. Point `bcp-data-service.config.pythonExecutable` at that venv's interpreter. `sqlite-vec` and `numpy` are optional; without them vector retrieval degrades to literal retrieval.
3. **Model endpoint** — set `engineEnv.LLM_API_URL`/`LLM_API_KEY`/`LLM_MODEL` to the intranet vLLM or Ollama deployment, and `BCP_WORK_DIR`/`BCP_UPLOAD_DIR`/`BCP_LOG_DIR` to writable locations outside the package directory.
4. **Load and verify** — the page at `/bcp` should list no tasks until an evidence package is prepared; `GET /bcp/api/tasks` and a bridge `ping` are the cheapest health checks.

### Concurrency characteristics

One engine child serves a Host, so bridge requests are answered over a single pipe. The bridge dispatches each frame independently and replies by request id; an 80-request pipelined mix of `browse`/`search`/`locate`/`queryClues`/`queryChains`/`kbSearch`/`modules`/`ping` completed without cross-talk or duplicated replies. Parsing and analysis concurrency is bounded by the engine's `BCP_MAX_CONCURRENT` (default 5); multi-user isolation comes from dsh Sessions plus per-task databases, with ownership enforcement left to the gateway.

## Known Limitations and Deferred Work

The bundle is the integration unit; the engine's Python dependencies are not installed by it and must be present for the configured interpreter. The evidence task truth lives in the engine's on-disk task databases under `BCP_WORK_DIR`, so restarts of the bundle alone do not lose parsed tasks, but the in-memory Session-to-task bindings are lost and must be rebound. Multi-user ownership and per-user task isolation are left to the deployment gateway. Vector retrieval and knowledge-base search autoskip when no embedding endpoint is configured, degrading to literal and rules-based retrieval.