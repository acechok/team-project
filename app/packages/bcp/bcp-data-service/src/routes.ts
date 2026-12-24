/**
 * Evidence-center HTTP surface: one self-contained page plus the reads behind
 * it. The page is static package content, so this surface needs no client
 * build and no browser bundle: the composition's `webServer` serves it beside
 * the shipped SPA. When the composition mounts a `connection` service, every
 * route asks its `requestRejection` first — the same Host/Origin and
 * login-token fence the shipped routes rely on.
 * @module @deepseek-ai/dsh-bcp-data-service/routes
 */

import { closeSync, createReadStream, mkdirSync, openSync, readSync, statSync, appendFileSync, unlinkSync, writeSync } from 'node:fs'
import type { ReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { EngineError } from './engine.ts'
import { CaseError } from './cases.ts'
import type { ExpertResult, ExpertStore } from './experts.ts'
import { countOccurrences as expertsCountOccurrences, entryChapter, staleKnowledgeIds } from './experts.ts'
import { knowledgeInjectionReport, renderExpertGuidance } from './expert-guidance.ts'

// ── 业务版本号（单一真源）──────────────────────────────────────────────────
// 部署/验收以这常量为准：页面上的版本号（登录页 .foot、侧栏身份行）都从
// `GET /bcp/api/version` 取。package.json 的 version 是框架底座版本，别混用。
// 发新包时只改这一处。（2026-11-17 v5.6.0：报告绘图 + 文档入库 + 数值下钻 +
// 时间轴/事件还原 + 检索提速 + 会话空闲过期；部署验收用它确认新包已生效）
const SUITE_VERSION = '2.3'
import type { PublicUser } from './users.ts'
import { sessionCookie } from './users.ts'
import { syncSessionModels, removeSessionModel } from './session-model-mirror.ts'

/**
 * The slice of the host workspace registry the caseWorkspace endpoint uses,
 * declared structurally so this package never hard-depends on
 * `@deepseek-ai/dsh-workspace` (the same optional-seam posture as the
 * `connection` fence read in {@link refusedByFence}). `resolveByPath` canonical
 * both sides; `create(path, title)` registers an existing directory with an
 * initial title; `setTitle` renames an existing registration.
 */
interface WorkspaceRegistrySeam {
  resolveByPath(path: string): Promise<{ id: string; path: string; title: string } | undefined>
  create(path: string, title?: string): Promise<{ id: string; path: string; title: string }>
}

/**
 * Read the workspace registry off the host context without a plugin
 * dependency: `ctx.get()` reads an unmounted service as `undefined` instead of
 * throwing (cordis `static inject` guard bypass, same as session-model-mirror).
 */
function workspaceRegistryOf(ctx: Context): WorkspaceRegistrySeam | undefined {
  return ctx.get('workspaceRegistry') as WorkspaceRegistrySeam | undefined
}

// ── audit log ───────────────────────────────────────────────────────────────
// One JSON line per security-relevant action, appended to
// `<homedir>/.dsh-bcp/audit.log` (shared by every composition on the host).
// Best effort by design: an audit failure must never break the request.
let auditDirReady = false

function audit(
  action: string,
  user: PublicUser | undefined,
  detail: Record<string, unknown> = {},
): void {
  try {
    const dir = join(homedir(), '.dsh-bcp')
    if (!auditDirReady) {
      mkdirSync(dir, { recursive: true })
      auditDirReady = true
    }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      action,
      user: user?.username ?? '(anonymous)',
      ...detail,
    })
    appendFileSync(join(dir, 'audit.log'), line + '\n', 'utf8')
  } catch {
    // Audit is advisory; disk/permission problems must not surface here.
  }
}
import type { ModelConfigStore, UserStore } from './index.ts'
import { deriveKnowledgeCandidates } from './llm.ts'
import { parseTuning } from './model-config.ts'
import type { ModelProfile } from './model-config.ts'
import type {
  BcpError, BcpErrorCode, BuildChainRequest, BuildChainResult, CaseCreateRequest, CaseRecord,
  CaseStatus, CaseSummary, CaseUpdateRequest,
  ChainPage, ChatAccount, ChatConversation, ChatIndex, ChatLocate,
  ChatPlatform, ChatTimeline, ChatTimelineRequest, ClueDraft, CluePage, ClueQuery, ClueRecord,
  GraphClue,
  GraphResult,
  MoneyFlowFilter, MoneyFlowResult, AnomalyScanResult,
  ReportResult,
  ClueStatus, EvidenceGroupBy, EvidenceStatsResult, EvidenceStatsSpec,
  ExportReportRequest, ExportReportResult, ModuleSummary,
  MediaDescribeResult, MediaDescribeJob, MediaDescribeState, MediaTranscribeState, ChatSummary,
  PrepareRequest, PrepareResult, PriorWorkMedia,
  RecordDetail, RecordPage, ReportFile, SavedClue,
  SearchRequest, SearchResult, SessionScope, TaskSummary, DiskSnapshot,
} from './types.ts'

/** Page path; the prefix below carries its assets and its JSON reads. */
const PAGE_PATH = '/bcp'
/**
 * Prefix route for the page's assets and API. Webserver prefixes carry no
 * trailing slash: `/bcp` matches `/bcp` and every `/bcp/<tail>`.
 */
const PAGE_PREFIX = '/bcp'
/** Package-content root of the page. */
const PAGE_DIR = new URL('../assets/page/', import.meta.url)
/** Whitelisted page assets: name to response content type. */
const PAGE_ASSETS: ReadonlyMap<string, string> = new Map([
  ['app.css', 'text/css; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
  ['auth.js', 'text/javascript; charset=utf-8'],
  ['login.html', 'text/html; charset=utf-8'],
  ['logo.png', 'image/png'],
  ['logo-color.png', 'image/png'],
  ['router.js', 'text/javascript; charset=utf-8'],
  ['rail.css', 'text/css; charset=utf-8'],
  ['rail.js', 'text/javascript; charset=utf-8'],
  ['cases.css', 'text/css; charset=utf-8'],
  ['cases.js', 'text/javascript; charset=utf-8'],
  ['case.js', 'text/javascript; charset=utf-8'],
  ['browse.css', 'text/css; charset=utf-8'],
  ['browse.js', 'text/javascript; charset=utf-8'],
  ['clues.css', 'text/css; charset=utf-8'],
  ['clues.js', 'text/javascript; charset=utf-8'],
])
// 「AI 分析」页（analysis.js/css）已下线：研判在宿主三栏面板的原生会话里跑，
// iframe 只剩案件/线索/数据浏览三个只读视图。
/**
 * P2 指纹缓存白名单：这些资产经「内容指纹 URL」引用（`/bcp/app.<fp>.js`），
 * 响应 `immutable` 长缓存——指纹不变时浏览器连 304 协商都不发（二次进入
 * 0 静态请求）；指纹变化即新 URL，天然绕开旧缓存（R-1 的硬前置）。
 * index.html 自身保持 no-cache：它每次导航都要拉，但只几 KB。
 * 指纹取自 etag（mtime+size base36）：内容一变 mtime 必变 → 新指纹 → 新
 * URL；离线部署复制文件不改内容则指纹稳定。无指纹的裸路径行为不变
 * （no-cache + ETag 304），旧版本页面 / 直接访问资产名照常工作。
 */
const FINGERPRINTABLE = new Set([
  'app.css', 'cases.css', 'browse.css', 'clues.css', 'rail.css',
  'router.js', 'rail.js', 'app.js', 'auth.js', 'cases.js', 'case.js', 'browse.js', 'clues.js',
])
/** `/bcp/app.<fp>.js` 形态的指纹 URL。fp = base36 mtime-size（含 `-_`）。 */
const FINGERPRINT_URL_RE = /^(.+?)\.([0-9a-z][0-9a-z-]*)\.(css|js)$/u
/** Extract `<fp>` for one asset name from its etag: `"mtime36-size36"`. */
function fingerprintOf(etag: string): string {
  return etag.replace(/"/g, '')
}
/** Page reads and the one write are small JSON bodies; anything larger is hostile. */
const MAX_BODY_BYTES = 64 * 1024
/** Report export carries the model-authored document body; allow a full report. */
const EXPORT_BODY_BYTES = 1024 * 1024

/** The reads the page needs; the Host service satisfies this structurally. */
export interface EvidenceCenterSource {
  tasks(): Promise<TaskSummary[]>
  prepareTask(request: PrepareRequest): Promise<PrepareResult>
  /**
   * D1 import-gate snapshot for the `imports` endpoint: which package is
   * actually running in the engine right now and how many are queued behind
   * the gate. Optional so older hosts (tests, tooling) keep satisfying the
   * interface — the endpoint degrades to the pre-gate semantics without it.
   * `runningSince` (epoch ms) is optional too: the endpoint falls back to
   * omitting it, so an older host's shape stays valid.
   */
  importQueueState?(): { running: string | null; queued: number; runningSince?: number | null }
  /**
   * P0-8: workspace footprint + free space, as `GET /bcp/api/stats`. Optional
   * so older hosts (tests, tooling) keep satisfying the interface — the
   * endpoint answers 501 without it instead of failing the whole route table.
   */
  diskSnapshot?(): Promise<DiskSnapshot>
  bindTask(sessionId: string, taskId: string): void
  /** Set the several packages one Session analyzes together (串并案). */
  bindTasks(sessionId: string, taskIds: readonly string[], caseId?: string, owner?: string): void
  /** The account that claimed this session binding, when one did. */
  ownerForSession(sessionId: string): string | undefined
  /** Bind (or unbind, with an empty id) a case-type expert to a session; prompt-only. */
  bindExpertToSession(sessionId: string, expertId: string | undefined, owner?: string): void
  /** The expert id bound to a session, if any. */
  boundExpertId(sessionId: string): string | undefined
  /** Rendered guidance text for a session's bound expert ('' when unbound). */
  expertGuidanceForSession(sessionId: string): string
  /** The case a Session's binding is filed under (跨案防线用). */
  caseForSession(sessionId: string): string | undefined
  /** The case one parsed package is attached to (跨案防线反推用). */
  caseForTask(taskId: string): string | undefined
  /** Selected packages plus the case siblings the picker offers. */
  scopeForSession(sessionId: string, caseHint?: string, viewer?: PublicUser): Promise<SessionScope>
  /** Cases the viewer may see (ownership filtered; undefined viewer = all). */
  listCases(viewer?: PublicUser): Promise<CaseSummary[]>
  /**
   * Registry existence probe, ownership-blind (P1-02 案件存在性校验用)。
   * `listCases` 按 viewer 过滤所有权，admin 传 undefined 时只能看见未认领
   * 案件——拿它做存在性判断会把「已认领的真实案件」误判成不存在。
   */
  caseExists(caseId: string): boolean
  /** Open a case, owned by the creating account (admin may override). */
  createCase(request: CaseCreateRequest, owner?: PublicUser): CaseRecord
  updateCase(caseId: string, patch: CaseUpdateRequest): CaseRecord
  deleteCase(caseId: string): string[]
  attachCaseTask(caseId: string, taskId: string): CaseRecord
  /** Admin reassignment: '' returns the case to the unclaimed pool. */
  setOwner(caseId: string, ownerId: string): CaseRecord
  /** Delete one parsed package permanently (db + cache + report) and detach it. */
  deleteTask(taskId: string): Promise<void>
  /** Directory to root one case's Workspace at, created on demand. */
  caseWorkspace(caseId?: string): { caseId?: string; title: string; path: string }
  /**
   * Root of the per-task package cache (`<uploads>/task_<id>/…`). Read-only:
   * the media route resolves one relative path under it and streams the file.
   */
  uploadsRoot(): string
  modules(taskId: string): Promise<ModuleSummary[]>
  browse(
    taskId: string,
    moduleCode: string,
    cursor?: string,
    limit?: number,
    offset?: number,
    query?: string,
    /** 只看挂不到任何会话的聊天行：应用码，或 '*' 表示不限应用；空=不过滤。 */
    orphan?: string,
  ): Promise<RecordPage>
  locate(taskId: string, recordId: string): Promise<RecordDetail>
  /** Batch record summaries (time/module/excerpt) for the evidence column. */
  recordSummaries(
    taskId: string, recordIds: readonly string[],
  ): Promise<Record<string, { time: string; module_label: string; excerpt: string }>>
  /** Aggregate one task or module for the page's overview cards and charts. */
  recordStats(taskId: string, spec: EvidenceStatsSpec): Promise<EvidenceStatsResult>
  /** Aggregate several packages into one distribution for a 串并案 scope. */
  scopedRecordStats(taskIds: readonly string[], spec: EvidenceStatsSpec): Promise<EvidenceStatsResult>
  search(request: SearchRequest): Promise<SearchResult>
  chatPlatforms(taskId: string): Promise<ChatPlatform[]>
  /** The whole chat tree (Apps + accounts + conversations) in one read. */
  chatIndex(taskId: string): Promise<ChatIndex>
  chatAccounts(taskId: string, appCode: string): Promise<ChatAccount[]>
  chatConversations(
    taskId: string,
    appCode: string,
    ownerAccount?: string,
    kind?: string,
  ): Promise<ChatConversation[]>
  chatTimeline(request: ChatTimelineRequest): Promise<ChatTimeline>
  chatLocate(taskId: string, recordId: string): Promise<ChatLocate>
  /** Extract one lazily-indexed media file (video) from the package on demand. */
  materializeMedia(taskId: string, rel: string): Promise<boolean>
  /** Read-only media availability snapshot: referenced / materialized / missing. */
  mediaCoverage(taskId: string): Promise<PriorWorkMedia>
  /** Start / poll / cancel local voice transcription for one package. */
  transcribeMedia(
    taskId: string, action: 'start' | 'status' | 'cancel', limit?: number,
  ): Promise<MediaTranscribeState>
  /** Describe one picture / video frames as text; empty path = batch. */
  describeMedia(taskId: string, path: string, limit?: number, kinds?: string): Promise<MediaDescribeResult>
  /** Drive the background batch: start / pause / resume / cancel / status. */
  describeCtl(taskId: string, action: string, kinds?: string, limit?: number): Promise<MediaDescribeJob>
  /** Vision availability plus how much of the corpus already has a description. */
  describeState(taskId: string): Promise<MediaDescribeState>
  /** Per-conversation AI digest for the data browser (cache keyed by msg count). */
  chatSummary(
    taskId: string, appCode: string, moduleCode: string,
    peer: string, owner: string, refresh?: boolean,
  ): Promise<ChatSummary>
  queryClues(query: ClueQuery): Promise<CluePage>
  saveClue(taskId: string, clue: ClueDraft): Promise<SavedClue>
  updateClueStatus(taskId: string, clueId: number, status: ClueStatus, note?: string): Promise<ClueRecord>
  buildChain(request: BuildChainRequest): Promise<BuildChainResult>
  queryChains(taskId: string, q?: string, limit?: number, offset?: number, full?: boolean): Promise<ChainPage>
  /** Deterministic money-transfer extraction (engine SQL) for the money tab. */
  moneyFlow(taskId: string, filter?: MoneyFlowFilter): Promise<MoneyFlowResult>
  /** Six-model rule scan over money transfers (deterministic, no LLM). */
  anomalyScan(taskId: string, timeStart?: string, timeEnd?: string): Promise<AnomalyScanResult>
  /** Relationship graph over an explicit package list, anchors merged cross-package. */
  graph(taskIds: string[]): Promise<GraphResult>
  /** Review-ready report assembled from the clue library of these packages. */
  composeReport(taskIds: string[], minGrade?: '' | 'A' | 'AB'): Promise<ReportResult>
  /** Clues behind one graph node, pulled by (task, id) across packages. */
  cluesByIds(refs: { task: string; id: number }[]): Promise<GraphClue[]>
  exportReport(request: ExportReportRequest): Promise<ExportReportResult>
  reportFile(taskId: string, reportId: string, format: 'markdown' | 'json' | 'html'): Promise<ReportFile>
  // 旧跑批接口（startAnalysis/status/analysisQueue/cancel/analysisReport）
  // 已随跑批链路退役删除：研判全部经宿主会话的 bcp_* 工具完成。
}

/** Trust fence consumed here; `client-connection` owns the full type. */
interface RequestFence {
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** HTTP status for each stable engine error code. */
const STATUS_BY_CODE: Record<BcpErrorCode, number> = {
  task_not_found: 404,
  case_not_found: 404,
  record_not_found: 404,
  media_unavailable: 404,
  clue_not_found: 404,
  clue_retired: 410,
  job_not_found: 404,
  forbidden: 403,
  invalid_request: 400,
  // 文档通道（bcp_read_document）的路径/类型/大小/转换器/超时族：都是调用方
  // 可以纠正的请求侧问题，统一 400（too_large 用 413 更语义化）。
  invalid_path: 400,
  file_not_found: 404,
  unsupported_type: 400,
  too_large: 413,
  converter_unavailable: 503,
  convert_failed: 400,
  timeout: 504,
  chain_duplicate: 409,
  analysis_busy: 409,
  empty_task: 400,
  cancelled: 409,
  engine_unavailable: 503,
  engine_protocol_error: 502,
  // 507 Insufficient Storage：语义就是「当前存储装不下这个请求」，比 400 更
  // 能让调用方（和现场的运维）分辨「参数错了」与「该清盘了」。
  disk_insufficient: 507,
  internal_error: 500,
}

/** Narrow any thrown value to the error envelope the page renders. */
function asBcpError(error: unknown): BcpError {
  if (error instanceof EngineError) return { code: error.code, message: error.message }
  if (error instanceof CaseError) return { code: error.code, message: error.message }
  return { code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
}

/**
 * Below this size gzip's header and CPU cost outweigh the bytes saved. Above
 * it the payoff is large: one case's clues/graph/report run 60–270 KB and
 * compress 3.8–8.8x, which is what makes the LAN-bound instance usable.
 */
const COMPRESS_MIN_BYTES = 1024

const gzipAsync = promisify(gzip)

/** True when the client advertised it can inflate a gzip body. */
function acceptsGzip(req: IncomingMessage | undefined): boolean {
  if (req === undefined) return false
  return /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))
}

/** JSON reply; reads are live evidence, so nothing here is cacheable. */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  // Same URL, different bytes per client encoding: caches must key on it.
  res.setHeader('vary', 'accept-encoding')
  if (!acceptsGzip(res.req) || body.length < COMPRESS_MIN_BYTES) {
    res.end(body)
    return
  }
  gzipAsync(body).then(
    (packed) => {
      res.setHeader('content-encoding', 'gzip')
      res.end(packed)
    },
    // Compression is best-effort; a failure must still deliver the payload.
    () => { res.end(body) },
  )
}

/** 405 naming the route's one supported method. */
function sendMethodNotAllowed(res: ServerResponse, allow: 'GET' | 'POST'): void {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/** Request path and query; `String` keeps node's guaranteed `url` narrow. */
function splitUrl(req: IncomingMessage): { pathname: string; params: URLSearchParams } {
  const url = new URL(String(req.url), 'http://localhost')
  return { pathname: url.pathname, params: url.searchParams }
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.byteLength
      if (size > maxBytes) {
        // Drain the remainder so the refusal is a readable response.
        req.resume()
        return null
      }
      chunks.push(chunk)
    }
  } catch {
    // A client aborting mid-body (page close, proxy timeout) errors the
    // request stream. This used to reject all the way out of dispatchApi and,
    // via its unhandled rejection, crash the whole process — a trivially
    // reachable DoS. An aborted upload has no response to deliver; the null
    // path already just tears the request down.
    return null
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Parse a JSON object body, answering the request itself on any refusal. */
async function readJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | null> {
  const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== 'application/json') {
    sendJson(res, 415, { error: { code: 'invalid_request', message: 'content-type must be application/json' } })
    return null
  }
  const text = await readBoundedBody(req, maxBytes)
  if (text === null) {
    sendJson(res, 413, { error: { code: 'invalid_request', message: 'request body is too large' } })
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    sendJson(res, 400, { error: { code: 'invalid_request', message: 'request body is not JSON' } })
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    sendJson(res, 400, { error: { code: 'invalid_request', message: 'request body must be a JSON object' } })
    return null
  }
  return parsed as Record<string, unknown>
}

/** String query parameter, empty when absent. */
function textParam(params: URLSearchParams, key: string): string {
  return params.get(key) ?? ''
}

/** Body field as a string, empty when absent or not a string. */
function textField(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  return typeof value === 'string' ? value : ''
}

/** Body field as a list of numbers, dropping non-finite entries. */
function numberList(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
}

/** Body field as a list of non-empty strings. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

/**
 * （实现已迁往 experts.ts 并导出——知识检索收敛为单一计分实现后原函数随迁，
 * 此处保留别名以维持本文件内 knowledge/search 端点的既有计分展示代码不变。）
 */
const countOccurrences = expertsCountOccurrences

/** Numeric query parameter, undefined when absent or not a finite number. */
function numberParam(params: URLSearchParams, key: string): number | undefined {
  const raw = params.get(key)
  if (raw === null || raw.length === 0) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * `/bcp/api/stats` 走「记录分布」还是「磁盘快照」。
 *
 * 两种语义共用一个路径：磁盘快照（工作区占用/剩余空间，空间审计与导入预检
 * 的既有调用）**不带任何参数**；记录分布（按天趋势 / 字段 Top10）至少带
 * `task`、`tasks`、`groupBy` 之一。判据只认参数、不认调用顺序——历史上是靠
 * 分支顺序决定的，磁盘快照那条无条件先 return，记录分布于是成了死代码。
 *
 * @param params - 请求的 query。
 * @returns true = 记录分布；false = 磁盘快照。
 */
function wantsRecordStats(params: URLSearchParams): boolean {
  // 与 `case 'stats'` 分支读取的参数一一对应；新增分布参数时这里必须同步，
  // 否则又会退化成「静默返回磁盘快照」。
  const distributionKeys = ['task', 'tasks', 'groupBy', 'column', 'module', 'q', 'since', 'until', 'top'] as const
  return distributionKeys.some(key => textParam(params, key).length > 0)
}

// ── host filesystem browsing (package picker) ────────────────────────────────

/** One entry in a directory listing. */
interface FsEntry {
  name: string
  /** Absolute path, ready to hand back as `sourcePath`. */
  path: string
  dir: boolean
  size_bytes: number
  /** RFC 3339 mtime, empty when the stat failed. */
  modified_at: string
}

/** One directory listing plus the roots the picker can jump to. */
interface FsListing {
  /** Directory actually listed; falls back to the home directory on failure. */
  path: string
  /** Parent directory, empty when this is a root. */
  parent: string
  roots: { label: string; path: string }[]
  entries: FsEntry[]
  /** True when the directory holds more entries than the listing cap. */
  truncated: boolean
  /** Present when the requested path could not be read. */
  error?: string
}

/** Package extensions the picker treats as importable evidence. */
const PACKAGE_EXTENSIONS = ['.zip', '.bcp', '.rar', '.7z', '.tar', '.gz', '.tgz']
/** Cap on one listing; a system directory can hold hundreds of thousands. */
const FS_ENTRY_CAP = 500

/** Drive roots on Windows, `/` elsewhere. */
function filesystemRoots(): { label: string; path: string }[] {
  if (process.platform !== 'win32') return [{ label: '/', path: '/' }]
  const roots: { label: string; path: string }[] = []
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code)
    const path = `${letter}:\\`
    try {
      // `statSync` throws on a drive letter that has no volume behind it.
      if (statSync(path).isDirectory()) roots.push({ label: `${letter}:`, path })
    } catch {
      // No such volume.
    }
  }
  return roots.length > 0 ? roots : [{ label: 'C:', path: 'C:\\' }]
}

/**
 * Directories an ordinary (non-admin) user may browse and import from.
 *
 * Without this gate `fs` + `prepare` compose into an arbitrary-file-read
 * primitive: any signed-in account could list every drive directory and then
 * import e.g. another user's documents as an "evidence package" and read them
 * back through browse/locate. Admins keep the whole-disk picker (lab servers
 * hold evidence archives anywhere); ordinary users are pinned to the evidence
 * drop directories under the work dir. Configurable through
 * `BCP_IMPORT_ROOTS` (path-separator delimited) for deployments that stage
 * packages elsewhere.
 */
function importRoots(source: EvidenceCenterSource): string[] {
  const env = (source as { config?: { engineEnv?: Record<string, string> } }).config?.engineEnv ?? {}
  const configured = env['BCP_IMPORT_ROOTS'] ?? ''
  const roots = configured
    .split(/[;,]/u)
    .map(item => item.trim())
    .filter(item => item.length > 0)
    .map(item => resolve(item))
  const workDir = env['BCP_WORK_DIR'] ?? ''
  roots.push(resolve(join(workDir.length > 0 ? workDir : process.cwd(), 'evidence')))
  return [...new Set(roots)]
}

/** True when `target` is `root` itself or lives beneath it (lexical, resolved). */
function underRoot(target: string, root: string): boolean {
  const t = resolve(target)
  const r = resolve(root)
  return t === r || t.startsWith(r + sep)
}

/** Read one directory for the package picker, degrading to the home directory.
 *  `allowedRoots` confines browsing (empty = unrestricted, admin caller). */
async function listDirectory(requested: string, allowedRoots?: string[]): Promise<FsListing> {
  const roots = filesystemRoots()
  const home = homedir()
  const start = requested.length > 0 ? resolve(requested) : home
  // Ordinary users only see the evidence drop roots: outside them the listing
  // degrades to the first allowed root instead of disclosing host paths.
  const confined = allowedRoots !== undefined && allowedRoots.length > 0
  if (confined && !allowedRoots.some(root => underRoot(start, root))) {
    const fallback = allowedRoots[0] ?? ''
    return buildListing(fallback, roots, allowedRoots)
  }
  return buildListing(start, roots, allowedRoots)
}

/** Shared listing body so the confined fallback and the free path stay one shape. */
async function buildListing(start: string, roots: { label: string; path: string }[], allowedRoots?: string[]): Promise<FsListing> {
  const confined = allowedRoots !== undefined && allowedRoots.length > 0
  // Roots a user may jump to: admins get every drive; ordinary users get the
  // allowed roots only (drive labels would disclose host layout).
  const visibleRoots = confined
    ? allowedRoots.map((path, i) => ({ label: `证据目录${i === 0 ? '' : i + 1}`, path }))
    : roots
  const readEntries = async (directory: string): Promise<FsEntry[]> => {
    const dirents = await readdir(directory, { withFileTypes: true })
    const entries: FsEntry[] = []
    for (const dirent of dirents) {
      const full = join(directory, dirent.name)
      let dir = dirent.isDirectory()
      let size = 0
      let modified = ''
      try {
        const info = await stat(full)
        // Junctions and symlinks report as links; follow them for the icon.
        dir = info.isDirectory()
        size = info.size
        modified = info.mtime.toISOString()
      } catch {
        // Unreadable entry (permissions, dangling link): list it anyway.
      }
      entries.push({ name: dirent.name, path: full, dir, size_bytes: size, modified_at: modified })
    }
    entries.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return entries
  }

  let directory = start
  let problem = ''
  let entries: FsEntry[] = []
  try {
    entries = await readEntries(directory)
  } catch (error: unknown) {
    problem = error instanceof Error ? error.message : String(error)
    directory = start
    try {
      entries = await readEntries(directory)
    } catch {
      entries = []
    }
  }

  // Only directories and evidence packages are actionable in the picker; the
  // rest would be dead rows.
  let visible = entries.filter(entry => entry.dir
    || PACKAGE_EXTENSIONS.some(ext => entry.name.toLowerCase().endsWith(ext)))
  if (confined) {
    // A confined user may not navigate out through child directories either:
    // a junction pointing at C:\Users would reintroduce the whole-disk walk.
    visible = visible.filter(entry => !entry.dir
      || allowedRoots.some(root => underRoot(entry.path, root)))
  }
  const parent = dirname(directory)
  return {
    path: directory,
    parent: parent === directory || (confined && !allowedRoots.some(root => underRoot(parent, root)))
      ? ''
      : parent,
    roots: visibleRoots,
    entries: visible.slice(0, FS_ENTRY_CAP),
    truncated: visible.length > FS_ENTRY_CAP,
    ...(problem.length === 0 ? {} : { error: problem }),
  }
}

/**
 * Case fields from a create body. The page speaks camelCase; the stored record
 * is snake_case like every other wire type, so the mapping stops here.
 */
function caseFields(body: Record<string, unknown>): CaseCreateRequest {
  return {
    name: textField(body, 'name'),
    case_no: textField(body, 'caseNo'),
    case_type: textField(body, 'caseType'),
    investigator: textField(body, 'investigator'),
    save_path: textField(body, 'savePath'),
    description: textField(body, 'description'),
  }
}

/**
 * Case fields from an update body. Only keys the caller actually sent are
 * touched: an absent field keeps its value, while an empty string clears it.
 */
function casePatch(body: Record<string, unknown>): CaseUpdateRequest {
  const patch: CaseUpdateRequest = {}
  if ('name' in body) patch.name = textField(body, 'name')
  if ('caseNo' in body) patch.case_no = textField(body, 'caseNo')
  if ('caseType' in body) patch.case_type = textField(body, 'caseType')
  if ('investigator' in body) patch.investigator = textField(body, 'investigator')
  if ('savePath' in body) patch.save_path = textField(body, 'savePath')
  if ('description' in body) patch.description = textField(body, 'description')
  if ('status' in body) patch.status = textField(body, 'status') as CaseStatus
  return patch
}

/** Answer an unauthenticated caller; true when the request was refused. */
function refusedByFence(ctx: Context, req: IncomingMessage, res: ServerResponse): boolean {
  // `connection` is optional infrastructure, so read it with `get`: a property
  // read of an uninjected service throws in cordis.
  const fence = ctx.get('connection') as RequestFence | undefined
  const rejection = fence?.requestRejection(req)
  if (rejection === undefined) return false
  res.statusCode = rejection
  res.end()
  return true
}

/**
 * Serve one whitelisted page asset; a vanished asset is a plain 404.
 *
 * These are re-read on every navigation (the page is several plain scripts, not
 * one bundle: 233 KB of JS+CSS for the data view). Two things keep that cheap:
 * an ETag so an unchanged file answers 304 with no body, and gzip — the scripts
 * are highly repetitive and shrink ~5x.
 *
 * P2 指纹路径（`app.<fp>.js`）的响应带 `immutable` 长缓存：URL 里已编码内容
 * 版本，指纹不变 = 内容不变，浏览器跳过协商直接吃本地副本；指纹变化 = 新
 * URL，永远不会撞旧缓存。裸名路径保持 no-cache + ETag 兼容旧页面与直链。
 */
async function serveAsset(res: ServerResponse, name: string, contentType: string,
  fingerprinted = false, urlFingerprint?: string): Promise<void> {
  // 指纹标志与 URL 中的指纹段由分派层传入（它持有原始 tail）；函数内再自检
  // 一次以兼容直接以指纹名调用的旧路径。裸名 + fingerprinted=true 是常态
  // （分派层已剥过指纹）——此时版本比对用 urlFingerprint。
  let realName = name
  const fpMatch = FINGERPRINT_URL_RE.exec(name)
  if (fpMatch !== null && PAGE_ASSETS.has(`${fpMatch[1]}.${fpMatch[3]}`)
    && FINGERPRINTABLE.has(`${fpMatch[1]}.${fpMatch[3]}`)) {
    realName = `${fpMatch[1]}.${fpMatch[3]}`
    fingerprinted = true
    urlFingerprint = fpMatch[2]
  }
  const path = fileURLToPath(new URL(realName, PAGE_DIR))
  let etag: string
  try {
    // mtime+size: the assets are edited in place, so this must change on save.
    // floor 与 serveIndex 的指纹口径一致（mtimeMs 浮点会带小数点）。
    const info = await stat(path)
    etag = `"${Math.floor(info.mtimeMs).toString(36)}-${info.size.toString(36)}"`
  } catch {
    res.statusCode = 404
    res.end()
    return
  }
  // 指纹不匹配当前文件版本：文件已更新，这个旧 URL 指向的内容已不存在。
  // 按 immutable 语义答 404（而不是回 200 新内容）——缓存的旧页面下一次
  // 拿 index.html 的新指纹 URL，不会落到这里。urlFingerprint 缺省（裸名直调
  // 旧路径却误传了标志）时不做比对，行为回落裸名语义，绝不误杀。
  if (fingerprinted && urlFingerprint !== undefined && fingerprintOf(etag) !== urlFingerprint) {
    res.statusCode = 404
    res.end()
    return
  }
  res.setHeader('etag', etag)
  // 指纹 URL：URL 即版本，缓存可以无协商长存（一年 + immutable）。
  // 裸名 URL：每次导航都要协商（no-cache），ETag 不变答 304。
  res.setHeader('cache-control', fingerprinted ? 'public, max-age=31536000, immutable' : 'no-cache')
  if (res.req?.headers['if-none-match'] === etag) {
    res.statusCode = 304
    res.end()
    return
  }
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch {
    res.statusCode = 404
    res.end()
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', contentType)
  res.setHeader('x-content-type-options', 'nosniff')
  if (acceptsGzip(res.req) && bytes.byteLength >= COMPRESS_MIN_BYTES) {
    try {
      const packed = await gzipAsync(bytes)
      res.setHeader('content-encoding', 'gzip')
      res.setHeader('vary', 'accept-encoding')
      res.end(packed)
      return
    } catch {
      res.removeHeader('content-encoding')
    }
  }
  res.end(bytes)
}

/**
 * Serve index.html with per-asset fingerprint URLs injected (P2).
 *
 * Each whitelisted `<link>/<script>` reference is rewritten in flight to its
 * fingerprinted form (`app.<fp>.js`): the browser caches those URLs for a year
 * with `immutable`, so the second navigation issues zero asset requests. The
 * HTML itself stays `no-cache` — it is the version vector; whenever an asset
 * changes on disk its mtime-based fingerprint changes with it, the HTML
 * immediately points at the new URL, and stale caches are bypassed rather than
 * fought (R-1). Rewrite cost is one small-file read + a few replaces per
 * navigation, comparable to what serveAsset already pays for stat+read.
 */
async function serveIndex(res: ServerResponse): Promise<void> {
  const path = fileURLToPath(new URL('index.html', PAGE_DIR))
  let html: string
  try {
    html = await readFile(path, 'utf8')
    for (const asset of FINGERPRINTABLE) {
      const assetPath = fileURLToPath(new URL(asset, PAGE_DIR))
      const info = await stat(assetPath)
      // mtimeMs 是浮点毫秒，toString(36) 会带小数点（如 `t6l16z.gez5`）——
      // URL 里的点会破坏 `stem.<fp>.<ext>` 的三段结构，必须取整。
      const fp = `${Math.floor(info.mtimeMs).toString(36)}-${info.size.toString(36)}`
      const dot = asset.lastIndexOf('.')
      const stem = asset.slice(0, dot)
      const ext = asset.slice(dot + 1)
      html = html.split(`/bcp/${asset}`).join(`/bcp/${stem}.${fp}.${ext}`)
    }
  } catch {
    // 资产缺失等异常：退回无指纹的原始页面，页面仍可用（裸路径 no-cache）。
    try {
      html = await readFile(path, 'utf8')
    } catch {
      res.statusCode = 404
      res.end()
      return
    }
  }
  // etag 必须跟着「注入指纹后的最终内容」走：只看 index.html 自身 mtime+长度时，
  // 资产更新若新旧指纹字符串等长（很常见），etag 不变 → 304 → 浏览器继续用指向
  // 已删除旧指纹脚本的缓存 HTML → 整页空白（线索库「定位原文」等无 cb 跳转首当其冲）。
  const etag = `"h-${createHash('sha1').update(html).digest('hex').slice(0, 20)}"`
  res.setHeader('etag', etag)
  res.setHeader('cache-control', 'no-cache')
  if (res.req?.headers['if-none-match'] === etag) {
    res.statusCode = 304
    res.end()
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(html)
}

/** Serve one rendered report; `download` forces an attachment for every format. */
async function serveReport(
  res: ServerResponse, file: ReportFile, reportId: string, download = false,
): Promise<void> {
  let bytes: Buffer
  try {
    bytes = await readFile(file.path)
  } catch {
    res.statusCode = 404
    res.end()
    return
  }
  const isJson = file.format === 'json'
  const isHtml = file.format === 'html'
  res.statusCode = 200
  res.setHeader('content-type', isJson
    ? 'application/json; charset=utf-8'
    : isHtml ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8')
  // HTML 可直接打开阅读（inline）；但用户要的是「下载到自己电脑」：带
  // download=1 时一律按附件下发（Content-Disposition: attachment），浏览器
  // 保存到本地默认下载目录，而不是只在服务器 reports/ 里找。md/json 默认附件。
  const disposition = (isHtml && !download) ? 'inline' : 'attachment'
  res.setHeader('content-disposition',
    `${disposition}; filename="${reportId}${isJson ? '.json' : isHtml ? '.html' : '.md'}"`)
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(bytes)
}

/**
 * Report format from a request field.
 *
 * `html` is the delivery format (self-contained, print-ready); markdown and json
 * stay for tooling and archives. Anything unrecognised falls back to markdown so
 * links minted by older builds keep resolving.
 */
function reportFormat(raw: string): 'markdown' | 'json' | 'html' {
  if (raw === 'json') return 'json'
  if (raw === 'html') return 'html'
  return 'markdown'
}

/** Dispatch one `/bcp/api/*` read or the prepare write. */
/**
 * Data-plane ownership gate. Admins and compositions without an account
 * surface see every package; a regular user must reach each task through one
 * of their cases or an unclaimed import of their own. Throws `forbidden`
 * (403) naming the first id the caller may not touch — every package-scoped
 * handler calls this before engine data is read or written.
 */
async function assertTaskVisible(
  source: EvidenceCenterSource,
  user: PublicUser | undefined,
  ...taskIds: string[]
): Promise<void> {
  if (user === undefined || user.role === 'admin') return
  const wanted = [...new Set(taskIds.filter(id => id.length > 0))]
  if (wanted.length === 0) return
  const cases = await source.listCases(user)
  const owned = new Set<string>()
  for (const item of cases) {
    for (const task of item.tasks) owned.add(task.task_id)
  }
  const missing = wanted.filter(id => !owned.has(id))
  if (missing.length === 0) return
  // Same two-leg reachability the tasks listing uses: case membership plus
  // unclaimed packages this user imported.
  // Bound to `source` on purpose: the implementation reads the case registry
  // off `this`, so a detached reference throws instead of answering — that used
  // to turn every non-admin read of a package they do not own into a 500.
  const unclaimedBy = (source as EvidenceCenterSource & {
    ownerForUnclaimedTask?: (taskId: string) => string | undefined
  }).ownerForUnclaimedTask
  for (const id of missing) {
    if (unclaimedBy?.call(source, id) === user.id) owned.add(id)
  }
  for (const id of missing) {
    if (!owned.has(id)) {
      audit('task.denied', user, { task: id })
      throw new EngineError({ code: 'forbidden', message: `无权访问检材：${id}` })
    }
  }
}

/**
 * Case-plane ownership gate for the case registry writes: ordinary users only
 * touch cases they own; admins and user-less compositions pass everything.
 */
async function assertCaseVisible(
  source: EvidenceCenterSource,
  user: PublicUser | undefined,
  caseId: string,
): Promise<void> {
  if (user === undefined || user.role === 'admin' || caseId.length === 0) return
  const cases = await source.listCases(user)
  if (!cases.some(item => item.case.case_id === caseId)) {
    audit('case.denied', user, { caseId })
    throw new CaseError('forbidden', `无权操作案件：${caseId}`)
  }
}

/**
 * Session-plane ownership gate for bind/scope: the first authenticated binder
 * claims the session id, and nobody else may read or rewrite that scope.
 * Admins and unclaimed (legacy / user-less) bindings pass. Throws `forbidden`
 * naming nothing about the session — its existence is not disclosed either.
 */
function assertSessionUsable(
  source: EvidenceCenterSource,
  user: PublicUser | undefined,
  sessionId: string,
): void {
  if (user === undefined || user.role === 'admin') return
  const owner = source.ownerForSession(sessionId)
  if (owner === undefined) return // unclaimed: first binder will claim it
  if (owner !== user.id) {
    audit('session.denied', user, { session: sessionId.slice(0, 8) })
    throw new EngineError({ code: 'forbidden', message: '该分析会话属于其他用户' })
  }
}

/**
 * Session-id shape gate for bind/scope (P1-01).
 *
 * BCP 进程校验不了宿主会话的存在性（会话目录在宿主侧），但宿主铸造的会话
 * id 形状固定（`session-` 前缀 + 8..64 位字母数字连字符）。形状不符的 id
 * 一律拒绝：伪造请求少一条路，绑定文件也不再被垃圾 id 撑大。
 */
const SESSION_ID_RE = /^session-[A-Za-z0-9-]{8,64}$/u

function isLegalSessionId(sessionId: string): boolean {
  return SESSION_ID_RE.test(sessionId)
}

/**
 * Bind-level case gate for the bind/scope writes (P1-02).
 *
 * 检材的真实归属是硬事实：主检材在案件登记簿里能反推出案件时，传入的
 * caseId 必须让位（QA 实测的 T6——tasks 属案件 A、caseId 报案件 B，绑定
 * 曾落进 B 这个幽灵案件，候选列表口径随之错乱）。反推不出（检材未登记到
 * 任何案件，如管理员手工导入的散包）而调用方又指名了案件时，校验该案件
 * 确实存在：普通用户走 {@link assertCaseVisible}（所有权过滤天然覆盖
 * 存在性），admin/无账号组合用全量登记簿确认——登记簿里没有的案件从此
 * 收不下绑定。`bindTasks` 里的 resolvedCase 只信传入值，闸门必须在调用前。
 * @returns the case id the binding must carry: the inferred one, the
 *   validated claimed one, or undefined when neither side named one.
 */
async function resolveBindCase(
  source: EvidenceCenterSource,
  user: PublicUser | undefined,
  claimedCase: string | undefined,
  primaryTask: string,
): Promise<string | undefined> {
  const inferred = primaryTask.length > 0 ? source.caseForTask(primaryTask) : undefined
  if (inferred !== undefined) return inferred
  const claimed = claimedCase ?? ''
  if (claimed.length === 0) return undefined
  if (user === undefined || user.role === 'admin') {
    // 存在性探针必须绕开所有权过滤（listCases(undefined) 只见未认领案件，
    // 会把 admin 名下的真实案件误判成幽灵——见 caseExists 接口注释）。
    if (!source.caseExists(claimed)) {
      throw new EngineError({ code: 'invalid_request', message: `案件不存在: ${claimed}` })
    }
  } else {
    await assertCaseVisible(source, user, claimed)
  }
  return claimed
}

/**
 * Bound-case display name for the 409 copy (P3-03); empty when the viewer
 * cannot see the case (name lookup must never turn a rejection into a leak).
 * 非所有者拿不到名字是刻意的：409 的拒绝语义不变，只是文案可读性增强。
 */
async function boundCaseLabel(
  source: EvidenceCenterSource,
  user: PublicUser | undefined,
  caseId: string,
): Promise<string> {
  try {
    // 带 viewer 走正常所有权过滤（admin 传 user 也是 admin 全量语义：admin
    // 名下已认领案件必须能反查名字）。查不到（无权/已删）就只报 id。
    const found = (await source.listCases(user)).find(item => item.case.case_id === caseId)
    return found?.case.name ?? ''
  } catch {
    return ''
  }
}

// ── media streaming ─────────────────────────────────────────────────────────

/**
 * Content types for the media the chat view renders. Everything not listed is
 * served as `application/octet-stream` with `nosniff`, so an unknown extension
 * can never be interpreted as HTML/JS in the page's origin.
 */
const MEDIA_MIME: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif',
  amr: 'audio/amr', silk: 'audio/silk', slk: 'audio/silk', aud: 'audio/basic',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  ogg: 'audio/ogg', opus: 'audio/ogg',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp',
  avi: 'video/x-msvideo', mkv: 'video/x-matroska', webm: 'video/webm',
}

/** Longest relative media path accepted; a real Att path is well under this. */
const MEDIA_PATH_CAP = 512

/**
 * Identify a type from the first bytes. WeChat's cached media often carries no
 * extension at all (`…_cover`, `Cache_2b8ee9e3cfacdf0b`), so an extension-only
 * table would hand the browser `application/octet-stream` for a JPEG. `nosniff`
 * stays on: this is a server-side decision from the file's own bytes, not
 * browser guessing.
 */
function sniffMime(path: string): string | undefined {
  const head = Buffer.alloc(16)
  let read = 0
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    read = readSync(fd, head, 0, head.length, 0)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  if (read < 4) return undefined
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png'
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return 'image/gif'
  if (head.toString('latin1', 0, 4) === 'RIFF') {
    const kind = head.toString('latin1', 8, 12)
    if (kind === 'WEBP') return 'image/webp'
    if (kind === 'WAVE') return 'audio/wav'
  }
  if (head.toString('latin1', 0, 5) === '#!AMR') return 'audio/amr'
  if (head.toString('latin1', 4, 8) === 'ftyp') {
    // ISO-BMFF 家族共用同一个盒子头，品牌决定它是 HEIC 图片、MOV 还是 MP4。
    const brand = head.toString('latin1', 8, 12)
    if (brand === 'heic' || brand === 'heix' || brand === 'heif' || brand === 'mif1') return 'image/heic'
    if (brand === 'avif') return 'image/avif'
    if (brand === 'qt  ') return 'video/quicktime'
    return 'video/mp4'
  }
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 'audio/mpeg'
  // MPEG 音频帧同步（11 个 1 位）：覆盖真包里的 MPEG-2.5 帧头（0xFF 0xE3），
  // 只判 0xFB/0xF3 会把相当一部分 .mp3 误判成二进制流。
  if (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0) return 'audio/mpeg'
  if (head.toString('latin1', 0, 4) === 'OggS') return 'audio/ogg'
  return undefined
}

/** Scheme-relative or drive-letter input can never resolve inside the root. */
function mediaPathRejected(rel: string): boolean {
  if (rel.length === 0 || rel.length > MEDIA_PATH_CAP) return true
  if (rel.includes('\0') || rel.includes('\\')) return true
  if (rel.startsWith('/') || rel.startsWith('~')) return true
  if (/^[A-Za-z]:/.test(rel)) return true
  return rel.split('/').some(part => part === '..')
}

/**
 * Stream one media file out of a task's package cache.
 *
 * `p` is the relative path recorded at import time (already sanitised there),
 * and it is re-validated here: the resolved path must stay under the task's
 * media root, so a crafted `p` cannot read outside it. Range requests are
 * honoured because `<video>` seeks with them; without that a long recording
 * cannot be scrubbed at all.
 */
async function serveMedia(
  source: EvidenceCenterSource,
  user: PublicUser | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  const taskId = textParam(params, 'task')
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(taskId)) {
    sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
    return
  }
  const rel = textParam(params, 'p')
  if (mediaPathRejected(rel)) {
    sendJson(res, 400, { error: { code: 'invalid_request', message: 'invalid media path' } })
    return
  }
  try {
    await assertTaskVisible(source, user, taskId)
  } catch (error: unknown) {
    const bcp = asBcpError(error)
    sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    return
  }

  const root = resolve(join(source.uploadsRoot(), `task_${taskId}`, 'media'))
  const target = resolve(join(root, rel))
  // Prefix check on the resolved path is the actual containment proof.
  if (target !== root && ! target.startsWith(root + sep)) {
    sendJson(res, 403, { error: { code: 'forbidden', message: 'media path escapes the task root' } })
    return
  }
  const measure = (): number | undefined => {
    try {
      const info = statSync(target)
      return info.isFile() ? info.size : undefined
    } catch {
      return undefined
    }
  }
  let size = measure()
  if (size === undefined) {
    // Videos are indexed at import but not written to disk — they are four
    // fifths of a real package and only a few are ever watched. The first play
    // request (often a Range probe from the <video> element) extracts exactly
    // this one member, then we re-stat and stream from disk as usual. A failed
    // extraction stays a 404: the page keeps its type badge, nothing is faked.
    try {
      if (await source.materializeMedia(taskId, rel)) size = measure()
    } catch {
      size = undefined
    }
  }
  if (size === undefined) {
    // The package may carry only the reference (media not exported). The page
    // keeps its type badge; a 404 is the honest answer here.
    sendJson(res, 404, { error: { code: 'not_found', message: '媒体文件未随包导出' } })
    return
  }

  const ext = target.slice(target.lastIndexOf('.') + 1).toLowerCase()
  const mime = MEDIA_MIME[ext] ?? sniffMime(target) ?? 'application/octet-stream'
  res.setHeader('content-type', mime)
  res.setHeader('accept-ranges', 'bytes')
  res.setHeader('x-content-type-options', 'nosniff')
  // Media is immutable once imported, but it is also private evidence: cache
  // in the browser only, never in a shared proxy.
  res.setHeader('cache-control', 'private, max-age=3600')

  const range = String(req.headers.range ?? '')
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range.trim())
  // The file can vanish mid-stream (deleteTask purges the cache dir while a
  // video is playing). pipe() does not forward stream errors and an uncaught
  // 'error' event crashes the process — destroy the response instead; after
  // the headers are gone a status code is no longer possible anyway.
  const streamGuard = (rs: ReadStream): void => {
    rs.on('error', () => {
      if (!res.headersSent) res.statusCode = 404
      res.destroy()
    })
    // Client disconnects mid-video (page navigation, scrub, Wi-Fi drop): keep
    // pumping to a dead socket until the file ends, or destroy the read stream
    // so the fd closes and a stalled client cannot tie up IO.
    res.on('close', () => {
      if (res.writableEnded) return
      rs.destroy()
    })
    rs.pipe(res)
  }
  if (match === null) {
    res.setHeader('content-length', String(size))
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    streamGuard(createReadStream(target))
    return
  }
  const rangeText = match[1] ?? ''
  const rangeEndText = match[2] ?? ''
  let start = rangeText.length > 0 ? Number(rangeText) : Number.NaN
  let end = rangeEndText.length > 0 ? Number(rangeEndText) : Number.NaN
  if (Number.isNaN(start)) {
    // `bytes=-N`: the last N bytes.
    const tail = Number.isNaN(end) ? 0 : end
    start = Math.max(size - tail, 0)
    end = size - 1
  } else if (Number.isNaN(end)) {
    end = size - 1
  }
  if (start >= size || start > end) {
    res.statusCode = 416
    res.setHeader('content-range', `bytes */${size}`)
    res.end()
    return
  }
  end = Math.min(end, size - 1)
  res.statusCode = 206
  res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
  res.setHeader('content-length', String(end - start + 1))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  streamGuard(createReadStream(target, { start, end }))
}

/**
 * 一次进行中的导入。
 *
 * `prepare` 是同步长请求：真包要解析几十秒到几分钟。浏览器一旦整页跳走
 * （切换模块就是整页导航，不是局部刷新），那个 fetch 就被丢弃，页面再也
 * 无法知道「还有一份检材在解析」，只能等入库后重新加载案件才突然出现。
 * 这里把进行中的导入登记在宿主进程里，`imports` 端点让任意一次页面加载都
 * 能重建「解析中」占位，也让轮询能在结束时自动刷新检材列表。
 */
interface ImportFlight {
  id: string
  caseId: string
  ownerId: string
  name: string
  sourcePath: string
  startedAt: number
}

const importFlights = new Map<string, ImportFlight>()
let importSeq = 0

/**
 * 一次失败的导入。
 *
 * 浏览器上传现在把解析放到后台（回执先发、解析后跑），失败就再也塞不回那个
 * 已经 202 的响应里了。登记在这里，`imports` 端点顺手带出去，页面轮询时
 * 能 toast 一句「解析失败」，而不是让「解析中」占位无声消失。
 */
interface ImportFailure {
  id: string
  caseId: string
  ownerId: string
  name: string
  code: string
  message: string
  at: number
}

const importFailures = new Map<string, ImportFailure>()
/** 失败回执的保鲜期：页面两秒一轮询，五分钟足够被看到，也不至于堆内存。 */
const IMPORT_FAILURE_TTL_MS = 5 * 60 * 1000

function recordImportFailure(failure: ImportFailure): void {
  const cutoff = Date.now() - IMPORT_FAILURE_TTL_MS
  for (const [id, item] of importFailures) {
    if (item.at < cutoff) importFailures.delete(id)
  }
  importFailures.set(failure.id, failure)
}

// ── 浏览器上传本地 BCP 包（multipart → 证据目录 → prepare）─────────────────

/** Upload ceiling: evidence zips run hundreds of MB; 20 GB covers oversized
 *  media-heavy packages (intranet LAN upload, server-side spool to disk). */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024

/** Legal evidence package names: .zip / .bcp / .tar at the tail. */
const UPLOAD_SUFFIX_RE = /\.(?:zip|bcp|tar)$/iu

/**
 * Sanitize a client-supplied filename into a safe server-side basename:
 * strip every directory component, control characters, and path separators,
 * then require a known package suffix. Empty result = refused.
 */
function sanitizeUploadName(raw: string): string {
  const base = raw.split(/[\\/]/u).pop() ?? ''
  const cleaned = base.replace(/[\x00-\x1f\x7f"<>|:*?]/gu, '').trim()
  if (cleaned.length === 0 || cleaned.startsWith('.')) return ''
  return UPLOAD_SUFFIX_RE.test(cleaned) ? cleaned : ''
}

/**
 * Stream one multipart/form-data body to a file, keeping only the first
 * file part. Hand-rolled rather than a busboy dependency: the page sends
 * exactly one file field plus nothing else, so the parser only has to find
 * the boundary and copy bytes between it — parsing happens on the stream,
 * and bytes over the ceiling stop the copy (the request is drained and
 * refused) instead of buffering in memory.
 */
async function handleUpload(
  source: EvidenceCenterSource,
  req: IncomingMessage,
  res: ServerResponse,
  user: PublicUser | undefined,
): Promise<void> {
  const contentType = String(req.headers['content-type'] ?? '')
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/iu.exec(contentType)
  const essence = contentType.split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== 'multipart/form-data' || boundaryMatch === null) {
    sendJson(res, 415, { error: { code: 'invalid_request', message: 'content-type must be multipart/form-data' } })
    return
  }
  const boundary = (boundaryMatch[1] ?? boundaryMatch[2] ?? '').trim()
  const needle = Buffer.from(`--${boundary}`)

  const roots = importRoots(source)
  const dropRoot = roots[0]
  if (dropRoot === undefined || dropRoot.length === 0) {
    sendJson(res, 500, { error: { code: 'internal_error', message: '服务端未配置证据目录' } })
    return
  }

  // Stage 1 — stream the raw multipart body to a temp file with a ceiling.
  // Parsing bytes out of a spooled file afterwards is a linear scan with no
  // chunk-boundary hazards, unlike a hand-rolled streaming parser whose
  // lookback windows silently corrupt data when a boundary straddles reads.
  mkdirSync(dropRoot, { recursive: true })
  const stamp = new Date()
  const pad2 = (n: number): string => String(n).padStart(2, '0')
  const stampText = `${stamp.getFullYear()}${pad2(stamp.getMonth() + 1)}${pad2(stamp.getDate())}-${pad2(stamp.getHours())}${pad2(stamp.getMinutes())}${pad2(stamp.getSeconds())}`
  // 每次上传一个独立的 spool 名：拿 `importSeq + 1` 拼名时，同一秒里并发的
  // 几个上传算出的序号完全相同，会写进同一个 .part 文件、互相截断，先完成的
  // 那个再把它 unlink 掉，后来者直接 ENOENT（实测 3 路并发 2 路 503）。
  // 序号只在真正登记 flight 时自增，不能当临时文件名用。
  const uploadTag = `${stampText}-${randomUUID().slice(0, 8)}`
  const rawPath = join(dropRoot, `.upload-${uploadTag}.part`)
  let rawSize = 0
  let overflow = false
  try {
    const handle = openSync(rawPath, 'w')
    try {
      for await (const chunk of req as AsyncIterable<Buffer>) {
        if (overflow) continue // drain; response goes out after the loop
        rawSize += chunk.byteLength
        if (rawSize > MAX_UPLOAD_BYTES) {
          overflow = true
          req.resume()
          continue
        }
        writeSync(handle, chunk)
      }
    } finally {
      closeSync(handle)
    }
  } catch {
    // Client aborted mid-upload: remove the partial spool and bail.
    try { unlinkSync(rawPath) } catch { /* best effort */ }
    return
  }
  if (overflow) {
    try { unlinkSync(rawPath) } catch { /* best effort */ }
    audit('upload.too_large', user, { size: rawSize })
    sendJson(res, 413, { error: { code: 'invalid_request', message: `文件超过 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024)} GB 上限` } })
    return
  }

  // Stage 2 — carve the first file part out of the spooled body. The whole
  // parse is a linear scan with one boundary of overlap between reads, so a
  // delimiter straddling a 1 MB read window is still found.
  let fileName = ''
  let fileStart = -1
  let fileEnd = -1 // exclusive; bytes [fileStart, fileEnd) are the payload
  {
    const total = statSync(rawPath).size
    const handle = openSync(rawPath, 'r')
    try {
      // Head: preamble + first boundary + part headers (a few hundred bytes).
      // Read a fixed window, find the boundary, then the blank line.
      const headTake = Math.min(total, 64 * 1024)
      const head = Buffer.alloc(headTake)
      readSync(handle, head, 0, headTake, 0)
      const firstBoundary = head.indexOf(needle)
      if (firstBoundary === -1) {
        closeSync(handle)
        sendJson(res, 400, { error: { code: 'invalid_request', message: '上传数据不是有效的 multipart 表单' } })
        return
      }
      // Headers run from the boundary end to the blank line (CRLFCRLF).
      const headersFrom = firstBoundary + needle.length
      const headerEndRel = head.indexOf('\r\n\r\n', headersFrom)
      const headerEndAlt = headerEndRel === -1 ? head.indexOf('\n\n', headersFrom) : -1
      const headerEnd = headerEndRel !== -1 ? headerEndRel + 4 : headerEndAlt + 2
      if (headerEnd <= headersFrom) {
        closeSync(handle)
        sendJson(res, 400, { error: { code: 'invalid_request', message: '上传数据缺少文件名' } })
        return
      }
      const headers = head.subarray(headersFrom, headerEnd).toString('utf8')
      const nameMatch = /filename="([^"]*)"/iu.exec(headers)
      fileName = nameMatch !== null ? (nameMatch[1] ?? '') : ''
      fileStart = headerEnd

      // Body: scan from fileStart for the closing delimiter, 1 MB windows
      // with one boundary-length of overlap so a split match is still found.
      const window = 1024 * 1024
      let cursor = fileStart
      let carry = Buffer.alloc(0)
      while (cursor < total && fileEnd === -1) {
        const take = Math.min(window, total - cursor)
        const buf = Buffer.alloc(take)
        const got = readSync(handle, buf, 0, take, cursor)
        const data = Buffer.concat([carry, buf.subarray(0, got)])
        const dataFileAt = cursor - carry.length
        const at = data.indexOf(needle)
        if (at === -1) {
          const keep = Math.min(data.length, needle.length - 1)
          carry = Buffer.from(data.subarray(data.length - keep))
          cursor += got
          continue
        }
        const matchFileAt = dataFileAt + at
        // Terminator check: `--` right after the boundary, or a line break
        // (final boundary without trailing `--` is still a legal terminator).
        const after = Buffer.alloc(4)
        const afterGot = readSync(handle, after, 0, 4, matchFileAt + needle.length)
        const closing = after.subarray(0, afterGot)
        const isTerminator = (closing.length >= 2 && closing[0] === 0x2d && closing[1] === 0x2d)
          || closing[0] === 0x0d || closing[0] === 0x0a
        if (!isTerminator) {
          // Binary coincidence, not a delimiter; keep scanning past it.
          carry = Buffer.from(data.subarray(at + needle.length))
          cursor = matchFileAt + needle.length
          continue
        }
        let end = matchFileAt
        const two = Buffer.alloc(2)
        readSync(handle, two, 0, 2, end - 2)
        if (two[0] === 0x0d && two[1] === 0x0a) end -= 2
        else {
          readSync(handle, two, 0, 1, end - 1)
          if (two[0] === 0x0a) end -= 1
        }
        fileEnd = end
        break
      }
    } finally {
      closeSync(handle)
    }
  }
  const size = fileStart >= 0 && fileEnd >= fileStart ? fileEnd - fileStart : 0
  if (overflow) {
    try { unlinkSync(rawPath) } catch { /* best effort */ }
    audit('upload.too_large', user, { size: rawSize })
    sendJson(res, 413, { error: { code: 'invalid_request', message: `文件超过 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024)} GB 上限` } })
    return
  }
  const safeName = sanitizeUploadName(fileName)
  if (safeName.length === 0) {
    try { unlinkSync(rawPath) } catch { /* best effort */ }
    sendJson(res, 400, { error: { code: 'invalid_request', message: '只支持 .zip / .bcp / .tar 检材包' } })
    return
  }
  if (size === 0) {
    try { unlinkSync(rawPath) } catch { /* best effort */ }
    sendJson(res, 400, { error: { code: 'invalid_request', message: '上传内容为空' } })
    return
  }

  // Land the payload under the evidence drop root with a per-upload suffix
  // so two people uploading 137-xxx.zip never overwrite each other, then
  // drop the spooled multipart wrapper. 时间戳只到秒：同一秒里两个人传同名
  // 包仍然会撞，所以后缀再带四位随机（覆盖概率降到可忽略）。
  const dot = safeName.lastIndexOf('.')
  const landed = safeName.slice(0, dot) + '-up' + stampText + '-' + Math.random().toString(36).slice(2, 6) + safeName.slice(dot)
  const target = join(dropRoot, landed)
  try {
    const src = openSync(rawPath, 'r')
    const dst = openSync(target, 'w')
    try {
      let written = 0
      const buf = Buffer.alloc(1024 * 1024)
      while (written < size) {
        const take = Math.min(buf.length, size - written)
        const got = readSync(src, buf, 0, take, fileStart + written)
        writeSync(dst, buf, 0, got)
        written += got
      }
    } finally {
      closeSync(src)
      closeSync(dst)
    }
    unlinkSync(rawPath)
  } catch (error: unknown) {
    try { unlinkSync(rawPath) } catch { /* best effort */ }
    audit('upload.write_failed', user, { name: safeName })
    sendJson(res, 500, { error: { code: 'internal_error', message: `落盘失败：${error instanceof Error ? error.message : String(error)}` } })
    return
  }
  audit('upload.stored', user, { name: safeName, bytes: size, path: target })

  // Hand the landed file to the same import path as `prepare`. caseId comes
  // as a query parameter (the page posts the file with ?caseId=…).
  const caseId = String(req.url ?? '').includes('caseId=')
    ? (splitUrl(req).params.get('caseId') ?? '')
    : ''
  if (caseId.length > 0) {
    try {
      await assertCaseVisible(source, user, caseId)
    } catch (error: unknown) {
      // Not visible / not owned: the landed file stays in the evidence root,
      // where an admin can still import it; the uploader gets the refusal.
      sendJson(res, 403, { error: { code: 'forbidden', message: '无权向该案件导入检材' } })
      return
    }
  }
  const label = safeName
  const flight: ImportFlight = {
    id: `imp-${String(++importSeq)}`,
    caseId,
    ownerId: user === undefined ? '' : user.id,
    name: label,
    sourcePath: target,
    startedAt: Date.now(),
  }
  importFlights.set(flight.id, flight)
  // 落盘完毕就回执，解析丢到后台跑。
  //
  // 以前这里 await prepareTask：字节早早传到 99%，进度条却要一直挂到解析
  // 结束（几分钟）才允许关弹窗，和「服务器目录」那条导入路径的体验分裂成
  // 两套。现在两条路径共用同一条流水线——请求只负责把包交进引擎，左列的
  // 「解析中」占位由 `imports` 登记表驱动，解析完轮询自己把新检材刷出来。
  void source.prepareTask({
    sourcePath: target,
    archiveName: label,
    ...(caseId.length === 0 ? {} : { caseId }),
    ...(user === undefined ? {} : { ownerId: user.id }),
  }).then(() => {
    audit('upload.imported', user, { name: safeName, storedAs: landed, import: flight.id })
  }).catch((error: unknown) => {
    const bcp = asBcpError(error)
    audit('upload.import_failed', user, { name: safeName, code: bcp.code, message: bcp.message })
    recordImportFailure({
      id: flight.id,
      caseId,
      ownerId: flight.ownerId,
      name: label,
      code: bcp.code,
      message: bcp.message,
      at: Date.now(),
    })
  }).finally(() => {
    importFlights.delete(flight.id)
  })
  sendJson(res, 202, {
    accepted: true,
    importId: flight.id,
    name: label,
    storedAs: landed,
    startedAt: flight.startedAt,
  })
}

async function handleApi(
  source: EvidenceCenterSource,
  req: IncomingMessage,
  res: ServerResponse,
  endpoint: string,
  params: URLSearchParams,
  user?: PublicUser,
  ctx?: Context,
): Promise<void> {
  if (endpoint === 'media') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    await serveMedia(source, user, req, res, params)
    return
  }

  if (endpoint === 'prepare') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const sourcePath = typeof body['sourcePath'] === 'string' ? body['sourcePath'] : ''
    const archiveName = typeof body['archiveName'] === 'string' ? body['archiveName'] : ''
    if (sourcePath.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'sourcePath is required' } })
      return
    }
    // The import gate mirrors the fs picker: an ordinary user importing an
    // arbitrary host path (another user's documents, system files) and reading
    // it back through browse/locate was an unauthenticated-feeling file read.
    // Admins keep unrestricted staging; everyone else imports from the
    // evidence drop roots only.
    if (user !== undefined && user.role !== 'admin'
      && !importRoots(source).some(root => underRoot(sourcePath, root))) {
      audit('prepare.denied', user, { path: sourcePath })
      sendJson(res, 403, { error: { code: 'forbidden', message: '只允许从证据目录导入检材包，请把检材放入证据目录后重试' } })
      return
    }
    const caseId = typeof body['caseId'] === 'string' ? body['caseId'] : ''
    // Import files a package straight into a case: the caller must own that
    // case. Without this gate any account could stage packages into someone
    // else's case (and read its title back through the case list).
    if (caseId.length > 0) {
      await assertCaseVisible(source, user, caseId)
    }
    const label = archiveName.length > 0 ? archiveName : sourcePath.split(/[\\/]/u).pop() ?? sourcePath
    // Register before the await: the flight has to be visible to an `imports`
    // poll that lands while this handler is still blocked on the engine.
    const flight: ImportFlight = {
      id: `imp-${String(++importSeq)}`,
      caseId,
      ownerId: user === undefined ? '' : user.id,
      name: label,
      sourcePath,
      startedAt: Date.now(),
    }
    importFlights.set(flight.id, flight)
    try {
      const task = await source.prepareTask({
        sourcePath,
        archiveName: label,
        ...(caseId.length === 0 ? {} : { caseId }),
        // Ownership rides the Host-only field; the engine never sees it.
        ...(user === undefined ? {} : { ownerId: user.id }),
      })
      // D6：导入把外部证据包写进系统（落库+落盘），成功路径必须留痕；
      // 失败路径由 imports 端点 failures 列表与前端 toast 承担，不重复记。
      audit('prepare.imported', user, { task: task.task_id, name: label, caseId })
      sendJson(res, 200, { task })
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    } finally {
      importFlights.delete(flight.id)
    }
    return
  }

  // 浏览器上传本地 BCP 包：multipart/form-data 流式落盘到证据目录，
  // 然后走与 prepare 相同的引擎导入路径。普通用户与 admin 都可用——
  // 落盘位置由服务端决定（证据目录），客户端不提供任何路径。
  if (endpoint === 'upload') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    await handleUpload(source, req, res, user)
    return
  }

  // P0-8：工作区占用 + 磁盘剩余。导入前预检只回答「这次装不装得下」，
  // 被拒的人还得知道「那是谁占的、删哪个」——尤其要能看见「磁盘上有库、
  // 任务列表里没有」的孤儿（超时导入的残骸，实测 335 MB，界面上无处可查）。
  // 走与其他读端点相同的登录闸；统计本身只读文件系统，不碰引擎。
  //
  // ── 两个入口的分工（D 收尾，2026-12）────────────────────────────────
  // `GET /bcp/api/stats`（老入口，双语义，靠参数分流）：
  //   · **无任何参数** → 磁盘快照（workDir/freeBytes/tasks）。保留这个兼容
  //     口径：空间审计脚本与导入预检是历史调用方，URL 变更会打断它们。
  //   · **带 task/tasks/groupBy/column/module/q/since/until/top 之一**
  //     → 记录分布（见 `case 'stats'` 与 `wantsRecordStats`）。
  //   外部脚本若要**确定性地**拿磁盘快照，请改用下面的新别名——无参 stats
  //   是「靠没有参数」达成语义，一旦有人误带参数就会拿到记录分布。
  // `GET /bcp/api/diskStats`（新别名，单语义）：
  //   · 无论带什么参数都只返回磁盘快照。语义与无参 stats **完全一致**
  //     （同一个 `source.diskSnapshot()` 实现、同一个响应体），推荐所有
  //     「磁盘探针」类调用方迁移过来；前端 browse.js 的数据页也已改用它。
  // D1（2026-12-09）：无参 stats 此前无条件先 `return`，把 `case 'stats'`
  // 的记录分布分支变成了永远走不到的死代码——带 `groupBy=day` 的请求照样
  // 拿到磁盘快照，`payload.buckets` 不存在，「按天趋势 / 字段 Top10」于是
  // 静默空白。现在的判定：只有「一个分布参数都不带」才是磁盘快照，带了任
  // 一参数就落到 `case 'stats'` 走记录分布。判据写成显式函数，避免下次再
  // 靠「谁先 return」。
  if (endpoint === 'stats' || endpoint === 'diskStats') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const diskSnapshotOnly = endpoint === 'diskStats' || !wantsRecordStats(params)
    if (diskSnapshotOnly) {
      if (source.diskSnapshot === undefined) {
        sendJson(res, 501, {
          error: { code: 'invalid_request', message: '当前宿主不支持空间统计（stats）' },
        })
        return
      }
      try {
        sendJson(res, 200, await source.diskSnapshot())
      } catch (error: unknown) {
        const bcp = asBcpError(error)
        sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
      }
      return
    }
    // 记录分布：不在这里处理，继续往下走到 `switch (endpoint) → case 'stats'`。
    // （diskStats 永远到不了这里——它的 diskSnapshotOnly 恒为 true。）
  }

  // Import registry: what is being parsed right now. Reads nothing from disk —
  // the page needs only enough to redraw the "解析中" placeholder after a
  // navigation dropped the original prepare request.
  if (endpoint === 'imports') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const caseId = textParam(params, 'caseId')
    const rows: {
      id: string
      caseId: string
      name: string
      startedAt: number
      /** D1: this package is waiting for the import gate (前方还有 N 个). */
      queued?: boolean
      ahead?: number
      /** D1: 1-based place in the gate queue (1 = next to enter the engine).
       * 增补字段：`ahead` 是「前面几个」，`position` 是「自己第几」，
       * 界面要显示「前面还有 2 个」还是「你是第 3 个」都不必再换算。 */
      position?: number
    }[] = []
    // D1 排队反馈：闸门让「宿主在解析的包」与「在排队的包」分离。排队包的
    // startedAt 仍按进入时间计（用户等待感从点击开始），queued + ahead 告诉
    // 界面它还没开始跑。闸门深度按登记序（imports 的 startedAt 升序）对齐：
    // 最先登记的 1 个（并发容量=1）视为 running，其余依次排队。
    const queueState = source.importQueueState !== undefined ? source.importQueueState() : null
    let queueRank = 0
    for (const flight of importFlights.values()) {
      if (caseId.length > 0 && flight.caseId !== caseId) continue
      // Someone else's parse is none of your business; admins see everything
      // so a stuck import is diagnosable from the UI.
      if (user !== undefined && user.role !== 'admin' && flight.ownerId !== user.id) continue
      // 宿主侧确实有包在引擎里跑（queueState.running 非空）时，登记序在它
      // 之后的都算排队；没有 running 信息（老宿主/解析刚结束）维持原语义。
      const isQueued = queueState !== null && queueState.running !== null
        && queueRank >= 1 && queueRank < importFlights.size
      const row: (typeof rows)[number] = {
        id: flight.id,
        caseId: flight.caseId,
        name: flight.name,
        startedAt: flight.startedAt,
      }
      if (isQueued) {
        row.queued = true
        // 前面还压着几个：队列深度减去自己这一位（容量 1 时 running 占 1 位）。
        row.ahead = Math.max(0, queueState.queued - Math.max(0, queueRank - 1) - 1)
        row.position = row.ahead + 1
      }
      rows.push(row)
      queueRank += 1
    }
    rows.sort((a, b) => a.startedAt - b.startedAt)
    // 后台解析失败的回执：上传路径回 202 之后就只剩这条通道能说「没成」。
    // 同一个可见性口径——别人的失败与己无关，admin 全见。
    const failures: {
      id: string
      caseId: string
      name: string
      code: string
      message: string
      at: number
    }[] = []
    const cutoff = Date.now() - IMPORT_FAILURE_TTL_MS
    for (const item of importFailures.values()) {
      if (item.at < cutoff) continue
      if (caseId.length > 0 && item.caseId !== caseId) continue
      if (user !== undefined && user.role !== 'admin' && item.ownerId !== user.id) continue
      failures.push({
        id: item.id,
        caseId: item.caseId,
        name: item.name,
        code: item.code,
        message: item.message,
        at: item.at,
      })
    }
    failures.sort((a, b) => a.at - b.at)
    // `runningSince` 是当前在跑那个包**进入引擎**的时刻：界面显示「已解析
    // 12 分钟」，与 `queued/position` 一起构成「为什么还没轮到我」的完整答案。
    sendJson(res, 200, {
      imports: rows,
      failures,
      runningSince: queueState?.runningSince ?? null,
    })
    return
  }

  // 语音转写：GET 读进度（页面轮询），POST 启动/取消。
  // 转写本身是引擎侧的后台线程，这里只做鉴权 + 转发：一批上千条要跑几分钟，
  // 任何同步实现都会撞上请求超时。
  // 媒体可用性快照：数据浏览器用它把「引用 / 落地 / 缺失 / 已识别」并排显示，
  // 且它只读，不触发识别，可以每次进检材时放心拉一次。
  if (endpoint === 'mediaCoverage') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const taskId = textParam(params, 'task')
    if (taskId.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
      return
    }
    try {
      await assertTaskVisible(source, user, taskId)
      sendJson(res, 200, await source.mediaCoverage(taskId))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  if (endpoint === 'transcribe') {
    if (req.method === 'POST') {
      const body = await readJsonObject(req, res)
      if (body === null) return
      const bodyTask = textField(body, 'task')
      if (bodyTask.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
        return
      }
      const action = textField(body, 'action') === 'cancel' ? 'cancel' : 'start'
      const limit = Number.parseInt(textField(body, 'limit'), 10)
      try {
        await assertTaskVisible(source, user, bodyTask)
        const state = await source.transcribeMedia(
          bodyTask, action, Number.isFinite(limit) && limit > 0 ? limit : 0)
        if (action === 'start' && state.running) {
          audit('media.transcribe.start', user, { task: bodyTask })
        }
        sendJson(res, 200, state)
      } catch (error: unknown) {
        const bcp = asBcpError(error)
        sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
      }
      return
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const taskId = textParam(params, 'task')
    if (taskId.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
      return
    }
    try {
      await assertTaskVisible(source, user, taskId)
      sendJson(res, 200, await source.transcribeMedia(taskId, 'status'))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // 画面描述：GET 读能力与完成度，POST 描述一条（或批量）。
  // 视觉模型调用一次要几秒到几十秒，单条同步返回；批量必须在调用方限定条数。
  if (endpoint === 'describe') {
    if (req.method === 'POST') {
      const body = await readJsonObject(req, res)
      if (body === null) return
      const bodyTask = textField(body, 'task')
      if (bodyTask.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
        return
      }
      const mediaPath = textField(body, 'path')
      // limit 可能来自 JSON 数字也可能来自表单字符串：`textField` 只认字符串，
      // 单用它会把 `{limit: 16}` 读成空串→0（=不限），一次点击就排进全量队列。
      const rawLimit = body.limit
      const limit = typeof rawLimit === 'number'
        ? Math.trunc(rawLimit)
        : Number.parseInt(textField(body, 'limit'), 10)
      // `kinds: 'video'` = 批量视频深度分析（音轨转写 + 抽帧描述），不要求视觉模型。
      const kinds = textField(body, 'kinds')
      // `action` 存在时走任务控制面：批量识别必须能在中途暂停/继续，而一次
      // 一万张的批量请求不可能在一个 HTTP 响应里跑完（旧实现 180 秒必超时）。
      const action = textField(body, 'action')
      try {
        await assertTaskVisible(source, user, bodyTask)
        if (action.length > 0) {
          const job = await source.describeCtl(
            bodyTask, action, kinds.length > 0 ? kinds : 'image',
            Number.isFinite(limit) && limit > 0 ? limit : 0)
          if (action !== 'status') {
            audit('media.describe.ctl', user, { task: bodyTask, action })
          }
          sendJson(res, 200, job)
          return
        }
        const out = await source.describeMedia(
          bodyTask, mediaPath, Number.isFinite(limit) && limit > 0 ? limit : 0, kinds)
        if (mediaPath.length > 0 && out.status === 'ok') {
          audit('media.describe', user, { task: bodyTask })
        }
        sendJson(res, 200, out)
      } catch (error: unknown) {
        const bcp = asBcpError(error)
        sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
      }
      return
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const taskId = textParam(params, 'task')
    if (taskId.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
      return
    }
    try {
      await assertTaskVisible(source, user, taskId)
      sendJson(res, 200, await source.describeState(taskId))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // 会话 AI 摘要：POST { task, app, module, peer, owner, refresh }。
  // 一次调用把整段会话转录送研判模型（缓存命中零调用），结果按消息总数
  // 失效——新转写/新描述落库后自动重算。仅 POST：摘要没有轮询态。
  if (endpoint === 'chat-summary') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const bodyTask = textField(body, 'task')
    const peer = textField(body, 'peer')
    const moduleCode = textField(body, 'module')
    if (bodyTask.length === 0 || peer.length === 0 || moduleCode.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'task/module/peer are required' } })
      return
    }
    try {
      await assertTaskVisible(source, user, bodyTask)
      const out = await source.chatSummary(
        bodyTask, textField(body, 'app'), moduleCode, peer,
        textField(body, 'owner'), body.refresh === true)
      // Legacy bridge failure shape: `{"error":"llm_failed","detail":…}` rides
      // an OK reply. Surface it as a real HTTP failure so the page shows the
      // actual reason（模型调用失败：…）instead of a generic transport error.
      if (out !== null && typeof out === 'object' && 'error' in out) {
        const legacy = out as { error?: unknown; detail?: unknown }
        const detail = typeof legacy.detail === 'string' && legacy.detail.length > 0
          ? legacy.detail
          : '模型未返回内容（未配置研判模型或调用失败）'
        audit('chat.summary.llm_failed', user, { task: bodyTask, peer, detail })
        sendJson(res, 502, { error: { code: 'llm_failed', message: detail } })
        return
      }
      audit('chat.summary', user, { task: bodyTask, peer, refresh: body.refresh === true })
      sendJson(res, 200, out)
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // Package picker: list a host directory so the case page can hand `prepare`
  // an absolute path without the investigator typing one. Names and sizes
  // only — this route never reads file contents. Ordinary users are confined
  // to the evidence drop roots (fs+prepare otherwise compose into an
  // arbitrary-file-read primitive); admins keep the whole-disk picker.
  if (endpoint === 'fs') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    try {
      const confined = user !== undefined && user.role !== 'admin'
      sendJson(res, 200, await listDirectory(
        textParam(params, 'path'),
        confined ? importRoots(source) : undefined,
      ))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // The Workspace directory one case's Sessions are grouped under. Served here
  // rather than derived in the browser because only the Host can create the
  // directory, and an unregistered path leaves the composer disabled behind a
  // "choose a workspace" chip the forensics rail does not even show.
  if (endpoint === 'caseWorkspace') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    const caseId = textParam(params, 'caseId')
    try {
      if (caseId.length > 0) {
        // caseId 直接拼进 mkdir 路径：必须 (a) 形状合法挡住 `../` 穿越，
        // (b) 真实存在于案件注册表且调用者可见——否则任何登录账号都能
        // 在服务器任意位置 `mkdirSync` 目录并拿到绝对路径回显。
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(caseId)) {
          throw new CaseError('invalid_request', 'caseId 格式不合法')
        }
        await assertCaseVisible(source, user, caseId)
      }
      const workspace = source.caseWorkspace(caseId.length === 0 ? undefined : caseId)
      if (user === undefined || user.role === 'admin') {
        sendJson(res, 200, workspace)
        return
      }
      // 非 admin：会话必须落在案件 workspace 里才能输入（否则 composer 被
      // 「选择一个工作区开始」禁用）。策略回调（save_path 放松）：path 照实
      // 返回（与 admin 同款），界面隐藏由前端 probeAdmin 条件渲染负责；
      // workspaceId 继续由服务端代为解析/注册——客户端拿到 id 直接建/复用
      // 会话。权限闸已在上方 assertCaseVisible：调用者本来就可见该案件。
      const registry = ctx === undefined ? undefined : workspaceRegistryOf(ctx)
      if (registry !== undefined) {
        try {
          const existing = await registry.resolveByPath(workspace.path)
          if (existing !== undefined) {
            // 已注册：保持用户改过的标题（与 admin 侧 ensureCaseWorkspace 的
            // 「lookup first」语义一致）。
            sendJson(res, 200, {
              ...(workspace.caseId === undefined ? {} : { caseId: workspace.caseId }),
              title: existing.title,
              workspaceId: existing.id,
              path: workspace.path,
            })
            return
          }
          const created = await registry.create(workspace.path, workspace.title)
          sendJson(res, 200, {
            ...(workspace.caseId === undefined ? {} : { caseId: workspace.caseId }),
            title: created.title,
            workspaceId: created.id,
            path: workspace.path,
          })
          return
        } catch {
          // 注册失败（registry 未就绪/磁盘异常）：落到无 id 的旧应答，客户端
          // 仍有案件名提示，只是不能自动绑定——与修复前行为一致。
        }
      }
      sendJson(res, 200, { ...(workspace.caseId === undefined ? {} : { caseId: workspace.caseId }), title: workspace.title, path: workspace.path })
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // Case registry: the container every uploaded package is filed under.
  if (endpoint === 'cases') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    try {
      sendJson(res, 200, { cases: await source.listCases(user) })
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  if (endpoint === 'case') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    try {
      switch (textField(body, 'op')) {
        case 'create':
          // D6：案件登记簿是证据链的容器层，建案即认领，必须留痕。
          {
            const record = source.createCase(caseFields(body), user)
            audit('case.create', user, { caseId: record.case_id, name: record.name })
            sendJson(res, 200, { case: record })
          }
          return
        case 'update': {
          const caseId = textField(body, 'caseId')
          if (caseId.length === 0) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: 'caseId is required' } })
            return
          }
          await assertCaseVisible(source, user, caseId)
          const updated = source.updateCase(caseId, casePatch(body))
          audit('case.update', user, { caseId })
          sendJson(res, 200, { case: updated })
          return
        }
        case 'delete': {
          const caseId = textField(body, 'caseId')
          if (caseId.length === 0) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: 'caseId is required' } })
            return
          }
          await assertCaseVisible(source, user, caseId)
          const orphanTasks = source.deleteCase(caseId)
          audit('case.delete', user, { caseId, orphanTasks })
          sendJson(res, 200, { deleted: true, caseId, orphanTasks })
          return
        }
        case 'attach': {
          const caseId = textField(body, 'caseId')
          const attachTask = textField(body, 'taskId')
          if (caseId.length === 0 || attachTask.length === 0) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: 'caseId and taskId are required' } })
            return
          }
          // Attaching cross-pollinates two containers: the caller must own the
          // case, and the package it pulls in must be theirs to share.
          await assertCaseVisible(source, user, caseId)
          await assertTaskVisible(source, user, attachTask)
          const attached = source.attachCaseTask(caseId, attachTask)
          audit('case.attach', user, { caseId, task: attachTask })
          sendJson(res, 200, { case: attached })
          return
        }
        case 'setOwner': {
          // Admin-only reassignment: '' clears the claim so the case returns to
          // the unclaimed pool. Regular users never reassign.
          if (user?.role !== 'admin') {
            sendJson(res, user === undefined ? 401 : 403, {
              error: { code: 'forbidden', message: '需要管理员权限' },
            })
            return
          }
          const caseId = textField(body, 'caseId')
          if (caseId.length === 0) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: 'caseId is required' } })
            return
          }
          const ownerId = textField(body, 'ownerId')
          const reassigned = source.setOwner(caseId, ownerId)
          // D6：改派改变可见性边界（原属主失可见/新属主得可见），审计必留。
          audit('case.setOwner', user, { caseId, ownerId })
          sendJson(res, 200, { case: reassigned })
          return
        }
        default:
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'op must be create, update, delete or attach' } })
      }
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  if (endpoint === 'bind') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'] : ''
    const taskList = stringList(body['tasks'])
    const task = typeof body['task'] === 'string' ? body['task'] : ''
    const tasks = taskList.length > 0 ? taskList : (task.length > 0 ? [task] : [])
    if (sessionId.length === 0 || tasks.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'sessionId and task(s) are required' } })
      return
    }
    // P1-01：形状闸（宿主会话 id 形状固定，见 isLegalSessionId 的说明）。
    if (!isLegalSessionId(sessionId)) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'sessionId 格式不合法' } })
      return
    }
    const bindCase = typeof body['caseId'] === 'string' ? body['caseId'] : undefined
    try {
      // A session can only bind packages its owner may reach.
      assertSessionUsable(source, user, sessionId)
      await assertTaskVisible(source, user, ...tasks)
      // 跨案件防线（11.26 串案）：会话已绑定在某案件下时，另一个案件的写入
      // 不得静默重绑它的证据范围——那正是「GLM 案的会话读着 case 11 的检材」
      // 的来路。主检材反推的案件必须与现有绑定同案（首次绑定/清空重绑除外）。
      const boundCase = source.caseForSession(sessionId)
      if (boundCase !== undefined) {
        const primaryTask = tasks[0] ?? ''
        const incomingCase = await resolveBindCase(source, user, bindCase, primaryTask)
        if (incomingCase !== undefined && incomingCase !== boundCase) {
          // P3-03：409 文案带上已绑案件名（查得到才拼，查不到维持纯 id）。
          const boundName = await boundCaseLabel(source, user, boundCase)
          sendJson(res, 409, {
            error: {
              code: 'case_conflict',
              message: `该会话已绑定案件 ${boundCase}${boundName.length > 0 ? `（${boundName}）` : ''}，`
                + `不能改绑到案件 ${incomingCase}。请在该案件的 AI 分析面板新建对话，或先解绑原范围。`,
            },
          })
          return
        }
      }
      // P1-02：主检材能反推出案件时强制以反推值落案（传入值忽略）；反推不出
      // 且指名了案件时已校验存在。bindTasks 的 resolvedCase 只信传入值，闸门
      // 必须在调用前把最终值算好。
      const effectiveCase = await resolveBindCase(source, user, bindCase, tasks[0] ?? '')
      // Always the plural path: a one-package bind used to go through bindTask,
      // which has no case field, so that session forgot the case it belonged to
      // and the picker lost the sibling packages and the case name.
      source.bindTasks(sessionId, tasks, effectiveCase, user?.id)
      // D6：会话↔检材绑定决定后续 AI 分析的证据范围，写操作必留痕。
      audit('session.bind', user, { session: sessionId.slice(0, 8), tasks, caseId: effectiveCase ?? '' })
      sendJson(res, 200, { bound: true, sessionId, tasks })
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // Analysis scope: which parsed packages one conversation reads (串并案).
  if (endpoint === 'scope') {
    const sessionId = textParam(params, 'session')
    // Picker's case context (query string, not a binding): with it a brand-new
    // empty case lists its own (zero) packages instead of every case's. The
    // service only ever narrows by it — see scopeForSession.
    const caseHint = textParam(params, 'case')
    if (req.method === 'GET') {
      if (sessionId.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'session is required' } })
        return
      }
      try {
        assertSessionUsable(source, user, sessionId)
        sendJson(res, 200, await source.scopeForSession(sessionId, caseHint.length > 0 ? caseHint : undefined, user))
      } catch (error: unknown) {
        const bcp = asBcpError(error)
        sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
      }
      return
    }
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const bodySession = typeof body['sessionId'] === 'string' ? body['sessionId'] : ''
    if (bodySession.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'sessionId is required' } })
      return
    }
    // P1-01：形状闸（与 /bind 同一条正则，见 isLegalSessionId 的说明）。
    if (!isLegalSessionId(bodySession)) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'sessionId 格式不合法' } })
      return
    }
    const tasks = stringList(body['tasks'])
    if (tasks.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'tasks must contain at least one package' } })
      return
    }
    const bodyCase = typeof body['caseId'] === 'string' ? body['caseId'] : undefined
    try {
      assertSessionUsable(source, user, bodySession)
      await assertTaskVisible(source, user, ...tasks)
      // 跨案件防线（与 /bind 同款，11.26 串案）：已绑定案件的会话不能被另一个
      // 案件的勾选静默重绑。面板正常不会发出这种请求（范围候选本就按案件收
      // 窄）；这条拒绝拦的是过期页面/伪造请求把别的案件的检材塞进本会话。
      const boundCase = source.caseForSession(bodySession)
      if (boundCase !== undefined) {
        const primaryTask = tasks[0] ?? ''
        const incomingCase = await resolveBindCase(source, user, bodyCase, primaryTask)
        if (incomingCase !== undefined && incomingCase !== boundCase) {
          // P3-03：409 文案带上已绑案件名（查得到才拼，查不到维持纯 id）。
          const boundName = await boundCaseLabel(source, user, boundCase)
          sendJson(res, 409, {
            error: {
              code: 'case_conflict',
              message: `该会话已绑定案件 ${boundCase}${boundName.length > 0 ? `（${boundName}）` : ''}，`
                + `不能改绑到案件 ${incomingCase}。请在该案件的 AI 分析面板新建对话，或先解绑原范围。`,
            },
          })
          return
        }
      }
      // P1-02：与 /bind 同款——检材反推出的案件优先于传入值，幽灵 caseId
      // 在这里既落不了案也过不了存在性校验。
      const effectiveCase = await resolveBindCase(source, user, bodyCase, tasks[0] ?? '')
      source.bindTasks(bodySession, tasks, effectiveCase, user?.id)
      // D6：scope 与 bind 同为「会话证据范围」写路径，同款留痕。
      audit('session.scope', user, { session: bodySession.slice(0, 8), tasks, caseId: effectiveCase ?? '' })
      // 响应必须带 viewer：caseName 从案件登记簿取（listCases 按所有权过滤），
      // 不带 viewer 时刚勾选的案件不在可见列表里，响应缺 caseName——面板横幅
      // 停在「未绑定案件」，直到刷新走 GET（带 viewer）才恢复。bodyCase 作为
      // 兜底提示传入：检材未登记到任何案件时 hint 补上案件归属（hint 只会收窄，
      // 不会越过 binding 自己的 caseId）。
      sendJson(res, 200, await source.scopeForSession(bodySession, bodyCase, user))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  const taskId = textParam(params, 'task')

  // Case-level read that spans packages: the relationship graph takes an
  // explicit task list and needs no single-task context.
  if (req.method === 'GET' && endpoint === 'graph') {
    const rawTasks = params.get('tasks') ?? ''
    const taskIds = rawTasks.split(',').map(t => t.trim()).filter(t => t.length > 0)
      .slice(0, 24) // fan-out cap: the engine walks every listed package
    if (taskIds.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'tasks is required (comma separated)' } })
      return
    }
    // This read sits before the shared try/catch below, so an engine failure
    // used to reject `handleApi` after `void` dropped the promise: no reply was
    // ever written and the browser waited out its own timeout on a blank graph.
    try {
      await assertTaskVisible(source, user, ...taskIds)
      sendJson(res, 200, await source.graph(taskIds))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // Review-ready report: same explicit task list as the graph, assembled from
  // the clue library rather than the engine's (largely empty) report json.
  // `id=…` 是另一种语义：下载已导出的报告文件（export 返回的 download_url 就是
  // 这个形状），必须放行到下面的 `case 'report'`，否则导出链接永远 400。
  if (req.method === 'GET' && endpoint === 'report' && (params.get('id') ?? '').length === 0) {
    const taskIds = (params.get('tasks') ?? '')
      .split(',').map(t => t.trim()).filter(t => t.length > 0)
      .slice(0, 24) // fan-out cap: the report composes every listed package
    if (taskIds.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'tasks is required (comma separated)' } })
      return
    }
    // min_grade：报告只收 A/B（或仅 A）级线索；缺省 = 全库。
    const rawGrade = (params.get('min_grade') ?? '').trim().toUpperCase()
    const minGrade = rawGrade === 'A' || rawGrade === 'AB' ? rawGrade : ''
    try {
      await assertTaskVisible(source, user, ...taskIds)
      sendJson(res, 200, await source.composeReport(taskIds, minGrade))
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  // Node drill-down of the graph: `refs=task:id,task:id` across packages.
  if (req.method === 'GET' && endpoint === 'clueRefs') {    const refs = (params.get('refs') ?? '')
    .split(',')
    .map((pair) => {
      const at = pair.lastIndexOf(':')
      if (at <= 0) return undefined
      const id = Number(pair.slice(at + 1))
      if (!Number.isInteger(id) || id <= 0) return undefined
      return { task: pair.slice(0, at).trim(), id }
    })
    .filter((ref): ref is { task: string; id: number } => ref !== undefined)
  if (refs.length === 0) {
    sendJson(res, 200, { clues: [] })
    return
  }
  try {
    await assertTaskVisible(source, user, ...refs.map(ref => ref.task))
    sendJson(res, 200, { clues: await source.cluesByIds(refs.slice(0, 60)) })
  } catch (error: unknown) {
    const bcp = asBcpError(error)
    sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
  }
  return
  }

  // Writes after prepare: filing a clue, reviewing it, building a chain, exporting.
  if (req.method === 'POST') {
    // 导出报告可携带模型撰写的全文 content（长报告 >64KB），单独放宽上限；
    // 其余写接口仍按 64KB 拒收。
    const body = await readJsonObject(
      req, res, endpoint === 'export' ? EXPORT_BODY_BYTES : MAX_BODY_BYTES)
    if (body === null) return
    const bodyTask = textField(body, 'task').length > 0 ? textField(body, 'task') : taskId
    try {
      // Package-scoped writes except deletion (which has its own owner rule)
      // and analysis start (whose task list is validated per id below).
      if (endpoint !== 'analysis' && endpoint !== 'taskDelete') {
        await assertTaskVisible(source, user, bodyTask)
      }
      switch (endpoint) {
        // 旧 RAG 三件套（ask / extractClues / saveAnswerClues）已下线：
        // 研判问答与线索落库现在都由宿主原生 Agent 经 bcp_* 工具完成。
        // 旧跑批入口（POST analysis op=start/cancel）已随跑批链路退役删除：
        // analysis.js 前端早已下线，start 路由零调用方。
        case 'clue': {
          const status = textField(body, 'status')
          const sourceLabel = textField(body, 'source')
          const rationale = textField(body, 'rationale')
          // 线索要素（价值重构）：三底线 who/what/violation 必填（桥接再校验
          // 缺口给出指引），四加分 + suspicion 有则透传。
          const field = (name: string): string => textField(body, name)
          const saved = await source.saveClue(bodyTask, {
            type: textField(body, 'type'),
            evidence: textField(body, 'evidence'),
            confidence: textField(body, 'confidence') as ClueDraft['confidence'],
            record_ids: stringList(body['record_ids']),
            who: field('who'),
            what: field('what'),
            violation: field('violation'),
            when: field('when'),
            where: field('where'),
            with_whom: field('with_whom'),
            how: field('how'),
            suspicion: field('suspicion'),
            ...(sourceLabel.length === 0 ? {} : { source: sourceLabel }),
            ...(rationale.length === 0 ? {} : { rationale }),
            ...(status.length === 0 ? {} : { status: status as ClueStatus }),
            // 预检透传（建议1）：dry_run=true 时桥端只跑全部校验闸不写库，
            // 返回 blocking_issues/warnings/type_normalized/when_normalized/
            // duplicate_preview 组合诊断；Web 界面保存前可用同一入口预检。
            ...(body['dry_run'] === true ? { dry_run: true } : {}),
          })
          // D6：线索落库是研判结论的固化，审计必留；dry_run 不写库不留痕。
          if (body['dry_run'] !== true) {
            audit('clue.save', user, { task: bodyTask, type: textField(body, 'type') })
          }
          sendJson(res, 200, saved)
          return
        }
        case 'clueStatus': {
          const clueId = Number(body['clue_id'])
          if (!Number.isFinite(clueId)) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: 'clue_id must be a number' } })
            return
          }
          const note = textField(body, 'note')
          const clue = await source.updateClueStatus(
            bodyTask, clueId, textField(body, 'status') as ClueStatus,
            note.length === 0 ? undefined : note)
          // D6：审核动作（确认/排除）改变线索的证据效力，留痕含新旧状态语境。
          audit('clue.status', user, { task: bodyTask, clueId, status: textField(body, 'status') })
          sendJson(res, 200, { clue })
          return
        }
        case 'chain': {
          const timeRange = body['time_range']
          const range = typeof timeRange === 'object' && timeRange !== null
            ? timeRange as Record<string, unknown>
            : {}
          const start = textField(range, 'start')
          const end = textField(range, 'end')
          const title = textField(body, 'title')
          const summary = textField(body, 'summary')
          const chainIds = numberList(body['clue_ids'])
          const built = await source.buildChain({
            taskId: bodyTask,
            clue_ids: chainIds,
            ...(title.length === 0 ? {} : { title }),
            ...(summary.length === 0 ? {} : { summary }),
            ...(stringList(body['persons']).length === 0 ? {} : { persons: stringList(body['persons']) }),
            ...(stringList(body['locations']).length === 0 ? {} : { locations: stringList(body['locations']) }),
            ...(stringList(body['actions']).length === 0 ? {} : { actions: stringList(body['actions']) }),
            ...(Array.isArray(body['stages']) && body['stages'].length > 0
              ? { stages: body['stages'] as Array<Record<string, unknown>> }
              : {}),
            ...(start.length === 0 && end.length === 0
              ? {}
              : { time_range: { ...(start.length === 0 ? {} : { start }), ...(end.length === 0 ? {} : { end }) } }),
          })
          // D6：证据链构建是研判产物落库，留痕含引用线索数。
          audit('chain.build', user, { task: bodyTask, clues: chainIds.length })
          sendJson(res, 200, built)
          return
        }
        case 'taskDelete': {
          // 删除检材是破坏性写：bodyTask 为空时拒绝，而不是删掉整个 scope。
          if (bodyTask.length === 0) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: 'task is required' } })
            return
          }
          // P2-NEW-01 存在性闸：桥侧 deleteTask 刻意幂等（引擎重启丢答复后重试
          // 不能报错），「不存在」与「已删完」在它眼里是同一件事——直接透传就把
          // 幽灵 id 也答成 deleted:true。闸门放在 HTTP 层：tasks() 是全站唯一的
          // 检材存在性口径（增量快照 + evicted 即时剔除），查无此 task → 404
          // task_not_found，与引擎各读路径的文案一致。已经过它删除成功会从
          // 快照消失，重复删同一个 id 也如实验 404，语义仍是「检材不存在」。
          // 桥侧中途失败（文件占用等）仍走 deleteTask 的 internal_error 路径，
          // 本闸不拦截真实删除。
          if (!(await source.tasks()).some(row => row.task_id === bodyTask)) {
            audit('task.delete.missing', user, { task: bodyTask })
            sendJson(res, 404, { error: { code: 'task_not_found', message: `检材不存在: ${bodyTask}` } })
            return
          }
          // 可见即可删（案件属主或本人导入的未认领检材）；看不见的自然 403。
          await assertTaskVisible(source, user, bodyTask)
          await source.deleteTask(bodyTask)
          audit('task.delete', user, { task: bodyTask })
          sendJson(res, 200, { deleted: true, task: bodyTask })
          return
        }
        case 'export': {
          const format = reportFormat(textField(body, 'format'))
          const conclusion = textField(body, 'conclusion').trim()
          const content = textField(body, 'content')
          const title = textField(body, 'title').trim()
          const advice = stringList(body['recommendations'])
          const exported = await source.exportReport({
            taskId: bodyTask,
            format,
            ...(content.trim().length === 0 ? {} : { content }),
            ...(title.length === 0 ? {} : { title }),
            ...(numberList(body['clue_ids']).length === 0 ? {} : { clue_ids: numberList(body['clue_ids']) }),
            ...(stringList(body['chain_ids']).length === 0 ? {} : { chain_ids: stringList(body['chain_ids']) }),
            ...(conclusion.length === 0 ? {} : { conclusion }),
            ...(advice.length === 0 ? {} : { recommendations: advice }),
          })
          audit('report.export', user, { task: bodyTask, format })
          sendJson(res, 200, exported)
          return
        }
        default:
          sendMethodNotAllowed(res, 'GET')
      }
    } catch (error: unknown) {
      const bcp = asBcpError(error)
      sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
    }
    return
  }

  if (req.method !== 'GET') {
    sendMethodNotAllowed(res, 'GET')
    return
  }
  try {
    // One package-scope gate for every GET below; the multi-package reads
    // (stats `tasks=`, tasks listing) handle their own id lists on top.
    await assertTaskVisible(source, user, taskId)
    switch (endpoint) {
      case 'tasks': {
        const all = await source.tasks()
        // Non-admins see only the packages they may reach: filed under one of
        // their cases, or imported by them and still unclaimed. Admins and
        // user-less compositions see everything, as before.
        if (user === undefined || user.role === 'admin') {
          sendJson(res, 200, { tasks: all })
          return
        }
        const cases = await source.listCases(user)
        const owned = new Set<string>()
        for (const item of cases) {
          for (const task of item.tasks) owned.add(task.task_id)
        }
        for (const task of all) {
          // Same `this`-binding rule as assertTaskVisible: call it on `source`.
          const unclaimedBy = (source as EvidenceCenterSource & {
            ownerForUnclaimedTask?: (taskId: string) => string | undefined
          }).ownerForUnclaimedTask
          if (!owned.has(task.task_id) && unclaimedBy?.call(source, task.task_id) === user.id) {
            owned.add(task.task_id)
          }
        }
        sendJson(res, 200, { tasks: all.filter(task => owned.has(task.task_id)) })
        return
      }
      case 'modules':
        sendJson(res, 200, { modules: await source.modules(taskId) })
        return
      case 'browse': {
        const cursor = textParam(params, 'cursor')
        const limit = numberParam(params, 'limit')
        const offset = numberParam(params, 'offset')
        const q = textParam(params, 'q')
        const orphan = textParam(params, 'orphan')
        sendJson(res, 200, await source.browse(
          taskId,
          textParam(params, 'module'),
          cursor.length === 0 ? undefined : cursor,
          limit,
          offset,
          q.length === 0 ? undefined : q,
          orphan.length === 0 ? undefined : orphan,
        ))
        return
      }
      case 'locate':
        sendJson(res, 200, await source.locate(taskId, textParam(params, 'record')))
        return
      case 'recordSummaries': {
        // 引用列表的复核摘要：ids 逗号分隔，缺记录的 id 不在返回里。
        const ids = textParam(params, 'ids')
          .split(',')
          .map(item => item.trim())
          .filter(item => item.length > 0)
        sendJson(res, 200, { summaries: await source.recordSummaries(taskId, ids) })
        return
      }
      // Overview panels: the page sends the same small vocabulary the agent tools
      // use, so charts and `bcp_stats` answers can never drift apart.
      case 'stats': {
        const groupBy = textParam(params, 'groupBy')
        const moduleCode = textParam(params, 'module')
        const column = textParam(params, 'column')
        const keyword = textParam(params, 'q')
        const since = textParam(params, 'since')
        const until = textParam(params, 'until')
        const top = numberParam(params, 'top')
        const spec: EvidenceStatsSpec = {
          ...(groupBy.length === 0 ? {} : { group_by: groupBy as EvidenceGroupBy }),
          ...(moduleCode.length === 0 ? {} : { module_code: moduleCode }),
          ...(column.length === 0 ? {} : { column }),
          ...(keyword.length === 0 ? {} : { keyword }),
          ...(since.length === 0 ? {} : { since }),
          ...(until.length === 0 ? {} : { until }),
          ...(top === undefined ? {} : { top }),
        }
        // A 串并案 read names every package: `tasks=a,b` merges them into one
        // distribution, `task=a` stays the single-package path.
        const scopeIds = textParam(params, 'tasks')
          .split(',')
          .map(item => item.trim())
          .filter(item => item.length > 0)
          .slice(0, 24) // fan-out cap: stats walks every listed package
        await assertTaskVisible(source, user, ...scopeIds)
        sendJson(res, 200, scopeIds.length > 1
          ? await source.scopedRecordStats(scopeIds, spec)
          : await source.recordStats(scopeIds[0] ?? taskId, spec))
        return
      }
      // 旧跑批 GET 轮询路由（analysis?job= / analysisQueue / analysisReport）
      // 已随跑批链路退役删除：作业不再产生，队列徽章恒空。
      case 'search': {
        const moduleCode = textParam(params, 'module')
        const limit = numberParam(params, 'limit')
        sendJson(res, 200, await source.search({
          taskId,
          query: textParam(params, 'q'),
          ...(moduleCode.length === 0 ? {} : { module_code: moduleCode }),
          ...(limit === undefined ? {} : { limit }),
        }))
        return
      }
      case 'chatPlatforms':
        sendJson(res, 200, { platforms: await source.chatPlatforms(taskId) })
        return
      // 数据页聊天树：一个应用一次请求会变成 1+2N 次（实测四应用 ~1s），
      // 合成一次读整棵树。
      case 'chatIndex':
        sendJson(res, 200, await source.chatIndex(taskId))
        return
      case 'chatAccounts':
        sendJson(res, 200, {
          accounts: await source.chatAccounts(taskId, textParam(params, 'app')),
        })
        return
      case 'chatConversations':
        sendJson(res, 200, {
          conversations: await source.chatConversations(
            taskId,
            textParam(params, 'app'),
            textParam(params, 'owner'),
            textParam(params, 'kind'),
          ),
        })
        return
      case 'chatTimeline': {
        const limit = numberParam(params, 'limit')
        const offset = numberParam(params, 'offset')
        const jumpTs = numberParam(params, 'jumpTs')
        const jumpId = textParam(params, 'jumpId')
        // P1 媒体 Tab：media 按类型过滤（total = 过滤后条数）；
        // mediaCounts 附带 [文件]/[转账类] 按需计数（图片/语音/视频取物化值）。
        const media = textParam(params, 'media')
        const mediaCounts = params.get('mediaCounts') === '1'
        sendJson(res, 200, await source.chatTimeline({
          taskId,
          app_code: textParam(params, 'app'),
          module_code: textParam(params, 'module'),
          peer_account: textParam(params, 'peer'),
          owner_account: textParam(params, 'owner'),
          ...(media.length === 0 ? {} : { media }),
          ...(mediaCounts ? { media_counts: true } : {}),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
          ...(jumpId.length === 0 ? {} : { jump_id: jumpId }),
          ...(jumpTs === undefined ? {} : { jump_ts: jumpTs }),
        }))
        return
      }
      case 'chatLocate': {
        sendJson(res, 200, await source.chatLocate(taskId, textParam(params, 'record')))
        return
      }
      case 'clues': {
        const limit = numberParam(params, 'limit')
        const offset = numberParam(params, 'offset')
        const type = textParam(params, 'type')
        const grade = textParam(params, 'grade')
        const status = textParam(params, 'status')
        const q = textParam(params, 'q')
        const recordId = textParam(params, 'record')
        const sessionId = textParam(params, 'session')
        const minGrade = textParam(params, 'min_grade')
        const clusterKey = textParam(params, 'cluster')
        sendJson(res, 200, await source.queryClues({
          taskId,
          ...(type.length === 0 ? {} : { type }),
          ...(grade.length === 0 ? {} : { grade }),
          ...(status.length === 0 ? {} : { status: status as ClueStatus }),
          ...(q.length === 0 ? {} : { q }),
          ...(recordId.length === 0 ? {} : { record_id: recordId }),
          // 「本次会话产出」与「线索库已有材料」的分界：不传就是全部。
          ...(sessionId.length === 0 ? {} : { session_id: sessionId }),
          ...(minGrade.length === 0 ? {} : { min_grade: minGrade }),
          ...(clusterKey.length === 0 ? {} : { cluster_key: clusterKey }),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        }))
        return
      }
      case 'chains': {
        const limit = numberParam(params, 'limit')
        const offset = numberParam(params, 'offset')
        const q = textParam(params, 'q')
        const full = (params.get('full') ?? '') === '1'
        sendJson(res, 200, await source.queryChains(
          taskId,
          q.length === 0 ? undefined : q,
          limit,
          offset,
          full || undefined,
        ))
        return
      }
      // 资金流水标签页：引擎确定性提取（SQL 口径），桥侧过滤参数原样透传。
      case 'money': {
        const timeStart = textParam(params, 'time_start')
        const timeEnd = textParam(params, 'time_end')
        const minAmount = numberParam(params, 'min_amount')
        const counterparty = textParam(params, 'counterparty')
        const status = textParam(params, 'status')
        sendJson(res, 200, await source.moneyFlow(taskId, {
          ...(timeStart.length === 0 ? {} : { time_start: timeStart }),
          ...(timeEnd.length === 0 ? {} : { time_end: timeEnd }),
          ...(minAmount === undefined ? {} : { min_amount: minAmount }),
          ...(counterparty.length === 0 ? {} : { counterparty }),
          ...(status.length === 0 ? {} : { status }),
        }))
        return
      }
      // 资金异常预警：六模型确定性扫描（无 LLM），供资金 tab 预警条。
      case 'anomaly': {
        const timeStart = textParam(params, 'time_start')
        const timeEnd = textParam(params, 'time_end')
        sendJson(res, 200, await source.anomalyScan(
          taskId,
          timeStart.length === 0 ? undefined : timeStart,
          timeEnd.length === 0 ? undefined : timeEnd,
        ))
        return
      }
      // 人物画像抽屉：把四个现成读源拼成一次请求——关系图节点+邻接边、
      // 该人名在全库的出现时段（hour 桶按 search_text 命中）、资金流水按人过滤、
      // 该主体名下的线索明细。聚合只做投影与排序，不产生新分析结论。
      case 'profile': {
        const who = textParam(params, 'who')
        if (who.length === 0) {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'who is required' } })
          return
        }
        const scopeIds = textParam(params, 'tasks')
          .split(',')
          .map(item => item.trim())
          .filter(item => item.length > 0)
          .slice(0, 24) // fan-out cap: one profile fans moneyFlow out per package
        const ids = scopeIds.length > 0 ? scopeIds : [taskId]
        await assertTaskVisible(source, user, ...ids)
        const [graph, hours, money] = await Promise.all([
          source.graph(ids),
          source.scopedRecordStats(ids, { group_by: 'hour', keyword: who }),
          // 资金流水逐包拉（bridge 过滤 counterparty），行带 task 溯源供前端归边。
          Promise.all(ids.map(async (id): Promise<{ taskId: string; flow?: MoneyFlowResult; error?: string }> => {
            try {
              return { taskId: id, flow: await source.moneyFlow(id, { counterparty: who }) }
            } catch (error: unknown) {
              return { taskId: id, error: String(error) }
            }
          })),
        ])
        // 同一主体在图里可能是别名归并后的节点：label 或 aliases 命中都算。
        const node = graph.nodes.find(item =>
          item.label === who || (item.aliases ?? []).includes(who)) ?? null
        const edges = node === null
          ? []
          : graph.edges
            .filter(edge => edge.a === node.key || edge.b === node.key)
            .sort((x, y) => y.weight - x.weight)
            .slice(0, 12)
        const clues = node !== null && node.clue_refs.length > 0
          ? await source.cluesByIds(node.clue_refs.slice(0, 20))
          : []
        sendJson(res, 200, {
          who,
          tasks: ids,
          node,
          // 邻接边只有 key，对端名要靠全节点索引查（前端 O(1) 找 label）。
          node_all: graph.nodes.map(item => ({ key: item.key, label: item.label })),
          edges,
          hours,
          money: {
            rows: money.flatMap(item =>
              (item.flow?.rows ?? []).map(row => ({ ...row, task: item.taskId }))),
            total_extracted: money.reduce((sum, item) => sum + (item.flow?.total_extracted ?? 0), 0),
            // 机主名逐包不同，收支归边按这组名字匹配（含空包名，前端跳过空串）。
            owners: money.map(item => item.flow?.owner ?? '').filter(name => name.length > 0),
            errors: money
              .filter((item): item is { taskId: string; flow?: MoneyFlowResult; error: string } => item.error !== undefined)
              .map(item => ({ task: item.taskId, error: item.error })),
          },
          clues,
        })
        return
      }
      case 'report': {
        const reportId = textParam(params, 'id')
        const format = reportFormat(textParam(params, 'format'))
        const file = await source.reportFile(taskId, reportId, format)
        const download = ['1', 'true', 'yes'].includes(
          textParam(params, 'download').trim().toLowerCase())
        await serveReport(res, file, reportId, download)
        return
      }
      default:
        sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown endpoint ${endpoint}` } })
    }
  } catch (error: unknown) {
    const bcp = asBcpError(error)
    sendJson(res, STATUS_BY_CODE[bcp.code], { error: bcp })
  }
}

/**
 * Register the evidence-center page and its reads on the composition's web
 * server, in the caller's fiber.
 * @param ctx - context carrying the `webServer` seam.
 * @param source - data source the page reads through.
 */
export function registerEvidenceCenterRoutes(ctx: Context, source: EvidenceCenterSource): void {
  const seats = accountSeats(source, ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PAGE_PATH,
    handler: (req, res) => {
      if (refusedByFence(ctx, req, res)) return
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      // 阶段二路由化（§2.2）：`/bcp?view=…` 命中本 exact 注册（query 不参与
      // 匹配），serve 前先做旧链归一化。设计表见 legacyViewRedirect。
      const target = legacyViewRedirect(splitUrl(req).params)
      if (target !== undefined) {
        res.writeHead(302, { location: target })
        res.end()
        return
      }
      void serveIndex(res)
    },
  }), `bcp: GET ${PAGE_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PAGE_PREFIX,
    handler: (req, res) => {
      const { pathname, params } = splitUrl(req)
      const tail = pathname.length <= PAGE_PREFIX.length + 1 ? '' : pathname.slice(PAGE_PREFIX.length + 1)
      // D2（2026-12-10）：版本号匿名可读。`dispatchApi` 里早有「version 在
      // 鉴权门前」的分支，但**它根本执行不到**——connection fence 对 /bcp 下
      // 所有匿名请求一律答空体 401（`refusedByFence` 走的是 res.end()，所以
      // 连 JSON 都没有）。后果：登录页 `login.html` 与侧栏的版本号永远空，
      // 而那正是「未登录时核对部署版本」的唯一手段。
      // 只放行这一个端点（它只回一个 `{"version":"x.y"}`，无任何检材信息），
      // 其余路径照旧先过 fence；方法/错误口径仍由 dispatchApi 负责。
      if (tail !== 'api/version' && refusedByFence(ctx, req, res)) return
      if (tail === '' || tail === 'index.html') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        // 阶段二路由化（§2.2）：旧 `?view=` 链接在 serve 页面前归一化为路径
        // 形态（302 临时跳转，query 原样透传）。设计表见 legacyViewRedirect。
        const target = legacyViewRedirect(params)
        if (target !== undefined) {
          res.writeHead(302, { location: target })
          res.end()
          return
        }
        void serveIndex(res)
        return
      }
      // The standalone login page has a clean alias: /bcp/login → login.html
      // (its form and the redirect chain link the alias, not the file name).
      if (tail === 'login') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        void serveAsset(res, 'login.html', 'text/html; charset=utf-8')
        return
      }
      if (tail.startsWith('api/')) {
        const endpoint = tail.slice('api/'.length)
        // A client aborting mid-body rejects readJsonObject/readBoundedBody
        // outside every handler try — an unhandled rejection here crashes the
        // whole process (Node >=15 default). Answer 503; the socket is usually
        // already gone, so the send failing is fine.
        dispatchApi(source, seats, req, res, endpoint, params).catch((err) => {
          try {
            sendJson(res, 503, { error: { code: 'internal_error', message: `request aborted: ${String(err)}` } })
          } catch { /* response already torn down */ }
        })
        return
      }
      // ── 阶段三：个人化 URL 与旧地址归一（§A.1/A.2）───────────────────────
      // 有账号体系的组合里，/bcp/<user>/cases、/bcp/<user>/<caseId>[/leaf] 与
      // 旧 /bcp/cases… 全部 302：无 bcp_session → 登录页，他人地址 → 自己的
      // 同路径，自己的地址 → /app?bcpPath=<encodeURIComponent(pathname+search)>
      // （宿主外壳）。外壳面板的 iframe 内容请求带 embed=1，在 helper 里短路
      // （serve index.html，绝不 302 进外壳——会套出第二套外壳）。
      const personalTarget = personalRouteRedirect(seats, tail, params, req)
      if (personalTarget !== undefined) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        res.writeHead(302, { 'cache-control': 'no-store', location: personalTarget })
        res.end()
        return
      }
      // 阶段二路由化（§1.1 L1）：路径语法准入——`/bcp/cases/...` 等路由 tail
      // 与 `/bcp` 同页：serve index.html，路由语义由页面端 router.js 解释。
      // 必须在 api/ 之后、资产查表之前判定，避免占用资产名。
      if (isRouteTail(tail)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        void serveIndex(res)
        return
      }
      const contentType = PAGE_ASSETS.get(tail)
      // P2 指纹 URL（`app.<fp>.js`）不在白名单里：剥指纹还原裸名再查表。
      // 剥不出（不是指纹形态）或裸名不在白名单 → 照常 404。
      const fpMatch = FINGERPRINT_URL_RE.exec(tail)
      const bareName = fpMatch !== null ? `${fpMatch[1]}.${fpMatch[3]}` : tail
      const resolvedType = contentType ?? (fpMatch !== null && FINGERPRINTABLE.has(bareName)
        ? PAGE_ASSETS.get(bareName)
        : undefined)
      if (resolvedType === undefined) {
        sendJson(res, 404, { error: { code: 'invalid_request', message: `no route ${pathname}` } })
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      void serveAsset(res, bareName, resolvedType,
        fpMatch !== null && FINGERPRINTABLE.has(bareName), fpMatch?.[2])
    },
  }), `bcp: ${PAGE_PREFIX}<asset|api>`)

  // ── 对外短路径别名 ──────────────────────────────────────────────────────
  // 三个界面各自有一条独立路径：`/login`、`/cases`、`/cases/<id>[/data|/clues]`。
  // 渲染仍复用 `/bcp/*`（静态资源与 API 都挂在那个前缀下），别名只做一次 302，
  // 因此规范地址唯一——刷新、收藏、分享出去的都是同一条 URL，不会出现两份缓存。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/login',
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      const query = splitUrl(req).params.toString()
      res.writeHead(302, {
        'cache-control': 'no-store',
        location: `${PAGE_PREFIX}/login${query.length > 0 ? `?${query}` : ''}`,
      })
      res.end()
    },
  }), 'bcp: alias /login')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/cases',
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      const { pathname, params } = splitUrl(req)
      const query = params.toString()
      res.writeHead(302, {
        'cache-control': 'no-store',
        location: `${PAGE_PREFIX}${pathname}${query.length > 0 ? `?${query}` : ''}`,
      })
      res.end()
    },
  }), 'bcp: alias /cases')
}

/**
 * 定时器驱动的轮询端点：它们由页面上的 setTimeout 自续链 / setInterval /
 * 宿主外壳心跳发起，不代表有人在电脑前操作，因此**不刷新**会话的空闲计时
 * ——否则每 2 秒一次的作业进度轮询会把「2 小时无操作」变成永不触发（作业
 * 僵死时 running 一直为 true，就等于永久在线）。名单集中在这里，新增轮询
 * 端点时必须同步登记。
 *
 * 注意：`auth/me` 与 `whoami` 实际在 handleAccountApi() 就被拦截并显式
 * touch:false，登记在这里只是为了让"会话探测"自成一份可查清单——不要以为
 * 往 Set 里加 `auth/*` 新端点就会自动生效，auth 分支走的是另一条路。
 */
const IDLE_POLL_ENDPOINTS = new Set([
  'auth/me',
  'whoami',
  // 旧 analysisQueue 轮询已随跑批链路退役移除。
  // 批量导入解析进度（case.js ensurePendingTimer，2s 一跳）。
  'imports',
  // 批量语音转写 / 画面识别进度（browse.js scheduleAsr 2.5s、scheduleDescPoll 2s）。
  'transcribe',
  'describe',
])

/**
 * 这次请求是否只是"页面自己在动"。
 *
 * 轮询是读请求；同名端点的 POST 是真人点按钮（transcribe / describe 的
 * start / pause / resume / cancel），必须照常续期——否则用户「点完就开始就
 * 离开工位」会从点击那一刻起算，比 2 小时更早掉线。
 * @param endpoint - 去掉 `/bcp/api/` 前缀的端点名。
 * @param method - 请求方法（大写不敏感）。
 */
function isBackgroundPoll(endpoint: string, method: string | undefined): boolean {
  if (!IDLE_POLL_ENDPOINTS.has(endpoint)) return false
  const verb = (method ?? 'GET').toUpperCase()
  return verb === 'GET' || verb === 'HEAD'
}

/**
 * One entry for every `/bcp/api/*` request: the account routes answer first,
 * then the auth gate refuses anonymous callers, and only then does the
 * evidence endpoint run — carrying the session's user so ownership filters
 * can apply. When the composition carries no account stores (a tooling
 * composition without the multi-user surface), everything behaves as before.
 */
async function dispatchApi(
  source: EvidenceCenterSource,
  seats: AccountSeats | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  endpoint: string,
  params: URLSearchParams,
): Promise<void> {
  // 版本号匿名可读：登录页（未登录）也要显示版本，必须在鉴权门之前。
  // fence（refusedByFence）仍然拦在外面，内网部署验证时未登录即可核对版本。
  if (endpoint === 'version') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    sendJson(res, 200, { version: SUITE_VERSION })
    return
  }
  if (seats === undefined) {
    await handleApi(source, req, res, endpoint, params)
    return
  }
  if (await handleAccountApi(seats, req, res, endpoint, params)) return
  const user = seats.users.userFromRequest(req, { touch: !isBackgroundPoll(endpoint, req.method) })
  if (user === undefined) {
    sendJson(res, 401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } })
    return
  }
  await handleApi(source, req, res, endpoint, params, user, seats.ctx)
}

// ── multi-user surface: auth gate, admin accounts, model profiles ───────────

/** The seats the account surface reads; both are optional infrastructure. */
interface AccountSeats {
  users: UserStore
  profiles: ModelConfigStore
  experts: ExpertStore
  /** Session ownership gate, mirrored from the service for the bind route. */
  ownerForSession(sessionId: string): string | undefined
  /** Bind/unbind a case-type expert to a session (prompt-only, no message). */
  bindExpertToSession(sessionId: string, expertId: string | undefined, owner?: string): void
  /** Host context for the session-model mirror (settings + credentials seams). */
  ctx: Context
  /** Deployment default chat route; kept alive by every mirror sync. */
  baseRoute?: { baseUrl: string; model: string; keyEnv: string; contextWindow?: number; maxTokens?: number }
  /**
   * Live-push the vision endpoint into a running bridge after an admin save
   * (`undefined` argument = no vision profile any more, fall back to the
   * deployment's static env so the running engine matches the next spawn).
   */
  pushVisionEnv?: (vision?: ModelProfile) => Promise<void>
}

/** Narrow the store seats off the service without depending on its class. */
function accountSeats(source: EvidenceCenterSource, ctx: Context): AccountSeats | undefined {
  const candidate = source as EvidenceCenterSource & { users?: UserStore; modelProfiles?: ModelConfigStore; experts?: ExpertStore }
  if (candidate.users === undefined || candidate.modelProfiles === undefined || candidate.experts === undefined) return undefined
  const env = (candidate as { config?: { engineEnv?: Record<string, string> } }).config?.engineEnv ?? {}
  // Numeric env helper: blank/garbage → absent (fall back to defaults).
  const envNumber = (key: string): number | undefined => {
    const raw = env[key]
    if (raw === undefined || raw.trim().length === 0) return undefined
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : undefined
  }
  const chatContext = envNumber('LLM_CHAT_CONTEXT_LENGTH')
  const chatMaxTokens = envNumber('LLM_CHAT_MAX_TOKENS')
  const baseRoute = env['LLM_CHAT_BASE_URL'] !== undefined
    ? {
      baseUrl: env['LLM_CHAT_BASE_URL'],
      model: env['LLM_MODEL'] ?? '',
      keyEnv: env['LLM_CHAT_KEY_ENV'] ?? 'DEEPSEEK_API_KEY',
      // Same caps the startup mirror reads (see BcpDataService constructor).
      ...(chatContext === undefined ? {} : { contextWindow: chatContext }),
      ...(chatMaxTokens === undefined ? {} : { maxTokens: chatMaxTokens }),
    }
    : undefined
  const pusher = candidate as { pushVisionEnv?: (vision?: ModelProfile) => Promise<boolean> }
  return {
    users: candidate.users,
    profiles: candidate.modelProfiles,
    experts: candidate.experts,
    ownerForSession: (sessionId: string): string | undefined => candidate.ownerForSession(sessionId),
    bindExpertToSession: (sessionId: string, expertId: string | undefined, owner?: string): void =>{
      candidate.bindExpertToSession(sessionId, expertId, owner) },
    ctx,
    ...baseRoute === undefined ? {} : { baseRoute },
    ...(pusher.pushVisionEnv === undefined ? {} : {
      pushVisionEnv: async (vision?: ModelProfile): Promise<void> => {
        await pusher.pushVisionEnv?.call(pusher, vision)
      },
    }),
  }
}

/**
 * Endpoints that must work without a session: login itself, plus the session
 * probe the login page polls. Everything else under `/bcp/api/` requires a
 * live cookie; admin routes additionally require the admin role.
 */

/**
 * Handle `/bcp/api/auth/*` and the admin-only `/bcp/api/users*` and
 * `/bcp/api/models*` groups.
 * @returns true when the request was handled (or refused) here.
 */
async function handleAccountApi(
  seats: AccountSeats,
  req: IncomingMessage,
  res: ServerResponse,
  endpoint: string,
  params: URLSearchParams,
): Promise<boolean> {
  if (endpoint === 'auth' || endpoint.startsWith('auth/')) {
    await handleAuthApi(seats, req, res, endpoint.slice('auth/'.length))
    return true
  }
  if (endpoint === 'models' || endpoint.startsWith('models/') || endpoint === 'model' || endpoint.startsWith('model/')) {
    const user = seats.users.userFromRequest(req)
    if (user === undefined) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } })
      return true
    }
    await handleModelsApi(seats, req, res, endpoint.replace(/^models?\/?/u, ''), params, user)
    return true
  }
  // 专家包：GET 全员可读（研判选专家），写操作 admin 闸门在 handler 内。
  if (endpoint === 'experts' || endpoint.startsWith('experts/')) {
    const user = seats.users.userFromRequest(req)
    if (user === undefined) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } })
      return true
    }
    await handleExpertsApi(seats, req, res, endpoint.slice('experts/'.length), user, params)
    return true
  }
  if (endpoint === 'users' || endpoint.startsWith('users/')) {
    // 用户管理是纯粹的真人操作，刷新空闲计时（默认行为）。
    const user = seats.users.userFromRequest(req)
    if (user === undefined) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } })
      return true
    }
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
      return true
    }
    await handleUsersApi(seats, req, res, endpoint.slice('users/'.length))
    return true
  }
  // D6-b：审计查询视图（G4「谁在何时对哪个案件做了什么」一键可查）。
  // 只读；admin 专用；tail 为空 + GET → 列表，其余 404。
  if (endpoint === 'audit' || endpoint.startsWith('audit/')) {
    const user = seats.users.userFromRequest(req)
    if (user === undefined) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } })
      return true
    }
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
      return true
    }
    await handleAuditApi(req, res, params)
    return true
  }
  // Session probe for every other API path: `whoami` complements auth/me on
  // paths that predate the group split. Both are polling probes — they must
  // not refresh the idle timer (see IDLE_POLL_ENDPOINTS).
  if (endpoint === 'whoami') {
    const user = seats.users.userFromRequest(req, { touch: false })
    if (user === undefined) sendJson(res, 401, { error: { code: 'unauthorized', message: '未登录' } })
    else sendJson(res, 200, { user })
    return true
  }
  return false
}

/** `POST auth/login` · `POST auth/logout` · `GET auth/me` · `POST auth/password`. */
async function handleAuthApi(
  seats: AccountSeats,
  req: IncomingMessage,
  res: ServerResponse,
  tail: string,
): Promise<void> {
  if (tail === 'login' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const result = seats.users.login(textField(body, 'username'), textField(body, 'password'))
    if ('error' in result) {
      audit('login.failed', undefined, { username: textField(body, 'username'), reason: result.error })
      sendJson(res, 401, { error: { code: 'unauthorized', message: result.error } })
      return
    }
    audit('login.ok', result.user)
    res.setHeader('set-cookie', sessionCookie(result.cookie, 7 * 24 * 60 * 60))
    sendJson(res, 200, { user: result.user })
    return
  }
  if (tail === 'logout' && req.method === 'POST') {
    const who = seats.users.userFromRequest(req)
    seats.users.logout(req)
    if (who !== undefined) audit('logout', who)
    res.setHeader('set-cookie', seats.users.clearCookie())
    sendJson(res, 200, { ok: true })
    return
  }
  if (tail === 'me' && req.method === 'GET') {
    // 宿主外壳每 15s 轮询本端点决定 rail 显隐：只判过期，不续期。
    const user = seats.users.userFromRequest(req, { touch: false })
    if (user === undefined) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: '未登录' } })
      return
    }
    sendJson(res, 200, { user })
    return
  }
  if ((tail === 'password' || tail === 'change-password') && req.method === 'POST') {
    const user = seats.users.userFromRequest(req)
    if (user === undefined) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: '登录已过期，请重新登录' } })
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const result = seats.users.changePassword(user.id, textField(body, 'oldPassword'), textField(body, 'newPassword'))
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    // Re-mint so the current browser keeps a live session on its new secret.
    const fresh = seats.users.issueSession(user.id)
    if (fresh !== undefined) res.setHeader('set-cookie', sessionCookie(fresh, 7 * 24 * 60 * 60))
    // D6：口令变更属账号安全事件，留痕不含任何口令材料。
    audit('auth.password_changed', user)
    sendJson(res, 200, { ok: true })
    return
  }
  sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown auth endpoint ${tail}` } })
}

/** Admin-only account CRUD under `/bcp/api/users/…`. */
async function handleUsersApi(
  seats: AccountSeats,
  req: IncomingMessage,
  res: ServerResponse,
  tail: string,
): Promise<void> {
  // Every branch here already passed the admin gate; the operator name goes
  // into the audit line for accountability.
  const operator = seats.users.userFromRequest(req)
  if (tail === '' && req.method === 'GET') {
    sendJson(res, 200, { users: seats.users.list() })
    return
  }
  if (tail === '' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const role = textField(body, 'role') === 'admin' ? 'admin' : 'user'
    const result = seats.users.create(textField(body, 'username'), textField(body, 'password'), role, true)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.create', operator, { target: result.user.username, role })
    sendJson(res, 200, { user: result.user })
    return
  }
  const parts = tail.split('/').filter(part => part.length > 0)
  const userId = parts[0] ?? ''
  const action = parts[1] ?? ''
  if (userId.length === 0) {
    sendJson(res, 404, { error: { code: 'invalid_request', message: 'unknown users endpoint' } })
    return
  }
  if (action === 'reset-password' && req.method === 'POST') {
    const result = seats.users.resetPassword(userId)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.resetPassword', operator, { target: userId })
    sendJson(res, 200, { password: result.password })
    return
  }
  if (action === 'disable' && req.method === 'POST') {
    const result = seats.users.setDisabled(userId, true)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.disable', operator, { target: result.user.username })
    sendJson(res, 200, { user: result.user })
    return
  }
  if (action === 'enable' && req.method === 'POST') {
    const result = seats.users.setDisabled(userId, false)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.enable', operator, { target: result.user.username })
    sendJson(res, 200, { user: result.user })
    return
  }
  if (action === 'promote' && req.method === 'POST') {
    const result = seats.users.setRole(userId, 'admin')
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.promote', operator, { target: result.user.username })
    sendJson(res, 200, { user: result.user })
    return
  }
  if (action === 'demote' && req.method === 'POST') {
    const result = seats.users.setRole(userId, 'user')
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.demote', operator, { target: result.user.username })
    sendJson(res, 200, { user: result.user })
    return
  }
  // Hard delete (admin flow): test scripts and real admins both need an
  // actual removal, not just disable — otherwise a recreated username hits
  // "already exists" forever. The store guards the last admin itself.
  if (action === '' && req.method === 'DELETE') {
    const record = seats.users.get(userId)
    const result = seats.users.remove(userId)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('user.delete', operator, { target: record?.username ?? userId })
    sendJson(res, 200, { ok: true })
    return
  }
  sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown users endpoint ${tail}` } })
}

/**
 * D6-b admin audit query view: `GET /bcp/api/audit`.
 *
 * Reads the shared JSONL audit log (`~/.dsh-bcp/audit.log`) and serves the
 * newest entries first. Filters: `user` (exact username), `action` (exact
 * action tag or `prefix.*`), `task` (substring match on task/caseId fields),
 * `since`/`until` (ISO timestamps, inclusive). Paging: `limit` (default 200,
 * cap 1000) + `before` (return entries strictly older than this ISO ts —
 * the "older page" cursor). The whole file is parsed per request: audit
 * volume is bounded by real human actions, and append-only JSONL keeps this
 * O(file). A missing file simply means "no audits yet".
 */
async function handleAuditApi(
  req: IncomingMessage,
  res: ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  if (req.method !== 'GET') {
    sendMethodNotAllowed(res, 'GET')
    return
  }
  const logPath = join(homedir(), '.dsh-bcp', 'audit.log')
  let raw = ''
  try {
    raw = await readFile(logPath, 'utf8')
  } catch {
    // No log yet → empty page, not an error: a fresh install has no audits.
    sendJson(res, 200, { entries: [], total: 0 })
    return
  }
  const userFilter = (params.get('user') ?? '').trim()
  const actionRaw = (params.get('action') ?? '').trim()
  // `action=x.*` means "every action under the x family" (clue.* / case.* / user.*…)
  const actionPrefix = actionRaw.endsWith('.*') ? actionRaw.slice(0, -2) : ''
  const actionExact = actionPrefix.length > 0 ? '' : actionRaw
  const taskFilter = (params.get('task') ?? '').trim()
  const sinceRaw = (params.get('since') ?? '').trim()
  const untilRaw = (params.get('until') ?? '').trim()
  const since = sinceRaw.length > 0 ? Date.parse(sinceRaw) : Number.NaN
  const until = untilRaw.length > 0 ? Date.parse(untilRaw) : Number.NaN
  const before = (params.get('before') ?? '').trim()
  const beforeMs = before.length > 0 ? Date.parse(before) : Number.NaN
  const limitRaw = Number(params.get('limit') ?? '200')
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(1000, Math.floor(limitRaw))
    : 200

  const entries: Array<Record<string, unknown>> = []
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue
    let obj: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      obj = parsed as Record<string, unknown>
    } catch {
      continue // torn line (crash mid-append) → skip, never fail the whole page
    }
    const tsMs = Date.parse(String(obj['ts'] ?? ''))
    if (!Number.isNaN(since) && (Number.isNaN(tsMs) || tsMs < since)) continue
    if (!Number.isNaN(until) && (Number.isNaN(tsMs) || tsMs > until)) continue
    if (!Number.isNaN(beforeMs) && (Number.isNaN(tsMs) || tsMs >= beforeMs)) continue
    if (userFilter.length > 0 && String(obj['user'] ?? '') !== userFilter) continue
    const action = String(obj['action'] ?? '')
    if (actionExact.length > 0 && action !== actionExact) continue
    if (actionPrefix.length > 0 && ! action.startsWith(actionPrefix + '.')) continue
    if (taskFilter.length > 0) {
      const task = String(obj['task'] ?? '')
      const caseId = String(obj['caseId'] ?? '')
      if (!task.includes(taskFilter) && ! caseId.includes(taskFilter)) continue
    }
    entries.push(obj)
  }
  // File is oldest-first; the view wants newest-first. Newest N after the cursor.
  entries.reverse()
  const total = entries.length
  const page = Number.isNaN(beforeMs) ? entries.slice(0, limit) : entries.slice(0, limit)
  const last = page[page.length - 1]
  const nextBefore = page.length < total && last !== undefined ? String(last['ts'] ?? '') : ''
  sendJson(res, 200, { entries: page, total, ...(nextBefore.length > 0 ? { nextBefore } : {}) })
}

/**
 * Model profile admin under `/bcp/api/models/…`, plus the selectable list
 * every signed-in user may read and the connection test only admins may fire.
 */
/**
 * Expert packages: `GET experts` (all seats), `POST experts {op:create|update|delete}` (admin).
 *
 * Reads are open so an analyst can bind an expert to a conversation; built-ins
 * are iterative-but-irreplaceable and every structural write is gated by the
 * admin role and recorded through the shared D6 audit pipe. The prompt markdown
 * is returned in full on list too — the client needs it to build the opening
 * seed, and there is no secret in it (the same text ships in the deployment
 * assets).
 *
 * Lifecycle/iteration endpoints (plan 2026-12):
 * - `GET  experts/detail?id=` → `{expert, versions}` — the detail sheet.
 * - `GET  experts/versions?id=` → `{versions}` — history index only.
 * - `POST experts/rollback` (admin) `{id, version}` — restore a snapshot as a
 *   new version (append-only).
 * - `POST experts/derive` (any seat) `{expertId, transcript, instruction?}` —
 *   one-shot AI summarisation of the pasted transcript into candidate
 *   knowledge entries. The model endpoint is ALWAYS the deployment's own
 *   `seats.baseRoute`; the client can never redirect it (SSRF).
 * - `POST experts/ingest` (any seat, session-ownership gated) `{id, entries[],
 *   source?}` — append user-confirmed entries; type+title duplicates are
 *   reported back for the wizard's conflict step.
 * - `POST experts/knowledge` (admin) `{op:add|update|remove, id, entryId?, …}`
 *   — manual add plus secondary edits on already-ingested entries.
 */
async function handleExpertsApi(
  seats: AccountSeats,
  req: IncomingMessage,
  res: ServerResponse,
  tail: string,
  user: PublicUser,
  params: URLSearchParams,
): Promise<void> {
  if ((tail === '' || tail === 'list') && req.method === 'GET') {
    // pendingCount rides along so the admin list can badge the L3 pool
    // without a per-expert detail roundtrip.
    const experts = seats.experts.list().map(expert => ({
      ...expert,
      pendingCount: seats.experts.pendingList(expert.id).length,
    }))
    // C8 数据族推荐排序：`?families=02,03`（GAB 族号，模块码前两位口径）按
    // moduleFamilies 交集数稳定降序，次级键保持 builtin 优先 / 名称序——同分
    // 专家顺序不变，UI 不会因一次请求抖动。无参或全空时保持原排序。
    const families = [...new Set((params.get('families') ?? '')
      .split(',').map(f => f.trim()).filter(f => f.length > 0))]
    if (families.length > 0) {
      const rank = new Map(experts.map(expert => [expert.id,
        new Set(expert.match.moduleFamilies).intersection(new Set(families)).size]))
      experts.sort((left, right) => (rank.get(right.id) ?? 0) - (rank.get(left.id) ?? 0))
    }
    sendJson(res, 200, { experts })
    return
  }
  // Bind/unbind a case-type expert to the current session. Prompt-only: the
  // host system-prompt section reads this on the next assembly, so the switch
  // sends no message and keeps all history. Open to any signed-in user; the
  // session ownership gate mirrors bind/scope.
  if (tail === 'bind' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const sessionId = textField(body, 'sessionId')
    const expertId = textField(body, 'expertId')
    if (sessionId.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 sessionId' } })
      return
    }
    if (!isLegalSessionId(sessionId)) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '会话 id 格式不合法' } })
      return
    }
    const owner = seats.ownerForSession(sessionId)
    if (owner !== undefined && owner !== user.id && user.role !== 'admin') {
      audit('session.denied', user, { session: sessionId.slice(0, 8) })
      sendJson(res, 403, { error: { code: 'forbidden', message: '该分析会话属于其他用户' } })
      return
    }
    seats.bindExpertToSession(sessionId, expertId.length > 0 ? expertId : undefined, user.id)
    audit('expert.bind', user, { session: sessionId.slice(0, 8), expert: expertId.length > 0 ? expertId : 'general' })
    sendJson(res, 200, { ok: true })
    return
  }
  if (tail === '' && req.method === 'POST') {
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const op = textField(body, 'op')
    const id = textField(body, 'id')
    // Omitted fields stay undefined so `update` keeps the stored value; an
    // explicit empty string still clears it (the store validates required ones).
    const input = {
      id,
      ...('name' in body ? { name: textField(body, 'name') } : {}),
      ...('profession' in body ? { profession: textField(body, 'profession') } : {}),
      ...('description' in body ? { description: textField(body, 'description') } : {}),
      ...('moduleFamilies' in body
        ? { moduleFamilies: Array.isArray(body['moduleFamilies']) ? body['moduleFamilies'] : [] }
        : {}),
      ...('keywords' in body
        ? { keywords: Array.isArray(body['keywords']) ? body['keywords'] : [] }
        : {}),
      ...('quickPrompts' in body
        ? { quickPrompts: Array.isArray(body['quickPrompts']) ? body['quickPrompts'] : [] }
        : {}),
      ...('promptMd' in body
        ? { promptMd: typeof body['promptMd'] === 'string' ? body['promptMd'] : '' }
        : {}),
    }
    if (op === 'create') {
      const result = seats.experts.create({ ...input, id })
      if ('error' in result) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
        return
      }
      audit('expert.create', user, { expert: result.expert.id, name: result.expert.name })
      sendJson(res, 200, { expert: result.expert })
      return
    }
    if (op === 'update') {
      if (id.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id' } })
        return
      }
      const result = seats.experts.update(id, input)
      if ('error' in result) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
        return
      }
      audit('expert.update', user, { expert: id, name: result.expert.name })
      sendJson(res, 200, { expert: result.expert })
      return
    }
    if (op === 'delete') {
      if (id.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id' } })
        return
      }
      const result = seats.experts.remove(id)
      if ('error' in result) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
        return
      }
      audit('expert.delete', user, { expert: id, name: result.expert.name })
      sendJson(res, 200, { ok: true })
      return
    }
    sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown expert op ${op}` } })
    return
  }
  // ── lifecycle / iteration endpoints ─────────────────────────────────────
  if (tail === 'detail' && req.method === 'GET') {
    const id = (params.get('id') ?? '').trim()
    if (id.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id' } })
      return
    }
    const expert = seats.experts.get(id)
    if (expert === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    // D3：把「知识库到底注入进去多少」一起回给 UI。单条 300 字、整段 6000 字
    // 是必要的成本护栏，但截断以前只发生在提示词里、接口里看不出来，编辑端
    // 以为 200 条都在生效。这个字段让 UI 能把没进模型的条目标出来。
    const injected = knowledgeInjectionReport(expert)
    if (injected !== undefined && (injected.truncated.length > 0 || injected.clipped.length > 0)) {
      console.warn('[experts] 知识注入被截断 id=%s 条目=%d/%d 整段省略=%d 单条截短=%d 字符=%d 整段上限=%d',
        expert.id, injected.entries, injected.total, injected.truncated.length,
        injected.clipped.length, injected.chars, injected.sectionCap)
    }
    // C7 效果评估：模型经 bcp_expert_kb 实际检索命中的知识条目计数
    // （进程生命周期，重启归零）。计数器全店共享，按本专家条目 id 过滤后回传；
    // 运维侧 REST 搜索不计入（C3 口径隔离）。
    const ownIds = new Set(expert.knowledge.map(entry => entry.id))
    const kbHits = seats.experts.knowledgeHits().filter(hit => ownIds.has(hit.entryId))
    // C13 复核提示：无工具命中且 >90 天未更新的条目 → reviewHints（id 列表）。
    // 只提示不自动处理；前端在知识条目卡上渲染「建议复核」徽标。
    const hitMap = new Map(kbHits.map(hit => [hit.entryId, hit.hits]))
    const reviewHints = [...staleKnowledgeIds(expert.knowledge, hitMap)]
    sendJson(res, 200, {
      expert,
      versions: seats.experts.versions(id),
      ...(kbHits.length > 0 ? { kbHits } : {}),
      ...(reviewHints.length > 0 ? { reviewHints } : {}),
      ...(injected === undefined ? {} : { injected }),
    })
    return
  }
  if (tail === 'versions' && req.method === 'GET') {
    const id = (params.get('id') ?? '').trim()
    if (id.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id' } })
      return
    }
    sendJson(res, 200, { versions: seats.experts.versions(id) })
    return
  }
  // 历史清理：默认 dry-run（只返回保留/将删除清单），dryRun:false 才真正删
  // 快照目录并重建索引。只保留每个专家最近 5 个版本，不动当前包与审计日志。
  if (tail === 'history/cleanup' && req.method === 'POST') {
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const id = textField(body, 'id')
    const dryRun = body['dryRun'] !== false
    const result = seats.experts.cleanupHistories({ dryRun, ...(id.length > 0 ? { id } : {}) })
    if (!dryRun) {
      const removed = result.experts.reduce((sum, item) => sum + item.remove.length, 0)
      audit('expert.history.cleanup', user, { expert: id.length > 0 ? id : 'all', removed })
    }
    sendJson(res, 200, { dryRun, ...result })
    return
  }
  // B：知识库「按需取原文」。系统提示词只装得下约 20 条（300 字/条、6000 字/段），
  // 超出预算的条目现在以「id｜标题｜标签」索引进提示词，模型据此判断哪条值得
  // 回查，再打这个接口拿全文。只做子串匹配（一个专家的条目上限 200 条，全表扫
  // 是微秒级），不建索引、不分词——与 `mediaSearch` 的取舍同源。
  // C3：计分检索已收敛为 experts.searchKnowledge 单一实现（REST 与工具共用，
  // 口径不漂移）；REST 端点保留独立计分展示 score 字段（前端历史契约），命中
  // 统计只针对模型推理中的工具调用（expertKbSearch countHits=true）——运维/
  // 前端的手工查询不污染「模型实际依赖哪些条目」的效果评估口径。
  if (tail === 'knowledge/search' && req.method === 'GET') {
    const expertId = (params.get('expert') ?? '').trim()
    if (expertId.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 expert' } })
      return
    }
    const expert = seats.experts.get(expertId)
    if (expert === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    const query = (params.get('q') ?? '').trim()
    const chapter = (params.get('chapter') ?? '').trim()
    const rawLimit = Number(params.get('limit') ?? '')
    // 至多 10 条全文：这个接口是给模型在推理中途调用的，回 200 条全文等于把
    // 整个知识库一次性塞回上下文，反而把它重新变成「长文」。
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 10) : 10
    const needle = query.toLowerCase()
    const chapterNeedle = chapter.toLowerCase()
    const entries = (expert.knowledge ?? []).filter(entry => entry.status !== 'archived'
      && (chapterNeedle.length === 0 || entryChapter(entry).toLowerCase().includes(chapterNeedle)))
    const matched = needle.length === 0
      ? entries.map(entry => ({ entry, score: 0 }))
      : entries
        .map((entry) => {
          const title = entry.title.toLowerCase()
          const content = entry.content.toLowerCase()
          const tags = entry.tags.join(' ').toLowerCase()
          const triggers = (entry.triggers ?? []).join(' ').toLowerCase()
          const titleHits = countOccurrences(title, needle)
          const triggerHits = countOccurrences(triggers, needle)
          const chapterHits = countOccurrences(entryChapter(entry).toLowerCase(), needle)
          const tagHits = countOccurrences(tags, needle)
          const scenarioHits = countOccurrences((entry.scenario ?? '').toLowerCase(), needle)
          const pitfallHits = countOccurrences((entry.pitfall ?? '').toLowerCase(), needle)
          const bodyHits = countOccurrences(content, needle)
          return { entry, score: titleHits * 3 + triggerHits * 3 + chapterHits * 2 + tagHits * 2 + scenarioHits + pitfallHits + bodyHits }
        })
        .filter(hit => hit.score > 0)
        .sort((left, right) => right.score - left.score)
    const mapped = matched.slice(0, limit).map(hit => ({
      id: hit.entry.id,
      type: hit.entry.type,
      title: hit.entry.title,
      content: hit.entry.content,
      tags: hit.entry.tags,
      chapter: entryChapter(hit.entry),
      ...(hit.entry.triggers !== undefined ? { triggers: hit.entry.triggers } : {}),
      ...(hit.entry.scenario !== undefined ? { scenario: hit.entry.scenario } : {}),
      ...(hit.entry.pitfall !== undefined ? { pitfall: hit.entry.pitfall } : {}),
      ...(hit.entry.pinned === true ? { pinned: true } : {}),
      ...(hit.entry.status !== undefined ? { status: hit.entry.status } : {}),
      score: hit.score,
    }))
    sendJson(res, 200, {
      expert: expert.id,
      query,
      ...(chapter.length > 0 ? { chapter } : {}),
      limit,
      total: matched.length,
      entries: mapped,
    })
    return
  }
  if (tail === 'rollback' && req.method === 'POST') {
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const id = textField(body, 'id')
    const version = typeof body['version'] === 'number' ? body['version'] : Number(body['version'])
    if (id.length === 0 || !Number.isInteger(version) || version < 1) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id 与整数 version' } })
      return
    }
    const result = seats.experts.rollback(id, version)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('expert.rollback', user, { expert: id, version, now: result.expert.version })
    sendJson(res, 200, { expert: result.expert })
    return
  }
  // AI derivation: open to every signed-in seat (the chat pill entry point is
  // an analyst workflow), but the endpoint stays server-side config.
  if (tail === 'derive' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const expertId = textField(body, 'expertId')
    if (expertId.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 expertId' } })
      return
    }
    const expert = seats.experts.get(expertId)
    if (expert === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    // Route alignment: the derivation call follows the admin's default
    // analysis model (ModelConfigStore) when one exists — switching the
    // model in the admin UI now also switches knowledge derivation, no
    // restart involved. Deployment env (seats.baseRoute) stays the
    // fallback when no profile is configured.
    const profile = seats.profiles.resolve()
    const route = profile !== undefined
      ? { baseUrl: profile.base_url, model: profile.model, keyEnv: 'DEEPSEEK_API_KEY', apiKey: profile.api_key }
      : seats.baseRoute
    if (route === undefined) {
      sendJson(res, 503, { error: { code: 'invalid_request', message: '未配置模型端点，请先在模型管理中完成部署配置' } })
      return
    }
    const result = await deriveKnowledgeCandidates(route, {
      transcript: typeof body['transcript'] === 'string' ? body['transcript'] : '',
      existing: expert.knowledge.map(entry => ({ type: entry.type, title: entry.title })),
      ...(typeof body['instruction'] === 'string' ? { instruction: body['instruction'] } : {}),
    })
    if ('error' in result) {
      audit('expert.derive.denied', user, { expert: expertId, reason: result.error.slice(0, 100) })
      sendJson(res, 502, { error: { code: 'llm_failed', message: result.error } })
      return
    }
    sendJson(res, 200, { candidates: result.candidates })
    return
  }
  // Ingest: append user-confirmed entries with provenance. Open to any seat
  // because the wizard runs from an analyst's own session; the session
  // ownership gate mirrors bind so nobody attributes work to someone else's
  // session id.
  if (tail === 'ingest' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const id = textField(body, 'id')
    if (id.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id' } })
      return
    }
    if (seats.experts.get(id) === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    const rawSource = body['source']
    const source: Record<string, unknown> = rawSource !== null && typeof rawSource === 'object' && !Array.isArray(rawSource)
      ? rawSource as Record<string, unknown>
      : {}
    const sessionId = typeof source['sessionId'] === 'string' ? source['sessionId'] : ''
    if (sessionId.length > 0) {
      if (!isLegalSessionId(sessionId)) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: '会话 id 格式不合法' } })
        return
      }
      const owner = seats.ownerForSession(sessionId)
      if (owner !== undefined && owner !== user.id && user.role !== 'admin') {
        audit('session.denied', user, { session: sessionId.slice(0, 8) })
        sendJson(res, 403, { error: { code: 'forbidden', message: '该分析会话属于其他用户' } })
        return
      }
    }
    const rawEntries = Array.isArray(body['entries']) ? body['entries'] : []
    if (rawEntries.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供至少一条知识条目' } })
      return
    }
    // Batch-level provenance: every entry in one wizard run shares the same
    // case/session source; entry-level source fields are overwritten.
    const entries = rawEntries.map(entry =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? { ...(entry as Record<string, unknown>), source }
        : entry)
    const result = seats.experts.addEntries(id, entries)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('expert.ingest', user, {
      expert: id,
      added: result.added.length,
      duplicates: result.duplicates.length,
      case: typeof source['caseId'] === 'string' ? source['caseId'].slice(0, 40) : '',
      session: sessionId.slice(0, 8),
    })
    sendJson(res, 200, result)
    return
  }
  // L3 auto-ingest pool: the client derives after an analysis round and
  // parks the candidates here; nothing reaches the knowledge base until a
  // human confirms. Same open posture as derive/ingest (analyst workflow),
  // with the same session-ownership gate on add.
  if (tail === 'pending' && req.method === 'GET') {
    const id = (params.get('id') ?? '').trim()
    if (id.length === 0 || seats.experts.get(id) === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    sendJson(res, 200, { entries: seats.experts.pendingList(id) })
    return
  }
  if (tail === 'pending' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const op = textField(body, 'op')
    const id = textField(body, 'id')
    if (id.length === 0 || seats.experts.get(id) === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    if (op === 'add') {
      const rawEntries = Array.isArray(body['entries']) ? body['entries'] : []
      if (rawEntries.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供至少一条候选条目' } })
        return
      }
      const rawSource = body['source']
      const source: Record<string, unknown> = rawSource !== null && typeof rawSource === 'object' && !Array.isArray(rawSource)
        ? rawSource as Record<string, unknown>
        : {}
      const sessionId = typeof source['sessionId'] === 'string' ? source['sessionId'] : ''
      if (sessionId.length > 0) {
        if (!isLegalSessionId(sessionId)) {
          sendJson(res, 400, { error: { code: 'invalid_request', message: '会话 id 格式不合法' } })
          return
        }
        const owner = seats.ownerForSession(sessionId)
        if (owner !== undefined && owner !== user.id && user.role !== 'admin') {
          audit('session.denied', user, { session: sessionId.slice(0, 8) })
          sendJson(res, 403, { error: { code: 'forbidden', message: '该分析会话属于其他用户' } })
          return
        }
      }
      const entries = rawEntries.map(entry =>
        entry !== null && typeof entry === 'object' && !Array.isArray(entry)
          ? { ...(entry as Record<string, unknown>), source }
          : entry)
      const result = seats.experts.pendingAdd(id, entries)
      if ('error' in result) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
        return
      }
      audit('expert.pending', user, { expert: id, op: 'add', added: result.added, skipped: result.skipped })
      sendJson(res, 200, result)
      return
    }
    const entryIds = Array.isArray(body['entryIds'])
      ? body['entryIds'].filter((item): item is string => typeof item === 'string')
      : []
    if (op === 'confirm') {
      if (entryIds.length === 0) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 entryIds' } })
        return
      }
      const result = seats.experts.pendingConfirm(id, entryIds)
      if ('error' in result) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
        return
      }
      audit('expert.pending', user, { expert: id, op: 'confirm', added: result.added.length, duplicates: result.duplicates.length })
      sendJson(res, 200, result)
      return
    }
    if (op === 'discard') {
      const dropped = seats.experts.pendingDiscard(id, entryIds)
      audit('expert.pending', user, { expert: id, op: 'discard', dropped })
      sendJson(res, 200, { dropped })
      return
    }
    sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown pending op ${op}` } })
    return
  }
  // Composed-guidance preview: what the model actually sees for this expert
  // (identity + prompt.md + knowledge + discipline). Powers the detail
  // sheet's "最终提示词" tab.
  if (tail === 'guidance' && req.method === 'GET') {
    const id = (params.get('id') ?? '').trim()
    const expert = id.length > 0 ? seats.experts.get(id) : undefined
    if (expert === undefined) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '专家不存在' } })
      return
    }
    sendJson(res, 200, { guidance: renderExpertGuidance(expert) })
    return
  }
  // Secondary edits on already-ingested entries (detail sheet), admin-gated.
  if (tail === 'knowledge' && req.method === 'POST') {
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
      return
    }
    const body = await readJsonObject(req, res)
    if (body === null) return
    const op = textField(body, 'op')
    const id = textField(body, 'id')
    const entryId = textField(body, 'entryId')
    const entryIds = Array.isArray(body['entryIds'])
      ? body['entryIds'].filter((item): item is string => typeof item === 'string')
      : (entryId.length > 0 ? [entryId] : [])
    if (id.length === 0 || (op !== 'add' && entryIds.length === 0)) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 id 与 entryId/entryIds' } })
      return
    }
    const entryFields = {
      ...('type' in body ? { type: body['type'] } : {}),
      ...('title' in body ? { title: body['title'] } : {}),
      ...('content' in body ? { content: body['content'] } : {}),
      ...('tags' in body ? { tags: Array.isArray(body['tags']) ? body['tags'] : [] } : {}),
      ...('chapter' in body ? { chapter: body['chapter'] } : {}),
      ...('triggers' in body ? { triggers: body['triggers'] } : {}),
      ...('scenario' in body ? { scenario: body['scenario'] } : {}),
      ...('pitfall' in body ? { pitfall: body['pitfall'] } : {}),
      ...('pinned' in body ? { pinned: body['pinned'] } : {}),
      ...('status' in body ? { status: body['status'] } : {}),
    }
    let result: ExpertResult
    if (op === 'remove') {
      result = seats.experts.removeEntries(id, entryIds)
    } else if (op === 'archive' || op === 'restore') {
      result = seats.experts.archiveEntries(id, entryIds, op === 'archive' ? body['archived'] !== false : false)
    } else if (op === 'move') {
      result = seats.experts.moveEntries(id, entryIds, textField(body, 'chapter'))
    } else if (op === 'pin') {
      result = seats.experts.pinEntries(id, entryIds, body['pinned'] !== false)
    } else if (op === 'update') {
      result = seats.experts.updateEntry(id, entryId.length > 0 ? entryId : (entryIds[0] ?? ''), entryFields)
    } else if (op === 'add') {
      result = seats.experts.addEntry(id, entryFields)
    } else {
      sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown knowledge op ${op}` } })
      return
    }
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    audit('expert.knowledge', user, { expert: id, entry: entryId.length > 0 ? entryId : entryIds.length, op })
    sendJson(res, 200, { expert: result.expert })
    return
  }
  sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown experts endpoint ${tail}` } })
}

async function handleModelsApi(
  seats: AccountSeats,
  req: IncomingMessage,
  res: ServerResponse,
  tail: string,
  _params: URLSearchParams,
  user: PublicUser,
): Promise<void> {
  const isAdmin = user.role === 'admin'
  if ((tail === '' || tail === 'selectable') && req.method === 'GET') {
    if (isAdmin) sendJson(res, 200, { profiles: seats.profiles.list(), defaultId: seats.profiles.defaultProfileId })
    else sendJson(res, 200, { selectable: seats.profiles.listSelectable() })
    return
  }
  if (!isAdmin) {
    sendJson(res, 403, { error: { code: 'forbidden', message: '需要管理员权限' } })
    return
  }
  // Vision profiles ride straight into a running bridge: without this the
  // saved model would only apply on the next engine respawn. Best effort —
  // never fail the save because the push didn't land.
  const pushVision = async (): Promise<void> => {
    try {
      await seats.pushVisionEnv?.(seats.profiles.visionProfile())
    } catch { /* best effort */ }
  }
  if (tail === 'default' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const result = seats.profiles.setDefault(textField(body, 'id'))
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    const mirror = await syncSessionModels(seats.ctx, seats.profiles, seats.baseRoute)
    sendJson(res, 200, { ok: true, ...(mirror.warning === undefined ? {} : { warning: mirror.warning }) })
    return
  }
  if (tail === 'test' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    // The key may arrive masked-round-tripped (empty = use the stored one).
    const profileId = textField(body, 'id')
    const stored = profileId.length > 0 ? seats.profiles.resolve(profileId) : undefined
    const baseUrl = textField(body, 'baseUrl') || stored?.base_url || ''
    const apiKey = textField(body, 'apiKey') || stored?.api_key || ''
    const model = textField(body, 'model') || stored?.model || ''
    if (baseUrl.length === 0 || model.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: '需提供 baseUrl 与 model（或先保存配置）' } })
      return
    }
    const outcome = await probeModelEndpoint(baseUrl, apiKey, model)
    sendJson(res, outcome.ok ? 200 : 502, outcome.ok ? { ok: true, message: outcome.message } : {
      error: { code: 'invalid_request', message: outcome.message },
    })
    return
  }
  if (tail === '' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const tuning = parseTuning(body)
    if ('error' in tuning) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: tuning.error } })
      return
    }
    const roleInput = textField(body, 'role')
    const result = seats.profiles.create({
      name: textField(body, 'name'),
      baseUrl: textField(body, 'baseUrl'),
      apiKey: textField(body, 'apiKey'),
      model: textField(body, 'model'),
      ...tuning,
      ...(roleInput.length === 0 ? {} : { role: roleInput }),
      enabled: body['enabled'] !== false,
    })
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    const mirror = await syncSessionModels(seats.ctx, seats.profiles, seats.baseRoute)
    await pushVision()
    sendJson(res, 200, { profile: result.profile, ...(mirror.warning === undefined ? {} : { warning: mirror.warning }) })
    return
  }
  const parts = tail.split('/').filter(part => part.length > 0)
  const profileId = parts[0] ?? ''
  const action = parts[1] ?? ''
  if (profileId.length === 0) {
    sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown models endpoint ${tail}` } })
    return
  }
  if (action === '' && req.method === 'POST') {
    const body = await readJsonObject(req, res)
    if (body === null) return
    const patch: Record<string, unknown> = {}
    if ('name' in body) patch['name'] = textField(body, 'name')
    if ('baseUrl' in body) patch['baseUrl'] = textField(body, 'baseUrl')
    if ('apiKey' in body) patch['apiKey'] = textField(body, 'apiKey')
    if ('model' in body) patch['model'] = textField(body, 'model')
    if ('role' in body) patch['role'] = textField(body, 'role')
    if ('enabled' in body) patch['enabled'] = body['enabled'] !== false
    // Tuning fields ride the patch only when the request mentions them, so an
    // edit that touches nothing else never clears stored values. Blank string
    // or null clears back to the engine default (parseTuning skips blanks, so
    // blank is translated to an explicit null here).
    for (const key of ['temperature', 'maxTokens', 'contextLength', 'timeout'] as const) {
      if (!(key in body)) continue
      const raw = body[key]
      if (raw === null || raw === '') { patch[key] = null; continue }
      const tuning = parseTuning({ [key]: raw })
      if ('error' in tuning) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: tuning.error } })
        return
      }
      if (tuning[key] !== undefined) patch[key] = tuning[key]
    }
    const result = seats.profiles.update(profileId, patch)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    const mirror = await syncSessionModels(seats.ctx, seats.profiles, seats.baseRoute)
    await pushVision()
    sendJson(res, 200, { profile: result.profile, ...(mirror.warning === undefined ? {} : { warning: mirror.warning }) })
    return
  }
  if (action === 'delete' && req.method === 'POST') {
    const result = seats.profiles.remove(profileId)
    if ('error' in result) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: result.error } })
      return
    }
    const mirror = await removeSessionModel(seats.ctx, profileId)
    await pushVision()
    sendJson(res, 200, { ok: true, ...(mirror.warning === undefined ? {} : { warning: mirror.warning }) })
    return
  }
  sendJson(res, 404, { error: { code: 'invalid_request', message: `unknown models endpoint ${tail}` } })
}

/** Minimal OpenAI-compatible chat probe with a hard 15 s budget. */
async function probeModelEndpoint(baseUrl: string, apiKey: string, model: string):
Promise<{ ok: boolean; message: string }> {
  // SSRF gate: the probe fires a server-side POST with the stored API key, so
  // the base URL must point at an HTTP(S) host — never at the service's own
  // loopback/内网 metadata addresses or a non-http scheme (file:/gopher:…).
  let parsed: URL
  try {
    parsed = new URL(`${baseUrl.replace(/\/+$/u, '')}/chat/completions`)
  } catch {
    return { ok: false, message: 'baseUrl 不是合法 URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: '只允许 http/https 端点' }
  }
  const host = parsed.hostname.toLowerCase()
  const loopback = host === 'localhost' || host === '::1' || host === '[::1]'
    || /^127\./u.test(host) || /^0\./u.test(host) || host === '0.0.0.0'
    || /^169\.254\./u.test(host) || host.endsWith('.internal')
  if (loopback) {
    return { ok: false, message: '内网/环回地址不允许作为模型端点' }
  }
  const url = parsed.toString()
  const controller = new AbortController()
  const timer = setTimeout(() =>{  controller.abort() }, 15_000)
  try {
    const response = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 4, stream: false }),
    })
    if (response.ok) return { ok: true, message: `连接成功（HTTP ${response.status}）` }
    const text = await response.text().catch(() => '')
    return { ok: false, message: `端点返回 HTTP ${response.status}${text.length > 0 ? `：${text.slice(0, 200)}` : ''}` }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `连接失败：${message}` }
  } finally {
    clearTimeout(timer)
  }
}

// ── phase-2 path routing (L1: syntax admission + legacy 302) ─────────────────
//
// 唯一权威路由表见设计文档 §2.1（ROUTING-DESIGN-2026-11-06.md）：
//   /bcp/cases                              → view=cases    案件列表
//   /bcp/cases/<caseId>                     → view=case     案件详情
//   /bcp/cases/<caseId>/clues               → view=clues    线索库
//   /bcp/cases/<caseId>/data                → view=data     数据浏览
//   /bcp/cases/<caseId>/analysis            → view=analysis 非页面路由（页面端客户端 302 回案件详情）
//   /bcp/clues  /bcp/data                   → 无案变体
// 三处同构实现（改一处必改三处，注释互相引用）：
//   服务端  → 本文件 ROUTE_TAIL_RE
//   页面端  → assets/page/router.js ROUTE_RE
//   宿主端  → ui-forensics-nav/src/client/bridge.ts caseIdFromRoute
// 注意：`/bcp/graph?tasks=` 是 GraphPanel 的 API 路径，刻意**不**进路由表。

/** 路由 tail 语法：caseId 段 `[^/]+` 且 ≤128 字符；与 router.js ROUTE_RE 同构。 */
const ROUTE_TAIL_RE = /^(?:cases(?:\/[^/]{1,128}(?:\/(?:clues|data|analysis))?)?|clues|data)$/u

/**
 * True when the `/bcp/<tail>` request is a routed page (serve `index.html`;
 * the page's router.js interprets the path).
 * @param tail - pathname with the `/bcp/` prefix stripped.
 */
function isRouteTail(tail: string): boolean {
  return ROUTE_TAIL_RE.test(tail)
}

// ── 阶段三：个人化 URL（/bcp/<user>/cases、/bcp/<user>/<caseId>/<module>）────
//
// 每个登录用户的地址带自己的用户名段；顶层导航一律 302 进宿主外壳
// `/app?bcpPath=<encodeURIComponent(pathname+search)>`，URL 即状态。页面路径
// 语义（view 解析、子状态 query）由 /bcp 前缀与页面端 router.js 承担，这里
// 只做语法准入与跳转：
//   /bcp/<user>/cases                       → 案件列表（外壳 case-library）
//   /bcp/<user>/<caseId>                    → 案件信息（= /info）
//   /bcp/<user>/<caseId>/<info|data|clues|analysis|graph|report> → 六模块
//   /bcp/cases…、/bcp/clues、/bcp/data       → 旧地址，302 归一到个人化路径
// 三处同构实现（改一处必改三处，注释互相引用）：
//   服务端  → 本文件 PERSONAL_TAIL_RE / MODULE_LEAVES
//   页面端  → assets/page/router.js ROUTE_RE（旧地址形态，个人化段在服务端剥除）
//   宿主端  → ui-forensics-nav/src/client/index.ts parseBcpPath / personalPathOf

/** 案件模块 leaf → 宿主面板语义（info 缺省 = 案件信息）。 */
const MODULE_LEAVES = ['info', 'data', 'clues', 'analysis', 'graph', 'report'] as const

/**
 * 个人化 tail 语法：`<seg>/cases` 或 `<seg>/<caseId>[/leaf]`（≥两段；单段
 * 不是本表管辖）。seg 是用户名段（非保留字，服务端在此校验），caseId 与
 * leaf 规则同阶段二正则（≤128 字符、无 `/`；leaf 只认六模块词）。
 * 组：1=seg，2=caseId（undefined=案件列表），3=leaf。
 * 正则由 MODULE_LEAVES 拼装：模块词表只写这一处。
 */
const PERSONAL_TAIL_RE = new RegExp(
  `^([^/]{1,128})\\/(?:cases|([^/]{1,128})(?:\\/(${MODULE_LEAVES.join('|')}))?)\\/?$`,
  'u',
)

/** 第一段是基础设施名，绝不解释为用户名（与既有路由/资产名保持排他）。 */
const RESERVED_SEGMENTS = new Set([
  'login', 'cases', 'clues', 'data', 'api', 'app', 'connect', 'index.html',
  'app.css', 'app.js', 'auth.js', 'router.js', 'rail.js', 'rail.css',
  'cases.css', 'cases.js', 'case.js', 'browse.css', 'browse.js',
  'clues.css', 'clues.js',
])

/**
 * tail 的 leaf 是否为数据页：旧路由形态 `…/data`（含裸 `/bcp/data`）或个人化
 * 形态 `<seg>/<caseId>/data`。
 */
function isDataLeaf(tail: string): boolean {
  if (/(?:^|\/)data\/?$/u.test(tail)) return true
  const match = PERSONAL_TAIL_RE.exec(tail)
  return match !== null && !RESERVED_SEGMENTS.has(match[1] ?? '') && match[3] === 'data'
}

/** 数据页深链子状态键（browse.js 启动时直接读取的 query 参数，含目录树 app 入口）。 */
const DATA_DEEPLINK_KEYS = ['task', 'module', 'record', 'peer', 'kind', 'app'] as const

function hasDataDeeplink(params: URLSearchParams): boolean {
  return DATA_DEEPLINK_KEYS.some(key => (params.get(key) ?? '').length > 0)
}

/**
 * 阶段三判定：这条 `/bcp/<tail>` 要不要 302、302 到哪。
 *
 * 顺序（调用方已过登录栅栏 refusedByFence）：
 *   1. embed=1（外壳面板的 iframe 内容请求）→ undefined：直接 serve index.html，
 *      绝不 302 进外壳（会嵌出第二套外壳）。
 *   2. 旧路由形态（ROUTE_TAIL_RE）→ 归一到个人化路径；无账号体系（seats 为
 *      undefined）时不归一、维持阶段二行为（serve index.html）。
 *   3. 个人化形态（PERSONAL_TAIL_RE，seg 非保留字）→ 账号语义三连跳。
 *   其余 → undefined（阶段二行为：serve index.html）。
 *
 * 无账号体系时整段返回 undefined：tooling 组合没有登录态，任何 302 都会把
 * 页面锁死在外壳外面。
 * @param seats - 账号 seat（users.userFromRequest 在此判 bcp_session）。
 * @param tail - pathname 剥掉 `/bcp/` 后的剩余段。
 * @param params - 请求 query（原样透传到 bcpPath 上）。
 * @param req - 请求本体（读 cookie 判会话归属）。
 * @returns 302 目标；undefined = 按阶段二行为 serve index.html。
 */
function personalRouteRedirect(
  seats: AccountSeats | undefined,
  tail: string,
  params: URLSearchParams,
  req: IncomingMessage,
): string | undefined {
  // (1) 外壳 iframe 内容：永远直接给页面文档。query 里的 embed=1 是宿主
  //     EmbeddedBcpPage 生成 src 时写入的，第三方手动加也无害——它只是让这条
  //     请求拿不到 302。
  if (params.get('embed') === '1') return undefined
  // 无账号体系的组合：整个阶段三不生效（也无「会话用户名」可判）。
  if (seats === undefined) return undefined
  const viewer = seats.users.userFromRequest(req)
  const withQuery = (path: string): string => {
    const suffix = params.toString()
    return suffix.length > 0 ? `${path}?${suffix}` : path
  }
  const toApp = (path: string): string => `/app?bcpPath=${encodeURIComponent(withQuery(path))}`

  // (2.5) 数据页旧深链直出（验收 A6：旧深链 100% 落位）。宿主外壳的 bcpPath
  //      解析只认路径段，query 子状态（task/module/record/peer/kind/app）会在
  //      外壳里丢掉、落成案件信息页。这类链接绕开外壳：旧路由形态直接返回
  //      undefined（调用方 isRouteTail 命中 → serve index.html，阶段二行为，
  //      页面端 router.js 自己读 query 落位）；个人化形态不能 undefined——
  //      `<seg>/<caseId>/data` 不在 isRouteTail 里，会落进资产查找变 404，
  //      所以改写 302 到旧路由形态再走同一条直出路径。无子状态的 data 入口
  //      仍 302 进外壳。
  if (viewer !== undefined && isDataLeaf(tail) && hasDataDeeplink(params)) {
    const personal = /^([^/]{1,128})\/([^/]{1,128})\/data\/?$/u.exec(tail)
    if (personal !== null && !RESERVED_SEGMENTS.has(personal[1] ?? '')) {
      return withQuery(`/bcp/cases/${encodeURIComponent(personal[2] ?? '')}/data`)
    }
    return undefined
  }

  // (2) 旧路由形态 → 个人化归一。未登录的旧链接也照跳登录页（带原地址）。
  if (ROUTE_TAIL_RE.test(tail)) {
    if (viewer === undefined) return withQuery('/bcp/login')
    const name = encodeURIComponent(viewer.username)
    if (tail === 'clues' || tail === 'data') return withQuery(`/bcp/${name}/cases`)
    if (tail === 'cases') return withQuery(`/bcp/${name}/cases`)
    // cases/<id>(/<leaf>)?：leaf ∈ clues|data|analysis 照搬；缺 leaf → info。
    const match = /^cases\/([^/]{1,128})(?:\/(clues|data|analysis))?$/u.exec(tail)
    if (match === null) return withQuery(`/bcp/${name}/cases`)
    const leaf = match[2] ?? 'info'
    return withQuery(`/bcp/${name}/${encodeURIComponent(match[1] ?? '')}/${leaf}`)
  }

  // (3) 个人化形态。seg 是保留字时这不是个人地址（落回阶段二行为）。
  const match = PERSONAL_TAIL_RE.exec(tail)
  if (match === null || RESERVED_SEGMENTS.has(match[1] ?? '')) return undefined
  const seg = match[1] ?? ''
  const caseId = match[2]
  const leaf = match[3]
  if (caseId === undefined) {
    // 案件列表：未登录 → 登录页；他人地址 → 自己的列表；自己 → 外壳。
    if (viewer === undefined) return withQuery('/bcp/login')
    if (seg !== viewer.username) return withQuery(`/bcp/${encodeURIComponent(viewer.username)}/cases`)
    return toApp(`/bcp/${seg}/cases`)
  }
  // 案件页：未登录 → 登录页；他人地址 → 自己的同路径；自己 → 外壳。
  if (viewer === undefined) return withQuery('/bcp/login')
  const selfName = encodeURIComponent(viewer.username)
  const pathSuffix = leaf === undefined
    ? `/${encodeURIComponent(caseId)}`
    : `/${encodeURIComponent(caseId)}/${leaf}`
  if (seg !== viewer.username) return withQuery(`/bcp/${selfName}${pathSuffix}`)
  return toApp(`/bcp/${seg}${pathSuffix}`)
}

/**
 * 旧 `?view=` query 到路径形态的归一化（设计文档 §2.2 全表）。
 * 规则：路由键（view/case）进路径；其余 query（task/session/module/record/
 * tab/q/r 及宿主透传参数）原样保留在 302 Location 上。其余/未知 view 不重定向，
 * 维持现状（serve index.html）。调用方须在登录栅栏（refusedByFence）之后判定。
 * @param params - 请求的 query 参数。
 * @returns 302 目标路径（以 `/bcp` 开头）；undefined = 不重定向。
 */
function legacyViewRedirect(params: URLSearchParams): string | undefined {
  const view = params.get('view')
  if (view === null) return undefined
  const rest = new URLSearchParams(params)
  rest.delete('view')
  const caseId = (rest.get('case') ?? '').trim()
  rest.delete('case')
  const suffix = rest.toString()
  const withQuery = (path: string): string => suffix.length > 0 ? `${path}?${suffix}` : path
  switch (view) {
    case 'cases':
      return withQuery('/bcp/cases')
    case 'case':
      // /bcp?view=case（无 case）→ /bcp/cases
      return caseId.length > 0 ? withQuery(`/bcp/cases/${encodeURIComponent(caseId)}`) : withQuery('/bcp/cases')
    case 'clues':
      return caseId.length > 0 ? withQuery(`/bcp/cases/${encodeURIComponent(caseId)}/clues`) : withQuery('/bcp/clues')
    case 'data':
      return caseId.length > 0 ? withQuery(`/bcp/cases/${encodeURIComponent(caseId)}/data`) : withQuery('/bcp/data')
    case 'analysis':
      // /bcp?view=analysis（无 case）→ /bcp/cases；有 case 先到
      // /bcp/cases/<id>/analysis，页面端 app.js 再客户端 302 回案件详情（§1.3）。
      return caseId.length > 0 ? withQuery(`/bcp/cases/${encodeURIComponent(caseId)}/analysis`) : withQuery('/bcp/cases')
    default:
      // 其它/未知 view：不 302（老链接兜底 = serve index.html）。
      return undefined
  }
}
