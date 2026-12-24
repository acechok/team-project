/**
 * Host service owning the embedded Python BCP engine. It resolves the child's
 * launch configuration, starts it lazily through the `subprocess` seam, maps a
 * caller Session to its evidence task, and exposes the autonomous-analysis job
 * lifecycle plus the evidence-center read model. This module carries no BCP
 * parsing logic: the Python engine owns that.
 * @module @deepseek-ai/dsh-bcp-data-service
 */

import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { renderExpertGuidance } from './expert-guidance.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import { createSubprocessEngine, EngineError } from './engine.ts'
import type { EngineClient } from './engine.ts'
import { groupByArchive, mergeQueryPages, mergeStats } from './multi.ts'
import type { TaskScoped } from './multi.ts'
import { isIpv4Loopback, LoopbackV6Forwarder } from './loopback-forwarder.ts'
import { registerEvidenceCenterRoutes } from './routes.ts'
import { CaseError, CaseStore } from './cases.ts'
import { UserStore } from './users.ts'
import { ModelConfigStore } from './model-config.ts'
import { ExpertStore } from './experts.ts'
import type { KnowledgeEntry } from './experts.ts'
import { syncSessionModels } from './session-model-mirror.ts'
import type { PublicUser } from './users.ts'
import type { ModelProfile } from './model-config.ts'
import type {
  BcpError, BuildChainRequest, BuildChainResult,
  CaseCreateRequest, CaseRecord, CaseSummary, CaseUpdateRequest,
  ChainPage, ChatAccount, ChatConversation, ChatIndex, ChatLocate, ChatPlatform, ChatTimeline, ChatTimelineRequest, ClueDraft, CluePage,
  ClueQuery, ClueRecord, ClueStatus,
  ExportReportRequest, ExportReportResult,
  EvidenceQueryResult, EvidenceQuerySpec, EvidenceStatsResult, EvidenceStatsSpec,
  KbPage, KbSearchRequest,
  CorroborateRequest, CorroborateResult, GraphClue, GraphResult, ReportResult,
  DiskSnapshot,
  MoneyFlowFilter, MoneyFlowResult, EntityLinkResult, EventWindowRequest, EventWindowResult,
  NetworkMiningResult, AnomalyScanResult, TermMineResult, GroupSendersResult,
  PivotSpec, PivotResult, AnomalyDetectSpec, AnomalyDetectResult, TimeSeriesSpec, TimeSeriesResult,
  ReadDocumentRequest, ReadDocumentResult, TimelineSpec, TimelineResult,
  RunCodeResult,
  MediaDescribeResult, MediaDescribeJob, MediaDescribeState, MediaLookResult, MediaTranscribeState, ChatSummary, ModuleSummary, PrepareRequest, PrepareResult, PriorWork, PriorWorkMedia, RecordDetail, RecordPage, RecordRef, ReportFile, SavedClue,
  MediaSearchResult, MediaTextMatch,
  SearchRequest, SearchResult, ScopeTask, SessionScope, TaskSummary,
} from './types.ts'

export type * from './types.ts'
export { EngineError } from './engine.ts'
export { CaseError } from './cases.ts'
export { UserStore, SESSION_COOKIE, sessionCookie } from './users.ts'
export type { PublicUser, UserRole } from './users.ts'
export { ModelConfigStore } from './model-config.ts'
export type { ModelProfile, ModelProfileView } from './model-config.ts'
export { ExpertStore } from './experts.ts'
export type { ExpertRecord, ExpertMatch, ExpertInput, ExpertResult, KnowledgeEntry } from './experts.ts'
export { registerEvidenceCenterRoutes } from './routes.ts'
export type { EvidenceCenterSource } from './routes.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Embedded BCP forensic engine: job lifecycle and evidence-center reads. */
    bcp: BcpDataService
  }
}

/** Deployment configuration for the embedded engine. */
export interface Config {
  /**
   * Python interpreter used to launch the bridge. Omission defaults to
   * `python3`; a Windows deployment states `python`.
   */
  pythonExecutable?: string
  /**
   * Absolute path to the bridge entry script. Omission resolves the script
   * shipped beside this package under `assets/bridge/bcp_bridge.py`.
   */
  bridgeScript?: string
  /**
   * Working directory for the child: the vendored engine root. Omission
   * resolves the engine shipped under `assets/engine`.
   */
  engineRoot?: string
  /**
   * Extra environment entries merged onto the scrubbed parent environment,
   * for example the intranet model endpoint and key the engine reads.
   */
  engineEnv?: Record<string, string>
  /** Per-request reply deadline in milliseconds; omission defaults to 30000. */
  requestTimeoutMs?: number
  /**
   * Reply deadline for one package import in milliseconds; omission defaults
   * to 1800000. Extraction and ingestion of a real package runs far longer
   * than a page read, so it must not share the read deadline.
   */
  prepareTimeoutMs?: number
  /** TERM-to-KILL grace for the child's managed range; omission defaults to 5000. */
  graceMs?: number
  /** In-memory capture cap per stream in bytes; omission defaults to 1048576. */
  captureBytes?: number
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30000

/**
 * Deployment override for the per-request reply deadline (patch.yml has no
 * key for it): set `BCP_REQUEST_TIMEOUT_MS` in the rendered environment — the
 * server's own process environment counts — and slow cold boots or loaded
 * machines get a longer window without editing the package. Invalid values
 * keep the 30 s default rather than sabotaging the launch.
 */
function resolveRequestTimeoutMs(): number {
  const raw = process.env['BCP_REQUEST_TIMEOUT_MS']
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_REQUEST_TIMEOUT_MS
  const value = Number(raw)
  // Same validation bounds as the config schema (1 s .. 10 min).
  return Number.isFinite(value) && value >= 1000 && value <= 600000
    ? Math.floor(value)
    : DEFAULT_REQUEST_TIMEOUT_MS
}
const DEFAULT_PREPARE_TIMEOUT_MS = 1_800_000

/** P0-5b：超时后那条 `prepareCancel` 自己的答复上限。它只置一个标志位，
 * 正常情况下毫秒级返回；5 s 是为了引擎半死（stdin 可写但不再回话）时不至于
 * 把这条 fire-and-forget 的 promise 吊到进程退出。 */
const CANCEL_TIMEOUT_MS = 5000

// ── P0-8 磁盘空间预检的口径 ────────────────────────────────────────────────
/** 落库膨胀的兜底倍数（BCP_DISK_FACTOR，默认 120）。**只在没有 zip 分类账
 * 可用时才用**（非 zip 包、损坏 zip、加密 zip）：纯文本包实测 4.1 MB → 库
 * 335 MB ≈ 82×，另有解压临时目录同量级；120× 是给索引/实体表/媒体缓存的余量。
 * 调大只会更早拒（更保守），调小会让大包在建库中途把盘写满。 */
const DISK_FACTOR_DEFAULT = 120
/** 导入结束后必须还给系统留的余量（MB）。写满盘会让所有人一起失败，而且
 * 失败发生在解析中途——已投入的几十分钟全废。 */
const DISK_RESERVE_MB_DEFAULT = 2048

// ── P0-8b zip 内容分类计费（2026-12-03 v5.6.3）────────────────────────────
// 120× 是拿「zip 压缩字节 → 库」校准的；真实检材包大多是大头媒体（照片/视频/
// 音频），它们落媒体库是 1:1 字节拷贝、零膨胀。635 MB 的真实包（82% mp4）按
// 旧公式要 79 GB，实际只需 ~5 GB——差 16 倍，会把装得下的大检材误拒在小盘上。
/** zip 内文本类条目（.bcp 等）落库膨胀倍数。**锚点是 bcp 解压后原文字节**：
 * 实测两档——FTS 开启的小库（104,389 行）25.6 MB → 383 MB ≈ 15×；
 * FTS 降档的大库（58,273 行，超 BCP_FTS_MAX_ROWS=50000）20.5 MB → 112 MB ≈ 5.5×。
 * 大包必降档是常态，取 6× 贴实际；FTS 开启那档的差额由 BCP_DISK_RESERVE_MB
 * 兜底（2 GB 远大于小库增量）。不取 20×——那是把最坏档再叠 27% 余量，
 * 加上 reserve 就成了双重保守，预期虚高到实际的 5 倍、失去参考价值。
 * 注意不是 100×——那是 zip 压缩字节的口径，解压已膨胀过一次。 */
const DISK_TEXT_GROW_FACTOR = 6
/** 媒体类条目（图片/视频/音频）落媒体库是原字节拷贝：1 倍，零膨胀。 */
const DISK_MEDIA_FACTOR = 1
// 解析期解压临时目录不再单列：它由 BCP_DISK_RESERVE_MB（默认 2 GB）吸收。
// 实测 463 MB 包解压 529 MB < 2 GB；更大的包文本量也大，文本项已同步抬高。
// 单列会在 reserve 之上再叠一层，预期再次虚高——这正是本次要消除的双重保守。

/** 媒体扩展名（小写、含点）。落媒体库 1:1，零膨胀。未列出的后缀按文本算
 * （宁可高估不低估：高估只多拒一点，低估会写爆盘）。 */
const MEDIA_EXTENSIONS = new Set([
  // 图片
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.heic', '.avif',
  // 视频
  '.mp4', '.avi', '.mov', '.mkv', '.wmv', '.flv', '.3gp', '.m4v', '.ts', '.webm',
  // 音频
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.amr', '.wma', '.ape',
])

interface ZipBudget {
  /** 媒体字节（1:1 落盘） */
  mediaBytes: number
  /** 文本字节（按 TEXT_GROW_FACTOR 膨胀落库） */
  textBytes: number
  /** 解压后全部条目字节（解析期间临时目录） */
  totalBytes: number
  /** 条目数（诊断用） */
  entries: number
}

/**
 * 读 zip 的中心目录（文件尾索引区），按扩展名分类统计字节。只顺序读尾部
 * ~64 KB + 逐条目头，不解压任何数据，460 MB 包耗时 <50 ms。
 *
 * 返回 undefined 表示「这张 zip 没法记账」：EOCD 签名找不到（非 zip / 截断 /
 * 自解压壳）、或中心目录声明的长度读不到。调用方回退旧的整包倍数公式。
 * ZIP64（>4 GB 或 >65535 条目）中心目录在 EOCD 前面，这里读 1 MB 尾窗覆盖它。
 */
function zipBudget(sourcePath: string): ZipBudget | undefined {
  let fd: number
  try {
    fd = openSync(sourcePath, 'r')
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    // EOCD 固定 22 字节起，注释最长 65535：尾窗至少覆盖两者；ZIP64 再多读 1 MB。
    const window = Math.min(size, 22 + 65535 + 1024 * 1024)
    const tail = Buffer.alloc(window)
    const got = readSync(fd, tail, 0, window, size - window)
    if (got < 22) return undefined
    // 从后往前找 EOCD 签名 0x06054b50（容忍 zip 注释字节）
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return undefined
    let entryCount = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)
    // ZIP64：magic 0x06064b50 在 EOCD 前 20 字节处（还差 12 字节定位符）
    if (entryCount === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
      const z64 = eocd - 20
      if (z64 >= 0 && tail[z64] === 0x50 && tail[z64 + 1] === 0x4b
        && tail[z64 + 2] === 0x06 && tail[z64 + 3] === 0x07) {
        // ZIP64 EOCD 定位符里的 offset 指向 ZIP64 EOCD——可能超出尾窗，单独读
        const z64Offset = Number(tail.readBigUInt64LE(z64 + 8))
        const z64rec = Buffer.alloc(56)
        const got64 = readSync(fd, z64rec, 0, 56, z64Offset)
        if (got64 === 56 && z64rec[0] === 0x50 && z64rec[1] === 0x4b
          && z64rec[2] === 0x06 && z64rec[3] === 0x06) {
          entryCount = Number(z64rec.readBigUInt64LE(32))
          cdSize = Number(z64rec.readBigUInt64LE(40))
          cdOffset = Number(z64rec.readBigUInt64LE(48))
        }
      }
    }
    if (cdOffset <= 0 || cdSize <= 0 || entryCount === 0) return undefined
    // 中心目录整体读入（几十 MB 以内；10 万条目 ≈ 2 MB）
    const cd = Buffer.alloc(Math.min(cdSize, 64 * 1024 * 1024))
    const gotCd = readSync(fd, cd, 0, cd.length, cdOffset)
    if (gotCd < 46) return undefined
    const budget: ZipBudget = { mediaBytes: 0, textBytes: 0, totalBytes: 0, entries: 0 }
    let pos = 0
    for (let n = 0; n < entryCount && pos + 46 <= gotCd; n++) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) return undefined
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const sizeLen = nameLen + extraLen + commentLen
      if (pos + 46 + sizeLen > gotCd) return undefined
      // 文件名在固定偏移 46；只取最后一个点之后的部分做扩展名
      const name = cd.toString('latin1', pos + 46, pos + 46 + nameLen)
      const dot = name.lastIndexOf('.')
      const ext = dot >= 0 ? name.slice(dot).toLowerCase() : ''
      let uncomp: number
      if (cd.readUInt32LE(pos + 24) === 0xFFFFFFFF) {
        // ZIP64 条目：真实大小在 extra 字段（0x0001 头）里，顺序 8B uncomp 后 8B comp
        uncomp = readZip64ExtraSize(cd, pos + 46 + nameLen, extraLen) ?? 0
      } else {
        uncomp = cd.readUInt32LE(pos + 24)
      }
      budget.totalBytes += uncomp
      if (MEDIA_EXTENSIONS.has(ext)) budget.mediaBytes += uncomp
      else budget.textBytes += uncomp
      budget.entries++
      pos += 46 + sizeLen
    }
    if (budget.entries !== entryCount) return undefined
    return budget
  } catch {
    return undefined
  } finally {
    try { closeSync(fd) } catch { /* 已关 */ }
  }
}

/** 从 central directory extra 字段里找 ZIP64 扩展（头 0x0001），取未压缩大小。 */
function readZip64ExtraSize(cd: Buffer, extraPos: number, extraLen: number): number | undefined {
  let p = extraPos
  const end = extraPos + extraLen
  while (p + 4 <= end) {
    const id = cd.readUInt16LE(p)
    const sz = cd.readUInt16LE(p + 2)
    if (id === 0x0001 && sz >= 8) {
      return Number(cd.readBigUInt64LE(p + 4))
    }
    p += 4 + sz
  }
  return undefined
}

/**
 * P0-8b（v5.6.3 收紧）：按 zip 内容分类计费的需求估算。
 *
 *   媒体 ×1（原字节拷贝） + 文本 ×6（解压后原文字节落库，大包 FTS 降档档位）
 * + 源包 ×1（uploads 留档） + 保底余量（BCP_DISK_RESERVE_MB）
 *
 * 设计原则：reserve 是唯一的安全垫，吸收 FTS 开启增量、解析期解压临时、
 * 媒体 lazy 判定偏差等所有不确定性；各项费率按**实际常态**取，不在费率里
 * 再叠保守余量。实测 463 MB 媒体包：预期 3.20 GB / 实际 0.82 GB，其中
 * 2 GB 是主动保底，剩余 1.15 GB vs 0.82 GB 仅 1.4×（收紧前 5×）。
 *
 * 任何一步读不出分类账（非 zip/损坏/加密）返回 undefined，调用方回退旧公式。
 */
function zipDiskNeed(sourceBytes: number, sourcePath: string, reserveBytes: number): number | undefined {
  const budget = zipBudget(sourcePath)
  if (budget === undefined) return undefined
  const need = Math.round(
    budget.mediaBytes * DISK_MEDIA_FACTOR
    + budget.textBytes * DISK_TEXT_GROW_FACTOR
    + sourceBytes,
  ) + reserveBytes
  return need
}

/** 该路径所在卷的空间（P0-8）：`free` 是当前身份可写、`total` 是卷容量。
 *
 * 用 `bavail` 而不是 `bfree`：前者已扣掉系统保留区，才是这个进程真能写进去
 * 的量。拿不到（卷已卸载、路径不存在）时返回 undefined——调用方据此跳过
 * 预检，绝不能因为「查不到」就把导入拦下来。 */
function volumeSpace(path: string): { free: number; total: number } | undefined {
  try {
    const st = statfsSync(path, { bigint: true })
    return { free: Number(st.bavail * st.bsize), total: Number(st.blocks * st.bsize) }
  } catch {
    return undefined
  }
}

/** 人类可读的字节数（文案用，保留一位小数）。 */
function humanBytes(bytes: number): string {
  if (!(bytes > 0)) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** 递归求和一个目录的字节数；读不到的子项按 0 算（统计不是关键路径）。 */
function dirBytesSync(path: string): number {
  let total = 0
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) {
      total += dirBytesSync(child)
      continue
    }
    try {
      total += statSync(child).size
    } catch {
      /* 并发删除：跳过 */
    }
  }
  return total
}

/** 单个检材库（含 -wal/-shm 旁文件）的字节数。 */
function dbBytesSync(workDir: string, taskId: string): number {
  let total = 0
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += statSync(join(workDir, `task_${taskId}.db${suffix}`)).size
    } catch {
      /* 不存在即 0 */
    }
  }
  return total
}

/** Environment override for the import deadline (see {@link prepareTimeoutFromEnv}). */
const PREPARE_TIMEOUT_ENV = 'BCP_PREPARE_TIMEOUT_MS'
const PREPARE_TIMEOUT_MIN_MS = 1000
const PREPARE_TIMEOUT_MAX_MS = 86_400_000

/**
 * Import deadline as configured in the deployment environment.
 *
 * `patch.yml` is rendered from a template on every start, so a site that needs
 * a longer deadline for one unusually large package would have to edit a file
 * the launcher may rewrite. The environment variable closes that gap for the
 * common case where the file says nothing. An explicit non-default value in
 * the file still wins: that is a deliberate deployment decision, and a stray
 * environment variable must not silently override it.
 *
 * A malformed value is ignored with a warning rather than failing the boot —
 * a typo must never shorten a real import's deadline to the point where every
 * package times out.
 */
function prepareTimeoutFromEnv(configured: number | undefined): number {
  const fallback = configured ?? DEFAULT_PREPARE_TIMEOUT_MS
  const raw = process.env[PREPARE_TIMEOUT_ENV]
  if (raw === undefined || raw.trim().length === 0) return fallback
  if (configured !== undefined && configured !== DEFAULT_PREPARE_TIMEOUT_MS) return fallback
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < PREPARE_TIMEOUT_MIN_MS || parsed > PREPARE_TIMEOUT_MAX_MS) {
    console.warn('[bcp] %s=%s ignored (expect %d..%d ms); import deadline stays %d ms',
      PREPARE_TIMEOUT_ENV, raw, PREPARE_TIMEOUT_MIN_MS, PREPARE_TIMEOUT_MAX_MS, fallback)
    return fallback
  }
  return Math.trunc(parsed)
}
/** Upper bound on how many clues one package contributes to a merged read.
 * Clue libraries stay small next to the record tables, so the merge can afford
 * to page in memory — but it must not promise to hold a full cross-case sweep.
 */
const CLUE_SCOPE_SCAN_CAP = 500
/** Upper bound on how many rows one package contributes to a merged record
 * read: the caller's offset+limit head, capped. Beyond the cap `total` stays
 * exact and `truncated` tells the model to narrow the filter instead of paging
 * a cross-case sweep through the engine one 200-row step at a time.
 */
const RECORD_SCOPE_SCAN_CAP = 2000
/** Wall clock a restricted code execution may take, Host side. The engine's
 * own interpreter cap sits below this; the slack covers bridge round-trips. */
const RUN_CODE_TIMEOUT_MS = 60_000
const DEFAULT_GRACE_MS = 5000
const DEFAULT_CAPTURE_BYTES = 1048576
/** How long the Host may reuse one engine task listing. The ownership gate
 * reads it on every API call; the engine scan itself is memoized, so this TTL
 * only bounds the stdin round trip. Short enough that a freshly imported or
 * deleted package appears without a manual wait (imports invalidate anyway). */
const TASKS_TTL_MS = 8000
/** How long a freshly imported task survives a rescan that does not list it. */
const SEED_GRACE_MS = 30_000
// 旧跑批进度流与队列兜底快照（PROGRESS_CAP/QUEUE_SNAPSHOT_TTL_MS）已随跑批链路退役移除。
const BRIDGE_SCRIPT_DEFAULT = fileURLToPath(new URL('../assets/bridge/bcp_bridge.py', import.meta.url))
const ENGINE_ROOT_DEFAULT = fileURLToPath(new URL('../assets/engine', import.meta.url))
/** Built-in expert packages, copied into `~/.dsh-bcp/experts/` on first run. */
const EXPERT_SEED_DEFAULT = fileURLToPath(new URL('../assets/experts', import.meta.url))

// ── D1 导入串行闸门 ────────────────────────────────────────────────────────
// 单机磁盘 IO 是唯一瓶颈：两个大包并行解析只会互相拖慢，还会放大引擎 WAL
// 的写锁等待（18 号 §12 / 20 号 §3.4 定案串行）。闸门在宿主侧：排队包的
// prepare deadline 从拿到闸门才起算，等待本身永不超时；imports 端点经
// waiting() 报「前面还有 N 个」。

/** 排队上限（R-4 应对）：等闸超过它说明前方包异常滞留（或并发被调得过大），
 * 明确报错让用户重试，而不是无声挂到分钟级。30 分钟覆盖 4GB 包的合理解析期。
 *
 * 与解析期限（`BCP_PREPARE_TIMEOUT_MS`）**分开可配**：两者是不同故障——
 * 排队超时说明「前面那个包卡住了」，解析超时说明「本包自己跑不完」。
 * 旧版两者共用 30 分钟与同一句文案，现场分不清该等还是该重试（M7）。 */
const IMPORT_QUEUE_TIMEOUT_ENV = 'BCP_IMPORT_QUEUE_TIMEOUT_MS'
const IMPORT_QUEUE_TIMEOUT_DEFAULT_MS = 30 * 60 * 1000
const IMPORT_QUEUE_TIMEOUT_MIN_MS = 10_000
const IMPORT_QUEUE_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000

/** 排队上限的 env 入口；非法值只告警、沿用默认（手滑不能把排队期缩到秒级）。 */
function importQueueTimeoutFromEnv(): number {
  const raw = process.env[IMPORT_QUEUE_TIMEOUT_ENV]
  if (raw === undefined || raw.trim().length === 0) return IMPORT_QUEUE_TIMEOUT_DEFAULT_MS
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed < IMPORT_QUEUE_TIMEOUT_MIN_MS || parsed > IMPORT_QUEUE_TIMEOUT_MAX_MS) {
    console.warn('[bcp] %s=%s 非法（需 %d–%d 毫秒），排队上限沿用默认 %d ms',
      IMPORT_QUEUE_TIMEOUT_ENV, raw, IMPORT_QUEUE_TIMEOUT_MIN_MS, IMPORT_QUEUE_TIMEOUT_MAX_MS,
      IMPORT_QUEUE_TIMEOUT_DEFAULT_MS)
    return IMPORT_QUEUE_TIMEOUT_DEFAULT_MS
  }
  return parsed
}

/** 「12 分 3 秒」式时长，用于队列/超时文案（现场只看得到毫秒数没有意义）。 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes === 0) return `${seconds} 秒`
  if (seconds === 0) return `${minutes} 分钟`
  return `${minutes} 分 ${seconds} 秒`
}

/** 闸门内一个正在解析的包：名字 + 进入引擎的时刻（供「已跑多久」展示）。 */
interface GateRunner {
  name: string
  since: number
}

/** 排队中的一个包：可被 grant 提前唤醒；timeout 时要能从队列里摘掉自己。 */
interface GateWaiter extends GateRunner {
  grant: () => void
}

/** One counting semaphore with FIFO hand-off, capacity from
 * BCP_IMPORT_CONCURRENCY (default 1 = strict serial; unchanged defaults).
 *
 * 2026-12-02 修 live 记账：旧实现 release() 把名额直接转交（不减 live），
 * acquire() 拿到名额后再 `live += 1`，一次转交就多记一个占位。容量 1 时
 * 跑完两个包后 live 停在 1，**第三个包明明没人解析却仍去排队**，30 分钟后
 * 报「前方解析已超过 30 分钟」——这就是 M1「第三个用户必然失败」的真实成因，
 * 与容量无关。现在名额的增减只在「真正进入/离开引擎」各发生一次：
 * release 先减、grant 时再加，容量判据始终等于在跑的包数。 */
class ImportGate {
  private readonly capacity: number
  private readonly timeoutMs: number
  private live = 0
  /** FIFO of waiters; head is the next package to enter the engine. */
  private readonly queue: GateWaiter[] = []
  /** Packages currently inside the engine (capacity-bounded, oldest first). */
  private readonly runners: GateRunner[] = []

  constructor() {
    const parsed = Number.parseInt(process.env['BCP_IMPORT_CONCURRENCY'] ?? '', 10)
    this.capacity = Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, 4) : 1
    this.timeoutMs = importQueueTimeoutFromEnv()
    console.log('[bcp] import queue deadline: %d ms (capacity %d, %s=%s)',
      this.timeoutMs, this.capacity, IMPORT_QUEUE_TIMEOUT_ENV,
      String(process.env[IMPORT_QUEUE_TIMEOUT_ENV]))
  }

  /** Waiters still waiting for the gate (排在你前面的包数). */
  waiting(): number {
    return this.queue.length
  }

  /** The package currently parsing, when one is (给 imports 端点报「谁在跑」). */
  running(): GateRunner | null {
    const head = this.runners[0]
    return head === undefined ? null : head
  }

  /** Acquire one slot; resolves once the caller may enter the engine.
   * Waits at most the queue deadline, then throws a retryable `analysis_busy`
   * that names the blocking package and both wait times, instead of hanging
   * silently and later surfacing as an indistinguishable "parse timeout". */
  async acquire(name: string): Promise<void> {
    const submittedAt = Date.now()
    if (this.live < this.capacity) {
      this.live += 1
      this.runners.push({ name, since: submittedAt })
      return
    }
    await new Promise<void>((resolve, reject) => {
      const slot: GateWaiter = { name, since: submittedAt, grant: () => {} }
      const timer = setTimeout(() => {
        const at = this.queue.indexOf(slot)
        if (at >= 0) this.queue.splice(at, 1)
        const head = this.running()
        const headText = head === null
          ? '闸门内没有在跑的包（异常状态，请联系管理员）'
          : `闸门内正在解析「${head.name}」，已运行 ${formatDuration(Date.now() - head.since)}`
        reject(new EngineError({
          code: 'analysis_busy',
          message: `导入排队超时：本包已排队 ${formatDuration(Date.now() - submittedAt)}，`
            + `${headText}。请稍后重试，或联系管理员检查该检材`,
        }))
      }, this.timeoutMs)
      slot.grant = () => {
        clearTimeout(timer)
        // 名额由 release 先减、这里再加，live 始终 = 在跑的包数（见类注释）。
        this.live += 1
        this.runners.push({ name: slot.name, since: Date.now() })
        resolve()
      }
      this.queue.push(slot)
    })
  }

  /** Give the slot back; hands it to the longest-waiting package first. */
  release(name: string): void {
    this.live = Math.max(0, this.live - 1)
    const at = this.runners.findIndex(item => item.name === name)
    if (at >= 0) this.runners.splice(at, 1)
    const next = this.queue.shift()
    if (next !== undefined) next.grant()
  }
}

const importGate = new ImportGate()

/**
 * Resolve the interpolated launch configuration into concrete paths. A model
 * profile, when given, layers its endpoint over the static engineEnv: the
 * admin-managed configuration wins over the deployment patch, because the
 * admin UI is the newer and more specific source of truth.
 */
function resolveLaunch(config: Config, profile?: ModelProfile, vision?: ModelProfile) {
  const bridgeScript = config.bridgeScript !== undefined && config.bridgeScript.length > 0
    ? config.bridgeScript
    : BRIDGE_SCRIPT_DEFAULT
  const engineRoot = config.engineRoot !== undefined && config.engineRoot.length > 0
    ? config.engineRoot
    : ENGINE_ROOT_DEFAULT
  // The vision profile overrides the static BCP_VISION_* engineEnv the same
  // way the analysis profile overrides LLM_*: admin-managed config wins over
  // the deployment patch. The engine falls back to LLM_*/static values for
  // whatever the vision profile leaves out — but the model name is the one
  // thing that must be explicit, so it always comes from the profile here.
  const visionEnv: Record<string, string> = vision === undefined ? {} : {
    BCP_VISION_API_URL: vision.base_url,
    BCP_VISION_API_KEY: vision.api_key,
    BCP_VISION_MODEL: vision.model,
    ...(vision.timeout === undefined ? {} : { BCP_VISION_TIMEOUT: String(vision.timeout) }),
    ...(vision.max_tokens === undefined ? {} : { BCP_VISION_MAX_TOKENS: String(vision.max_tokens) }),
  }
  return {
    bridgeScript,
    engineRoot,
    env: {
      ...config.engineEnv,
      ...visionEnv,
      ...(profile === undefined ? {} : {
        LLM_API_URL: profile.base_url,
        LLM_API_KEY: profile.api_key,
        LLM_MODEL: profile.model,
        // Per-profile tuning (model_config.json); a field the admin left
        // blank keeps the engine's own default by not being set here.
        ...(profile.temperature === undefined ? {} : { LLM_TEMPERATURE: String(profile.temperature) }),
        ...(profile.max_tokens === undefined ? {} : { LLM_MAX_TOKENS: String(profile.max_tokens) }),
        ...(profile.context_length === undefined ? {} : { LLM_CONTEXT_LENGTH: String(profile.context_length) }),
        ...(profile.timeout === undefined ? {} : { LLM_TIMEOUT: String(profile.timeout) }),
      }),
    },
    requestTimeoutMs: config.requestTimeoutMs ?? resolveRequestTimeoutMs(),
    prepareTimeoutMs: config.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS,
    graceMs: config.graceMs ?? DEFAULT_GRACE_MS,
    captureBytes: config.captureBytes ?? DEFAULT_CAPTURE_BYTES,
  }
}

/** The engine error code carried by a thrown value, without relying on `instanceof`. */
function engineCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

const execFileAsync = promisify(execFile)

/**
 * Host-wide BCP engine service. The child starts on first use and is disposed
 * with the plugin fiber.
 */
export class BcpDataService extends Service {
  static inject = ['subprocess']

  static Config: z<Config> = z.object({
    pythonExecutable: z.string().default(process.platform === 'win32' ? 'python' : 'python3'),
    bridgeScript: z.string().default(''),
    engineRoot: z.string().default(''),
    engineEnv: z.dict(z.string()).default({}),
    requestTimeoutMs: z.number().step(1).min(1000).max(600000).default(DEFAULT_REQUEST_TIMEOUT_MS),
    prepareTimeoutMs: z.number().step(1).min(1000).max(86_400_000).default(DEFAULT_PREPARE_TIMEOUT_MS),
    graceMs: z.number().step(1).min(100).max(60000).default(DEFAULT_GRACE_MS),
    captureBytes: z.number().step(1).min(4096).default(DEFAULT_CAPTURE_BYTES),
  })

  private readonly config: Config
  private engine: EngineClient | undefined
  private starting: Promise<EngineClient> | undefined
  /** Session-to-evidence binding; one Session may analyze several packages (串并案). */
  private readonly sessionTasks = new Map<string, { taskIds: string[]; caseId?: string }>()
  /**
   * Session binding ownership: the first authenticated user to bind a session
   * claims it. bind/scope otherwise trust the raw sessionId string, which any
   * signed-in user can guess or observe — and then read (or rewrite) another
   * analyst's evidence scope. Admins and user-less compositions pass freely.
   */
  private readonly sessionOwners = new Map<string, string>()
  /**
   * Expert bound per analysis session (sessionId → expertId). Prompt-only
   * guidance injected into the system prompt; never a sent conversation message.
   * Persisted to `expert_bindings.json` next to the session bindings so a host
   * restart keeps the active specialist for each session.
   */
  private readonly expertBindings = new Map<string, string>()
  /** Host-owned case registry; cases file evidence tasks, the engine never sees them. */
  private readonly cases: CaseStore
  /** Multi-user accounts; the HTTP layer resolves every request's user here. */
  readonly users: UserStore
  /** Admin-configured model profiles for the analysis engine. */
  readonly modelProfiles: ModelConfigStore
  /** Expert packages (declarative prompt bundles) for the case-analysis Agent. */
  readonly experts: ExpertStore
  /**
   * REMEDIATION 问题一（阶段二 §4.2）——任务摘要增量缓存。
   *
   * 根因：删除/上传 BCP 后 `tasksCache = undefined`，下一次任何
   * `tasks()`（case 列表 / 所有权闸门都经它）都同步阻塞在引擎全量重扫上
   * （秒级），页面白屏窗口就是这么来的。
   *
   * 改后模型：`rows` 是最近一次全量扫描的权威快照，读取方永远拿快照（冷启动
   * 首次仍同步扫一次，与现状一致）；过期只触发**后台** `refreshTasks()`，
   * 绝不阻塞请求。两个写路径（删除/导入）通过 `evictTask`/`seedTask` 立即
   * 修正快照，等不等引擎由后台刷新兜底。
   */
  private rows: TaskSummary[] = []
  /** 快照时间（epoch ms）；0 = 冷启动还没扫过。 */
  private rowsAt = 0
  /** 后台刷新去重：过期瞬间并发来的 N 个请求只触发一次引擎往返。 */
  private refreshing = false
  /** 已删除的 task：快照还没重扫前先在读取端剔除，删除立即生效。 */
  private evicted = new Set<string>()
  /** 刚 seed 的占位与时刻：见 applyRows 的补回逻辑。 */
  private readonly seeded = new Map<string, number>()
  /** `::1`→IPv4 loopback TCP forwarder, so `localhost` clients skip the 2 s fallback. */
  private readonly forwarder = new LoopbackV6Forwarder()

  /**
   * @param ctx - context owning the `subprocess` seam.
   * @param config - interpolated deployment configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'bcp')
    // The environment override is applied here, once, so every consumer
    // (the prepareTask deadline and the engine launch config) sees one value.
    const prepareTimeoutMs = prepareTimeoutFromEnv(config.prepareTimeoutMs)
    // 现场排查「超时到底是多少、env 有没有被看见」的唯一凭据，每次启动打一行。
    console.log('[bcp] import deadline: %d ms (config %s, %s=%s)', prepareTimeoutMs,
      String(config.prepareTimeoutMs), PREPARE_TIMEOUT_ENV,
      String(process.env[PREPARE_TIMEOUT_ENV]))
    this.config = { ...config, prepareTimeoutMs }
    this.loadBindings()
    this.loadExpertBindings()
    this.cases = new CaseStore(this.workDir())
    this.cases.load()
    // Accounts and model profiles live beside the cases. The bootstrap admin
    // is created on first run; its one-time password goes to the host log.
    this.users = new UserStore(this.workDir())
    const bootstrap = this.users.ensureBootstrapAdminWithPassword()
    if (bootstrap !== undefined) {
      console.warn('[bcp] bootstrap admin created: username "admin", one-time password "%s" — change it on first login.',
        bootstrap.password)
    }
    this.modelProfiles = new ModelConfigStore(this.workDir())
    this.experts = new ExpertStore(EXPERT_SEED_DEFAULT)
    // The page is optional infrastructure: a headless composition has no
    // webServer and still serves the model-facing tools.
    ctx.inject(['webServer'], (webCtx) => {
      registerEvidenceCenterRoutes(webCtx, this)
      this.startLoopbackForwarder(webCtx.webServer)
      // One-shot mirror of the admin model profiles into the host session
      // surface, so a restart restores the session side without an admin
      // re-saving anything. The deployment default chat route rides along:
      // it used to live in the startup patch, but a patch-declared entry is
      // write-locked at runtime, which blocked the model page entirely.
      // Fire-and-forget: the analysis engine reads model_config.json
      // directly and does not depend on this.
      const env = this.config.engineEnv ?? {}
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
          // Window/output caps for the deployment-default route: the old hard
          // constants (131072/32768) misdescribed conservative intranet
          // gateways — the host budgets output as window − input, so a
          // route claiming more window than the gateway actually has made
          // long turns silently truncate. config.cmd is the deployment's
          // source of truth for these; the model page can still override
          // per-profile for extra routes.
          ...(chatContext === undefined ? {} : { contextWindow: chatContext }),
          ...(chatMaxTokens === undefined ? {} : { maxTokens: chatMaxTokens }),
        }
        : undefined
      void syncSessionModels(ctx, this.modelProfiles, baseRoute)
        .catch(() => { /* best effort; the next CRUD re-syncs */ })
    })
    ctx.effect(() => async () => {
      const engine = this.engine
      this.engine = undefined
      this.starting = undefined
      await this.forwarder.stop()
      await engine?.dispose()
    }, 'bcp.engine.dispose()')
    // Prewarm the bridge at activation: the child is spawned lazily, so
    // without this the first visitor after a host restart pays the Python
    // boot plus the per-task COUNT pass (~3 s) on the very first page.
    // Fire-and-forget: a headless composition without a workspace still
    // just logs the failure.
    void this.ensureEngine()
      .then(engine => engine.request({ op: 'listTasks' }))
      .catch(() => { /* engine_unavailable is fine at boot; first use retries */ })
  }

  /**
   * Bridge the missing IPv6 half of the loopback: when the webserver binds an
   * IPv4 loopback literal, a `localhost`-resolving client without Happy
   * Eyeballs first tries `::1` and pays a ~2 s SYN timeout before falling
   * back. The webserver binds one concrete literal by design, so this service
   * forwards `::1` itself. The webserver may bind after this injection runs,
   * hence the bounded wait for the listening port.
   */
  private startLoopbackForwarder(webServer: { host: string; port: number | undefined }): void {
    if (!isIpv4Loopback(webServer.host)) return
    const attempt = (remaining: number): void => {
      const port = webServer.port
      if (typeof port !== 'number') {
        if (remaining > 0) setTimeout(() =>{  attempt(remaining - 1) }, 1000)
        return
      }
      void this.forwarder.start(port, webServer.host).catch(() => { /* acceleration only */ })
    }
    attempt(15)
  }

  /**
   * Bind a caller Session to the evidence task it analyzes.
   * @param sessionId - the originating Session id.
   * @param taskId - the parsed evidence task to bind.
   */
  bindTask(sessionId: string, taskId: string): void {
    this.bindTasks(sessionId, [taskId], undefined, undefined)
  }

  /**
   * Bind a Session to the set of packages one analysis works over.
   *
   * 串并案 means one conversation reading several packages at once, so the
   * binding is an ordered set: the first entry stays primary for work that
   * cannot be split (deep sweep, event chain, report).
   * @param sessionId - the originating Session id.
   * @param taskIds - packages in scope, primary first; empty clears the binding.
   * @param caseId - case the packages belong to, so the picker can offer siblings.
   */
  bindTasks(sessionId: string, taskIds: readonly string[], caseId?: string, owner?: string): void {
    const unique = [...new Set(taskIds.filter(id => id.length > 0))]
    // 案件归属自动反推：调用方没带 caseId（范围选择器 POST 的常见形态——
    // 会话从未经过案件页交接）时，按主检材在案件登记簿里的归属落案。没有这
    // 一步，绑定只挂 taskIds，面板横幅永远「未绑定案件」，候选列表也回不到
    // 案件作用域。
    const resolvedCase = caseId !== undefined && caseId.length > 0
      ? caseId
      : (unique[0] === undefined ? undefined : this.caseForTask(unique[0]))
    if (unique.length === 0) {
      this.sessionTasks.delete(sessionId)
    } else {
      this.sessionTasks.set(sessionId, {
        taskIds: unique,
        ...(resolvedCase === undefined ? {} : { caseId: resolvedCase }),
      })
    }
    // First binder claims the session; an empty bind keeps the claim so the
    // owner can still read their (now empty) scope back.
    if (owner !== undefined && owner.length > 0) this.sessionOwners.set(sessionId, owner)
    this.saveBindings()
  }

  /**
   * The user who claimed this session binding, if any. `undefined` here means
   * "unclaimed" (legacy binding file or user-less composition) — not "free for
   * all": claim enforcement happens at the call site with the request user.
   */
  ownerForSession(sessionId: string): string | undefined {
    return this.sessionOwners.get(sessionId)
  }

  /**
   * Bind (or unbind, with an empty/undefined id) an expert to an analysis
   * session. Persists immediately; the host system-prompt section reads this on
   * the next assembly, so the switch is prompt-only and sends no message.
   * @param owner - the caller user id; claims the session if unclaimed, mirroring
   *   the session/scope ownership model so one analyst cannot rewrite another's.
   */
  bindExpertToSession(sessionId: string, expertId: string | undefined, owner?: string): void {
    if (expertId === undefined || expertId.length === 0) {
      this.expertBindings.delete(sessionId)
    } else {
      this.expertBindings.set(sessionId, expertId)
    }
    if (owner !== undefined && owner.length > 0 && !this.sessionOwners.has(sessionId)) {
      this.sessionOwners.set(sessionId, owner)
    }
    this.saveExpertBindings()
  }

  /** The expert id bound to a session, if any. */
  boundExpertId(sessionId: string): string | undefined {
    return this.expertBindings.get(sessionId)
  }

  /**
   * Render the bound expert's effective guidance for a session, or '' when the
   * session is unbound. Consumed by the host system-prompt section registered in
   * `bcp-forensics-tool` (reads `context.agent.session.id`).
   */
  expertGuidanceForSession(sessionId: string): string {
    const expertId = this.expertBindings.get(sessionId)
    if (expertId === undefined) return ''
    return renderExpertGuidance(this.experts.get(expertId))
  }

  /**
   * Resolve the evidence task bound to a Session.
   * @param sessionId - the originating Session id.
   * @returns the bound task id, or undefined when none is bound yet.
   */
  taskForSession(sessionId: string): string | undefined {
    return this.sessionTasks.get(sessionId)?.taskIds[0]
  }

  /**
   * Every package a Session's analysis covers.
   * @param sessionId - the originating Session id.
   * @returns the bound task ids, primary first; empty when nothing is bound.
   */
  tasksForSession(sessionId: string): string[] {
    return [...(this.sessionTasks.get(sessionId)?.taskIds ?? [])]
  }

  /**
   * The case a Session's binding is filed under, when one is known.
   *
   * The bind/scope endpoints use this as a cross-case fuse: once a session is
   * bound under a case, another case's write must not silently rebind it —
   * that is exactly how one conversation ended up reading a different case's
   * evidence (the 11.26 串案). Resolved the same way {@link scopeForSession}
   * resolves it: the binding's own case field first, then the case the
   * primary package is filed under.
   * @param sessionId - the originating Session id.
   * @returns the bound case id, or undefined when unbound/unknown.
   */
  caseForSession(sessionId: string): string | undefined {
    const binding = this.sessionTasks.get(sessionId)
    if (binding === undefined) return undefined
    if (binding.caseId !== undefined && binding.caseId.length > 0) return binding.caseId
    const primary = binding.taskIds[0]
    return primary === undefined ? undefined : this.caseForTask(primary)
  }

  /**
   * Describe one Session's analysis scope for the panel picker.
   * @param sessionId - the originating Session id.
   * @param caseHint - the case the panel believes it belongs to (picker query
   *   string, not a binding). A brand-new case has no packages and no binding,
   *   so the session alone cannot reveal the context — without the hint the
   *   un-scoped fallback below would list every case's packages (the
   *   「新空案件看到其他案件检材」泄漏). The hint only ever **narrows** the
   *   listing: a binding whose own case field disagrees wins, so a forged
   *   query string cannot widen what an existing binding already resolves to.
   * @param viewer - the asking account, forwarded to `listCases` so ownership
   *   filtering matches the `/cases` API. Without it every owned case is
   *   invisible here (the no-viewer listing only sees unclaimed legacy cases)
   *   and the case-scoped fallback silently degraded to the global listing.
   * @returns the selected packages plus every sibling package of their case.
   */
  async scopeForSession(sessionId: string, caseHint?: string, viewer?: PublicUser): Promise<SessionScope> {
    const binding = this.sessionTasks.get(sessionId)
    const selected = binding?.taskIds ?? []
    // Case resolution order: the binding's own case field, then the case the
    // primary package is filed under. The second lookup is what keeps a
    // hand-off that bound packages without a caseId (scope picker POST on a
    // session that never met the case page) inside its case: the横幅 otherwise
    // reads 未绑定案件 forever and the picker mixes in every other case's
    // packages through the un-scoped fallback below.
    const caseId = binding?.caseId
      ?? (selected[0] === undefined ? undefined : this.caseForTask(selected[0]))
      ?? (binding === undefined ? caseHint : binding.caseId)
      ?? caseHint
    // One registry read serves the siblings, the case name and the fallback
    // listing; this used to call listCases() twice and tasks() once, which is
    // three engine round trips (each re-scanning every task db) for one picker.
    let cases: CaseSummary[] = []
    try {
      cases = await this.listCases(viewer)
    } catch {
      cases = []
    }
    const owner = caseId === undefined ? undefined : cases.find(item => item.case.case_id === caseId)
    const known = new Map((owner?.tasks ?? []).map(task => [task.task_id, task]))
    // A bound package can be missing from the case (attached elsewhere, or the
    // case index is stale); it still belongs in the picker so the analyst sees
    // what the session is actually reading.
    if (selected.some(taskId => !known.has(taskId))) {
      try {
        for (const task of await this.tasks()) {
          if (selected.includes(task.task_id) && !known.has(task.task_id)) known.set(task.task_id, task)
        }
      } catch {
        // Engine down: the selected ids are still reported, just without counts.
      }
    }
    // 侧栏直接打开「AI 分析」时这个会话还没有任何绑定：没有案件也没有勾选。
    // 候选列表按是否知道案件收窄——**案件作用域下绝不能列全库**（那是跨案件
    // 数据泄漏：新建空白案件的 AI 分析会看到其他案件的所有检材）。只有侧栏
    // 直达（无案件上下文）才允许全库候选，给这条入口一个起点。
    // caseId 已知但案件查不到（不存在的 id、或 viewer 无权看见）：空列表，
    // 同样不许落全库——伪造/过期的 query 参数不能换来越权读。
    if (known.size === 0 && selected.length === 0) {
      try {
        if (owner !== undefined) {
          for (const task of owner.tasks) {
            known.set(task.task_id, task)
          }
        } else if (caseId === undefined) {
          if (viewer === undefined || viewer.role === 'admin') {
            // Sidebar-only entry with no case context: an admin (or an account-
            // less composition) gets the global list as a starting point.
            for (const task of await this.tasks()) {
              if (known.size >= 50) break
              known.set(task.task_id, task)
            }
          } else {
            // A regular user with no case context must NOT see the global list:
            // `cases` is already `listCases(viewer)`, so only their own cases'
            // packages are reachable. The old global fallback leaked other
            // accounts' archive names and record counts to LAN clients.
            for (const item of cases) {
              for (const task of item.tasks) {
                if (known.size >= 50) break
                known.set(task.task_id, task)
              }
              if (known.size >= 50) break
            }
          }
        }
      } catch {
        // Same degradation as above: an empty picker beats a failed panel.
      }
    }
    const listed: TaskSummary[] = [...known.values()]
    const scopeTasks: ScopeTask[] = listed.map(task => ({
      task_id: task.task_id,
      archive_name: task.archive_name || task.task_id,
      record_count: Number(task.total_rows) || 0,
      module_count: Number(task.module_count) || 0,
      // 空值省略：未登记持有人就不下发字段，客户端按「无归属」渲染原样。
      ...(task.holder === undefined || task.holder.length === 0 ? {} : { holder: task.holder }),
      selected: selected.includes(task.task_id),
    }))
    const caseName = owner?.case.name
    return {
      sessionId,
      ...(caseId === undefined ? {} : { caseId }),
      ...(caseName === undefined ? {} : { caseName }),
      task_ids: selected,
      tasks: scopeTasks,
    }
  }

  // ── cases ──────────────────────────────────────────────────────────────────

  /**
   * Registry existence probe, ownership-blind.
   *
   * The bind/scope case gate needs "does this case id exist in the registry
   * at all", not "may this viewer see it": `listCases` filters by ownership
   * and `listCases(undefined)` surfaces only unclaimed legacy cases, so an
   * admin's own claimed case — every case in this deployment — would read as
   * a ghost. The registry read here answers existence alone.
   * @param caseId - the case id to probe.
   * @returns true when the registry holds the case.
   */
  caseExists(caseId: string): boolean {
    return this.cases.get(caseId) !== undefined
  }

  /**
   * Every case with the evidence tasks resolved under it. A stopped engine
   * must not hide the case list, so task resolution degrades to empty.
   * @param viewer - the asking account; admins see everything including
   *   unclaimed legacy cases, users see only their own.
   * @returns case summaries, most recently touched first.
   */
  async listCases(viewer?: PublicUser): Promise<CaseSummary[]> {
    let tasks: TaskSummary[] = []
    try {
      tasks = await this.tasks()
    } catch {
      // The registry is Host-owned; an unavailable engine only costs the counts.
    }
    const byId = new Map(tasks.map(task => [task.task_id, task]))
    const isAdmin = viewer === undefined || viewer.role === 'admin'
    const visible = this.cases.visibleCaseIds(viewer?.id ?? '', isAdmin)
    return this.cases.list()
      .filter(record => visible.has(record.case_id))
      .map((record) => {
        const owned = record.task_ids
          .map(id => byId.get(id))
          .filter((task): task is TaskSummary => task !== undefined)
        return {
          case: record,
          tasks: owned,
          total_rows: owned.reduce((sum, task) => sum + task.total_rows, 0),
          module_count: owned.reduce((sum, task) => sum + task.module_count, 0),
        }
      })
  }

  /**
   * Open a case.
   * @param request - the fields the investigator supplied.
   * @param owner - the creating account; ordinary users always own their case,
   *   admins may pass an explicit `owner_id` through the request.
   * @returns the stored case.
   */
  createCase(request: CaseCreateRequest, owner?: PublicUser): CaseRecord {
    const explicit = request.owner_id
    const ownerId = owner === undefined
      ? explicit
      : owner.role === 'admin' && explicit !== undefined && explicit.length > 0
        ? explicit
        : owner.id
    return this.cases.create(
      ownerId === undefined ? request : { ...request, owner_id: ownerId },
      join(this.workDir(), 'evidence'),
    )
  }

  /**
   * Change an existing case.
   * @param caseId - the case to change.
   * @param patch - fields to overwrite.
   * @returns the updated case.
   */
  updateCase(caseId: string, patch: CaseUpdateRequest): CaseRecord {
    return this.cases.update(caseId, patch)
  }

  /**
   * Delete a case. Parsed evidence stays on disk; the former task ids are
   * returned so the caller can report them as unassigned.
   * @param caseId - the case to delete.
   * @returns the task ids the case used to own.
   */
  deleteCase(caseId: string): string[] {
    const orphans = this.cases.remove(caseId)
    // A binding holds several packages now: drop the ones the case no longer
    // owns and forget the session once its scope empties out.
    for (const [sessionId, binding] of this.sessionTasks) {
      const kept = binding.taskIds.filter(id => !orphans.includes(id))
      if (kept.length === 0) this.sessionTasks.delete(sessionId)
      else if (kept.length !== binding.taskIds.length) {
        this.sessionTasks.set(sessionId, { ...binding, taskIds: kept })
      }
    }
    this.saveBindings()
    return orphans
  }

  /**
   * File one parsed evidence task under a case.
   * @param caseId - the destination case.
   * @param taskId - the parsed evidence task.
   * @returns the updated case.
   */
  attachCaseTask(caseId: string, taskId: string): CaseRecord {
    const record = this.cases.attachTask(caseId, taskId)
    // Once a case claims the package, the unclaimed-inbox owner entry must go:
    // ownership now rides the case. Keeping it let the original importer keep
    // read/delete access to a package that had moved into someone else's case.
    this.taskOwners?.delete(taskId)
    return record
  }

  /**
   * Reassign a case between accounts. An empty owner returns the case to the
   * unclaimed pool; the HTTP layer gates this to admins.
   * @param caseId - the case to reassign.
   * @param ownerId - the new owner's account id ('' clears the claim).
   * @returns the updated case.
   */
  setOwner(caseId: string, ownerId: string): CaseRecord {
    return this.cases.setOwner(caseId, ownerId)
  }

  /**
   * Delete one parsed evidence package for good: the bridge removes the task
   * database, the upload cache and the generated analysis report; this side
   * then detaches it from whichever case held it and drops it from every
   * session scope. The page asks for confirmation before calling this.
   * @param taskId - the parsed evidence task to delete.
   */
  async deleteTask(taskId: string): Promise<void> {
    const engine = await this.ensureEngine()
    try {
      await engine.request({ op: 'deleteTask', taskId })
    } catch (error: unknown) {
      // The child can die between two calls; the request then never reaches
      // Python and the page would report a timeout for a delete that did
      // nothing. The bridge delete is idempotent, so one respawn and one retry
      // is safe here and turns a dead-engine moment into a successful delete.
      if (engineCode(error) !== 'engine_unavailable') throw error
      const fresh = await this.ensureEngine()
      await fresh.request({ op: 'deleteTask', taskId })
    }
    // The task set just changed: 快照里立即剔除（evictTask），所有权闸门与
    // 案件列表下一个请求就看不到它，不等后台重扫（§4.2 增量缓存）。
    this.evictTask(taskId)
    this.taskOwners?.delete(taskId)
    // The bridge schedules the extracted-cache sweep on a daemon thread and
    // cannot report its outcome, so the Host finishes that half itself: it owns
    // the same directories and a plain filesystem call is not subject to the
    // child's delete policy. Best effort — a cache left behind wastes bytes but
    // never resurrects the task.
    //
    // Deliberately NOT awaited: the db is already gone, so the delete is final
    // the moment this returns, and the case list must redraw immediately. On
    // Windows, unlinking a 16 GB media cache (~11k files) takes tens of
    // seconds; awaiting it made the page keep showing a package the user had
    // already deleted, until they left and came back.
    void this.purgeTaskCache(taskId).catch((error: unknown) => {
      console.warn('[bcp] async cache purge failed for %s: %s', taskId,
        error instanceof Error ? error.message : String(error))
    })
    this.cases.detachTask(taskId)
    // A scope holding the deleted package would keep offering a dead read.
    for (const [sessionId, binding] of this.sessionTasks) {
      const kept = binding.taskIds.filter(id => id !== taskId)
      if (kept.length === 0) this.sessionTasks.delete(sessionId)
      else if (kept.length !== binding.taskIds.length) {
        this.sessionTasks.set(sessionId, { ...binding, taskIds: kept })
      }
    }
    this.saveBindings()
  }

  /**
   * The case a task is filed under, if any.
   * @param taskId - the parsed evidence task.
   * @returns the owning case id, when the task is filed.
   */
  caseForTask(taskId: string): string | undefined {
    return this.cases.caseForTask(taskId)
  }

  /**
   * The directory one case's Workbench Workspace is rooted at.
   *
   * The rail keeps one Workspace per case, so a case's Sessions group under the
   * case they investigate. This matters beyond tidiness: a Session created
   * without a Workspace lands in the chip-less "choose a workspace to start"
   * state, where the composer is disabled and the investigator has to pick a
   * directory before typing a single word. Creating the directory here is what
   * lets the browser register it without the picker.
   *
   * The directory is deliberately empty of evidence: the parsed databases stay
   * in the engine's work directory and the Agent reads them through the
   * `bcp_*` tools, so this is only the Agent's cwd and a drop point for
   * anything it writes.
   * @param caseId - case to root the Workspace at. Omitted (or blank) selects
   *   the shared workbench used before a case is opened.
   * @returns the absolute directory and the title to label the Workspace with.
   */
  /**
   * Root of the per-task package cache. The media route resolves one relative
   * path beneath `<root>/task_<id>/media` and streams that file; nothing here
   * writes, so a missing directory is simply a 404 upstream.
   */
  uploadsRoot(): string {
    return this.uploadDir()
  }

  caseWorkspace(caseId?: string): { caseId?: string; title: string; path: string } {
    const workDir = this.workDir()
    const id = caseId === undefined || caseId.length === 0 ? undefined : caseId
    if (id === undefined) {
      mkdirSync(workDir, { recursive: true })
      return { title: '电子数据取证', path: workDir }
    }
    const path = join(workDir, 'cases', id)
    mkdirSync(path, { recursive: true })
    // A case renamed after the workspace was created keeps its id-addressed
    // directory; the title follows the case so the rail reads as the case name.
    const name = this.cases.get(id)?.name
    return {
      caseId: id,
      title: name === undefined || name.length === 0 ? id : name,
      path,
    }
  }

  /**
   * The engine's work directory: it holds the parsed task databases, so
   * everything that must outlive a restart (bindings, cases) lives there too.
   */
  private workDir(): string {
    const configured = this.config.engineEnv?.['BCP_WORK_DIR']
    const engineRoot = this.config.engineRoot !== undefined && this.config.engineRoot.length > 0
      ? this.config.engineRoot
      : ENGINE_ROOT_DEFAULT
    return configured !== undefined && configured.length > 0 ? configured : join(engineRoot, 'workspace')
  }

  /** Where the extracted evidence packages wait, one directory per task. */
  private uploadDir(): string {
    const configured = this.config.engineEnv?.['BCP_UPLOAD_DIR']
    return configured !== undefined && configured.length > 0
      ? configured
      : join(dirname(this.workDir()), 'uploads')
  }

  /** 落库体积约为源包的倍数（P0-8，BCP_DISK_FACTOR，默认 120）。
   *
   * 先看进程 env 再看 engineEnv：预算是**宿主侧**的判断（解析前的 stat），
   * 与子进程无关，所以 config.cmd 里 `set BCP_DISK_FACTOR` 应当直接生效，
   * 不必再改渲染出来的 patch.yml。
   */
  private diskFactor(): number {
    const raw = process.env['BCP_DISK_FACTOR']
      ?? this.config.engineEnv?.['BCP_DISK_FACTOR'] ?? ''
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, 2000) : DISK_FACTOR_DEFAULT
  }

  /** 导入后必须留出的余量（P0-8，BCP_DISK_RESERVE_MB，默认 2048）。 */
  private diskReserveBytes(): number {
    const raw = process.env['BCP_DISK_RESERVE_MB']
      ?? this.config.engineEnv?.['BCP_DISK_RESERVE_MB'] ?? ''
    const parsed = Number.parseInt(raw, 10)
    const mb = Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, 1024 * 1024) : DISK_RESERVE_MB_DEFAULT
    return mb * 1024 * 1024
  }

  /**
   * P0-8：进闸门**之前**判断这个包装不装得下。
   *
   * 为什么必须在闸门之前：被拒的包不应该先排队十几分钟再报错；更要紧的是，
   * 空间不够的失败会发生在解析中途（库已写了几百 MB），既留下半成品又把
   * 时间全废掉。
   *
   * 口径（P0-8b，v5.6.3）：zip 包优先按内容分类计费——媒体 1:1、文本 ×6
   * （解压后原文口径，大包 FTS 降档档位）、uploads ×1，再加唯一安全垫 reserve。
   * 解析期解压临时、FTS 开启增量等不确定性都由 reserve 吸收，费率不再叠余量。
   * 拿不到分类账（非 zip/损坏/加密）时回退旧的整包 ×(BCP_DISK_FACTOR+1) + 保底。
   * 两套口径都不会低估纯文本包。
   *
   * 拿不到源包大小或卷容量时**放行**：预检是保护，不是权限闸，不能因为
   * 一次 stat 失败就把正常导入挡在门外（那种失败会由写盘错误如实报出来）。
   * @param sourcePath - the package the caller wants to import.
   * @param packageName - display name used in the rejection message.
   */
  private assertDiskRoom(sourcePath: string, packageName: string): void {
    let sourceBytes = 0
    try {
      sourceBytes = statSync(sourcePath).size
    } catch {
      return
    }
    if (!(sourceBytes > 0)) return
    const space = volumeSpace(this.workDir())
    if (space === undefined) return
    const factor = this.diskFactor()
    const reserve = this.diskReserveBytes()
    // 分类账优先；undefined = 无法记账（非 zip/损坏/加密），回退旧公式
    const budgetNeed = zipDiskNeed(sourceBytes, sourcePath, reserve)
    const need = budgetNeed ?? Math.round(sourceBytes * (factor + 1)) + reserve
    if (space.free >= need) return
    const detail = budgetNeed !== undefined
      ? '按包内容估算（媒体 1:1 落盘、文本落库 ×6、上传留档 1 份，另含保底余量）'
      : `按源包 ×${factor + 1} 经验估算（解压 + 落库）`
    throw new EngineError({
      code: 'disk_insufficient',
      message: `磁盘空间不足，无法导入「${packageName}」：预计需要 ${humanBytes(need)}`
        + `（源包 ${humanBytes(sourceBytes)}，${detail}，另需保留 ${humanBytes(reserve)}），`
        + `当前可用 ${humanBytes(space.free)}，还差 ${humanBytes(need - space.free)}。`
        + '请先删除不用的检材（证据中心 → 检材列表）后重试；'
        + '管理员可在 config.cmd 调整 BCP_DISK_FACTOR / BCP_DISK_RESERVE_MB 校准倍数。',
    })
  }

  /**
   * P0-8：工作区占用与剩余空间快照（`GET /bcp/api/stats`）。
   *
   * 逐检材统计是为了让「删哪个能腾出空间」有答案：只有总数的话，用户看到的
   * 是一堆检材名和一条「空间不足」，仍然不知道 335 MB 的孤儿库是谁。
   * `orphan` 那一格专门标出「磁盘上有库、任务列表里没有」的残骸——它们是
   * 清理的第一顺位，却恰恰是最难被发现的一类。
   * @returns the workspace and cache footprint plus the precheck budget.
   */
  async diskSnapshot(): Promise<DiskSnapshot> {
    const workDir = this.workDir()
    const uploadDir = this.uploadDir()
    const rows = await this.tasks().catch(() => [] as TaskSummary[])
    const byId = new Map(rows.map(row => [row.task_id, row]))
    const ids = new Set<string>(byId.keys())
    // 磁盘上的库与缓存目录可能比任务列表多（半成品、孤儿）——以下两步专门把
    // 这部分捞出来，否则它们永远不算进「谁占了空间」。
    try {
      for (const name of readdirSync(workDir)) {
        const hit = /^task_([^.\\/]+)\.db$/u.exec(name)
        if (hit !== null && hit[1] !== undefined) ids.add(hit[1])
      }
    } catch {
      /* 工作目录还没建：首次启动 */
    }
    try {
      for (const name of readdirSync(uploadDir)) {
        const hit = /^task_([^.\\/]+)$/u.exec(name)
        if (hit !== null && hit[1] !== undefined) ids.add(hit[1])
      }
    } catch {
      /* 没有解压缓存 */
    }
    let dbBytes = 0
    let cacheBytes = 0
    const tasks: DiskSnapshot['tasks'] = []
    for (const id of ids) {
      const db = dbBytesSync(workDir, id)
      const cache = dirBytesSync(join(uploadDir, `task_${id}`))
        + dirBytesSync(join(workDir, `task_${id}_manifests`))
      dbBytes += db
      cacheBytes += cache
      tasks.push({
        taskId: id,
        archiveName: byId.get(id)?.archive_name ?? '',
        dbBytes: db,
        cacheBytes: cache,
        hasDb: db > 0,
        orphan: !byId.has(id),
      })
    }
    tasks.sort((a, b) => (b.dbBytes + b.cacheBytes) - (a.dbBytes + a.cacheBytes))
    const space = volumeSpace(workDir)
    return {
      workDir,
      uploadDir,
      freeBytes: space?.free ?? null,
      totalBytes: space?.total ?? null,
      dbBytes,
      cacheBytes,
      tasks,
      importBudget: { diskFactor: this.diskFactor(), reserveBytes: this.diskReserveBytes() },
      scannedAt: Date.now(),
    }
  }

  /**
   * Drop the on-disk leftovers of a deleted task that live outside its db: the
   * extracted package cache and the per-file manifest sidecars. Missing paths
   * are not an error, so a second press on an already-deleted task is a no-op.
   */
  private async purgeTaskCache(taskId: string): Promise<void> {
    for (const target of [
      join(this.uploadDir(), `task_${taskId}`),
      join(this.workDir(), `task_${taskId}_manifests`),
    ]) {
      try {
        await rm(target, { recursive: true, force: true, maxRetries: 3 })
        continue
      } catch (error: unknown) {
        // A host that hooks the filesystem for interactive delete confirmation
        // refuses a subtree this large outright (this dev box caps it at 50
        // files, and an extracted package is ~60). The platform's own recursive
        // remove is not behind that hook, so it finishes the sweep. The cache is
        // not evidence: leaving it behind only wastes bytes.
        try {
          if (process.platform === 'win32') await execFileAsync('cmd.exe', ['/c', 'rd', '/s', '/q', target])
          else await execFileAsync('rm', ['-rf', '--', target])
          continue
        } catch {
          console.warn('[bcp] could not purge %s: %s', target,
            error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? ''} ${error.message}` : String(error))
        }
      }
    }
  }

  /** Where session bindings persist, beside the task databases. */
  private bindingsPath(): string {
    return join(this.workDir(), 'session_bindings.json')
  }

  /** Restore the bindings a previous process wrote. */
  private loadBindings(): void {
    let raw: string
    try {
      raw = readFileSync(this.bindingsPath(), 'utf8')
    } catch {
      return
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (sessionId.length === 0) continue
        // Older files stored one task id per session; newer ones store the
        // scope object. Both must keep working across an upgrade.
        if (typeof value === 'string' && value.length > 0) {
          this.sessionTasks.set(sessionId, { taskIds: [value] })
          continue
        }
        if (value === null || typeof value !== 'object') continue
        const record = value as { taskIds?: unknown; caseId?: unknown }
        const ids = Array.isArray(record.taskIds)
          ? record.taskIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : []
        if (ids.length === 0) continue
        this.sessionTasks.set(sessionId, {
          taskIds: [...new Set(ids)],
          ...(typeof record.caseId === 'string' && record.caseId.length > 0 ? { caseId: record.caseId } : {}),
        })
      }
    } catch {
      // A damaged binding file must not keep the service from starting.
    }
    // Legacy binding files predate ownership: whatever they contain stays
    // unclaimed, and the next successful bind by a signed-in user claims it.
  }

  /** Persist the current bindings; a write failure never blocks a tool call. */
  private saveBindings(): void {
    try {
      const path = this.bindingsPath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(Object.fromEntries(this.sessionTasks), null, 2), 'utf8')
    } catch {
      // Best effort: the in-memory binding still serves this process.
    }
  }

  private expertBindingsPath(): string {
    return join(this.workDir(), 'expert_bindings.json')
  }

  private loadExpertBindings(): void {
    let raw: string
    try {
      raw = readFileSync(this.expertBindingsPath(), 'utf8')
    } catch {
      return // no file yet — fresh host
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [sessionId, expertId] of Object.entries(parsed as Record<string, unknown>)) {
        if (sessionId.length > 0 && typeof expertId === 'string' && expertId.length > 0) {
          this.expertBindings.set(sessionId, expertId)
        }
      }
    } catch {
      // A damaged file must never block host startup; ignore it.
    }
  }

  /** Persist expert bindings; a write failure never blocks a bind call. */
  private saveExpertBindings(): void {
    try {
      const path = this.expertBindingsPath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(Object.fromEntries(this.expertBindings), null, 2), 'utf8')
    } catch {
      // Best effort: the in-memory binding still serves this process.
    }
  }

  /** Where per-task ownership of unclaimed packages persists. */
  private taskOwnersPath(): string {
    return join(this.workDir(), 'task_owners.json')
  }

  /**
   * In-memory mirror of task_owners.json. The tasks listing asks it once per
   * package on every request — reading and parsing the file per query turned a
   * 20-package page into 20 synchronous disk reads. Loaded lazily on first
   * query, updated on every write; the file stays the durable source of truth.
   */
  private taskOwners: Map<string, string> | undefined

  private loadTaskOwners(): Map<string, string> {
    if (this.taskOwners !== undefined) return this.taskOwners
    const map = new Map<string, string>()
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.taskOwnersPath(), 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [task, owner] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof owner === 'string' && owner.length > 0) map.set(task, owner)
        }
      }
    } catch {
      // Missing or unreadable file: an empty map, same as before.
    }
    this.taskOwners = map
    return map
  }

  /** Record (or overwrite) which account imported one not-yet-filed package. */
  private recordUnclaimedOwner(taskId: string, ownerId: string): void {
    try {
      const path = this.taskOwnersPath()
      const doc: Record<string, string> = {}
      // Merge over the durable file, not just the mirror, so an owner recorded
      // by an earlier process (or before a crash) survives this write.
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(doc, parsed as Record<string, string>)
        }
      } catch {
        // First write: start from an empty map.
      }
      doc[taskId] = ownerId
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(doc, null, 2), 'utf8')
      this.loadTaskOwners().set(taskId, ownerId)
    } catch {
      // Best effort: ownership defaults to admin-visible on failure.
    }
  }

  /**
   * The account that imported one package, when no case claims it yet.
   * Tasks filed under a case inherit the case's owner; this map only covers
   * the unclaimed inbox.
   * @param taskId - the parsed evidence task.
   */
  ownerForUnclaimedTask(taskId: string): string | undefined {
    // A package that a case now owns must not inherit a stale importer grant:
    // the entry is removed at attach time, but a pre-attach mirror left over
    // from a crash could still answer here — re-check the case registry first.
    if (this.caseForTask(taskId) !== undefined) return undefined
    return this.loadTaskOwners().get(taskId)
  }

  /**
   * Extract, parse and ingest one evidence package into a task db without
   * running analysis, so the evidence center has data before any run starts.
   * @param request - the package to prepare.
   * @param signal - optional cancellation bound.
   * @returns the parsed task and its module tree.
   */
  async prepareTask(request: PrepareRequest, signal?: AbortSignal): Promise<PrepareResult> {
    const engine = await this.ensureEngine()
    // `caseId`/`ownerId` are Host bookkeeping: the engine knows no cases and
    // no accounts, so both are stripped from the wire request; the owner rides
    // onto the case that files the package when the caller named no case.
    const { caseId, ownerId, ...wire } = request
    if (caseId !== undefined && caseId.length > 0 && this.cases.get(caseId) === undefined) {
      throw new CaseError('case_not_found', `案件不存在：${caseId}`)
    }
    // D1 导入串行闸门（20 号方案 §3.4 定案）：单机磁盘 IO 是唯一瓶颈，两个
    // 大包并行只会互相拖慢且放大 WAL 写锁等待。第二个及之后的包在宿主侧
    // 排队等前一个真正进引擎（排队期不烧 prepare deadline——deadline 从
    // 拿到闸门才起算）；队列深度经 `importQueueState()` 给 imports 端点做
    // 「排队中，前面还有 N 个」反馈。默认容量 1 = 严格串行；高速 SSD 部署
    // 可经 BCP_IMPORT_CONCURRENCY 调大（默认值不变原则）。
    const packageName = wire.archiveName ?? ''
    const deadlineMs = this.config.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
    const submittedAt = Date.now()
    // P0-5b：本次导入的身份。超时的那一刻这里还没拿到 task_id（它在应答里），
    // 只有随请求一起下发的 runTag 能让迟到的取消找到桥侧那一趟入库。
    const runTag = `prep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    // P0-8：装不下就别进闸门。排队十几分钟后才失败、还留下一个几百 MB 的
    // 半成品库，比在门口被拒糟糕得多；这一步只 stat 源包和所在卷，几毫秒。
    this.assertDiskRoom(wire.sourcePath, packageName)
    await importGate.acquire(packageName)
    // 排队时长单独记账：它不计入 deadline，但必须出现在超时文案里，否则
    // 「等了 20 分钟 + 解析 10 分钟」与「解析 30 分钟」在现场无法区分。
    const queueWaitMs = Date.now() - submittedAt
    let result: PrepareResult
    try {
      // A real package needs minutes of extraction and ingestion, so it gets
      // the long deadline instead of the read deadline that answers page
      // queries — and the clock starts only once the gate is ours, so a
      // queued package never times out while waiting for its turn.
      result = await engine.request(
        { op: 'prepareTask', request: wire, runTag },
        signal,
        deadlineMs,
      ) as PrepareResult
    } catch (error: unknown) {
      // 处理超时与排队超时是两种故障（M7）：引擎层的原文案
      // "did not answer prepareTask in time" 与闸门的 analysis_busy 混在
      // 一起时，现场无法判断「该等」还是「该重试/缩包」。这里只改文案
      // 不改 code——`engine_protocol_error` 是既有契约（P0-4 的验证口径）。
      if (error instanceof EngineError && error.code === 'engine_protocol_error'
        && error.message.includes('did not answer prepareTask in time')) {
        // P0-5b：超时只是「这边不等了」，桥那边的入库线程并不会自己停——实测
        // 8 s 超时后它又跑了十几分钟，留下一个 335 MB 的半成品库（其中一个连
        // 任务列表都看不到）。先补一个取消让它在下一个文件边界收手并清库，
        // 再报错。
        //
        // 刻意不 await：用户等的是一个已经成立的结论，取消要是也卡住，他就得
        // 再等一个 deadline 才看见错误。5 s 是取消这条短请求自己的上限，超了
        // 就放弃——引擎死了或已重启都等于「没有在跑的导入可取消」。
        void engine.request({ op: 'prepareCancel', runTag }, undefined, CANCEL_TIMEOUT_MS)
          .catch(() => { /* 引擎已不可用：没有可取消的导入，忽略 */ })
        const processingMs = Math.max(0, Date.now() - submittedAt - queueWaitMs)
        throw new EngineError({
          code: 'engine_protocol_error',
          message: `检材解析超时：「${packageName}」在解析阶段已运行 ${formatDuration(processingMs)}，`
            + `达到导入期限 ${formatDuration(deadlineMs)}仍未完成`
            + (queueWaitMs > 0 ? `（此前排队 ${formatDuration(queueWaitMs)}，不计入期限）` : '')
            + '。可调大 BCP_PREPARE_TIMEOUT_MS，或拆分/缩小检材包后重试',
        })
      }
      throw error
    } finally {
      // 名额与「谁在跑」随本次解析结束（成功/失败/取消）一并归还。
      importGate.release(packageName)
    }
    // P2-NEW-02 兜底闸：桥侧已在入库前按 total_rows 拒绝空包（见
    // bcp_bridge.py _op_prepare 的空包闸，真实路径不会到这里）；正常检材
    // total_rows 恒 > 0。这层只在引擎版本落后于桥、或畸形响应漏计数时兜底：
    // 严禁在 seedTask/attachTask 之后——快照占位与案件挂接一旦落盘，检材
    // 就成了用户看得见的幽灵条目。（不按空模块拦包的口径不变：unknown
    // 兜底模块也计数，这里看的是行数不是模块数组。）
    if (result.task_id.length > 0 && !(Number(result.total_rows) > 0)) {
      void this.purgeTaskCache(result.task_id).catch(() => { /* 兜底清理，尽力而为 */ })
      throw new EngineError({
        code: 'invalid_request',
        message: '压缩包内无有效数据记录：文件结构可读，但没有解析出任何数据行，已拒绝入库。请确认导出包内包含 BCP 数据文件',
      })
    }
    // 注意：这里刻意不按「模块为空」拦包。引擎对任何 zip 都会兜底出一个
    // `unknown` 模块（实测把一个系统源码包解析成 1824 条 unknown 记录），
    // 模块数组永远非空；而识别不出模块的真实检材（新型 App）同样只有
    // unknown——按这个判据拦包会误杀。误传包留下的空壳由界面人工删。
    // A fresh package joined the task set: 快照里立即占位（seedTask），case
    // 列表 / 所有权闸门下一个请求就能看到它；随后台重扫把计数精确化
    // （§4.2 增量缓存——不再丢整表逼下一次读阻塞在引擎上）。
    if (result.task_id.length > 0) {
      this.seedTask({
        task_id: result.task_id,
        archive_name: result.archive_name,
        // PrepareResult 自带计数（types.ts）；引擎汇总口径差异由后台刷新纠正。
        total_rows: Number(result.total_rows) || 0,
        file_count: Number(result.file_count) || 0,
        module_count: Array.isArray(result.modules) ? result.modules.length : 0,
        // 文档提取此刻还在后台跑（P0-1）。占位里带上状态，界面前 8 秒的
        // 快照期才解释得清「为什么暂时没有文档笔录模块」。
        ...(result.documents === undefined ? {} : { documents: result.documents }),
      })
      void this.refreshTasks().catch(() => { /* 快照已可读；失败下次过期再试 */ })
    }
    if (caseId !== undefined && caseId.length > 0 && result.task_id.length > 0) {
      this.cases.attachTask(caseId, result.task_id)
    } else if (ownerId !== undefined && ownerId.length > 0 && result.task_id.length > 0) {
      // A package imported without a case still records who imported it, so
      // the unclaimed inbox can show per-user entries instead of a shared pile.
      this.recordUnclaimedOwner(result.task_id, ownerId)
    }
    return result
  }

  /** D1 排队反馈：正在解析的包名 + 等待闸门的包数，给 imports 端点。
   *
   * `runningSince` 是该包**进入引擎**的时刻（不是提交时刻）：界面据此显示
   * 「已解析 12 分钟」，也让「排队中」与「正在跑」在同一个响应里可区分。
   * 旧版靠 `importQueueTip` 加 8 秒 TTL 猜「谁在跑」，超过 8 秒的包一律
   * 报成 null——真实导入动辄十几分钟，界面于是一直显示「没有包在解析」。
   * 现在由闸门自己记账，running 的生命周期正好等于「持有名额」。 */
  importQueueState(): { running: string | null; queued: number; runningSince: number | null } {
    const head = importGate.running()
    return {
      running: head === null ? null : head.name,
      queued: importGate.waiting(),
      runningSince: head === null ? null : head.since,
    }
  }

  // 旧跑批接口（startAnalysis/status/analysisQueue/cancel/analysisReport）
  // 已随跑批链路退役删除：研判全部经宿主会话的 bcp_* 工具完成。

  /**
   * List the parsed modules of one task for the evidence-center tree.
   * @param taskId - the parsed evidence task.
   * @returns module summaries in dictionary order.
   */
  async modules(taskId: string): Promise<ModuleSummary[]> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'modules', taskId }) as ModuleSummary[]
  }

  /**
   * Run a keyword search over one task's parsed evidence.
   * @param request - the search request.
   * @returns ranked hits with record references.
   */
  async search(request: SearchRequest): Promise<SearchResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'search', request }) as SearchResult
  }

  /**
   * Read one page of parsed records from a single module.
   * @param taskId - the parsed evidence task.
   * @param moduleCode - the module to page through.
   * @param cursor - opaque cursor from the previous page.
   * @param limit - page size, capped by the engine.
   * @param offset - row offset for page-number navigation, instead of a cursor.
   * @param query - optional in-module keyword filter.
   * @returns one record page.
   */
  async browse(
    taskId: string,
    moduleCode: string,
    cursor?: string,
    limit?: number,
    offset?: number,
    query?: string,
    orphan?: string,
  ): Promise<RecordPage> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'browse',
      taskId,
      module_code: moduleCode,
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
      ...(query === undefined ? {} : { query }),
      ...(orphan === undefined ? {} : { orphan }),
    }) as RecordPage
  }

  /**
   * Resolve one record by id, so a search hit or a clue can open in place.
   * @param taskId - the parsed evidence task.
   * @param recordId - the record's stable id.
   * @returns the record plus its module's columns.
   */
  async locate(taskId: string, recordId: string): Promise<RecordDetail> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'locate', taskId, record_id: recordId }) as RecordDetail
  }

  /**
   * Batch display summaries for cited records: readable time, module label and
   * a text excerpt each. The evidence column uses it so a review can read what
   * a citation is without opening every record.
   * @param taskId - the parsed evidence task owning the records.
   * @param recordIds - cited record ids; unknown ids are simply absent.
   * @returns record id → `{ time, module_label, excerpt }`.
   */
  async recordSummaries(
    taskId: string, recordIds: readonly string[],
  ): Promise<Record<string, { time: string; module_label: string; excerpt: string }>> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'recordSummaries', taskId, record_ids: [...recordIds],
    }) as Record<string, { time: string; module_label: string; excerpt: string }>
  }

  /**
   * Read one page of a task's records through a structured filter.
   *
   * This is the model-facing read path: the spec is compiled against the task's
   * own module and column dictionary, so callers cannot reach tables or columns
   * the evidence center does not already expose, and every row comes back with
   * the record id a clue can cite.
   * @param taskId - the parsed evidence task.
   * @param spec - module, keyword, time window, typed conditions and projection.
   * @param signal - cancels the read when the tool call is aborted.
   * @returns one page plus the total matching count.
   */
  async queryRecords(
    taskId: string,
    spec: EvidenceQuerySpec,
    signal?: AbortSignal,
  ): Promise<EvidenceQueryResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'queryRecords', taskId, spec }, signal) as EvidenceQueryResult
  }

  /**
   * Aggregate a task for orientation: module catalog, time distribution, or the
   * counts of one column / a keyword set. The `group_by: 'module'` form doubles
   * as the map an agent needs before it can filter by module.
   * @param taskId - the parsed evidence task.
   * @param spec - grouping dimension plus the same filters `queryRecords` takes.
   * @param signal - cancels the read when the tool call is aborted.
   * @returns buckets, the matched total, and coverage over live rows.
   */
  async recordStats(
    taskId: string,
    spec: EvidenceStatsSpec,
    signal?: AbortSignal,
  ): Promise<EvidenceStatsResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'recordStats', taskId, spec }, signal) as EvidenceStatsResult
  }

  /**
   * Archive names for the packages in scope, keyed by task id.
   *
   * Record ids are prefixed with the archive they were ingested under, so the
   * names decide which package owns which cited record without another engine
   * round trip. An unavailable engine leaves the map empty and every citation
   * falls to the primary, where the engine still validates it.
   */
  private async archiveNames(taskIds: readonly string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    if (taskIds.length === 0) return names
    try {
      for (const task of await this.tasks()) {
        if (taskIds.includes(task.task_id) && task.archive_name.length > 0) {
          names.set(task.task_id, task.archive_name)
        }
      }
    } catch {
      // The registry read is best effort; ownership falls back to the primary.
    }
    return names
  }

  /** Split an evidence scope into the primary package and its satellites. */
  private static splitScope(taskIds: readonly string[]): string[] {
    // Scope cap: every merged read fans out one engine walk per package, so a
    // crafted `tasks=` list of hundreds of ids would multiply that cost (and
    // the ownership gate's per-id audit lines) for no legitimate workflow —
    // real 串并案 scopes are a handful of packages.
    return [...new Set(taskIds.map(id => id.trim()).filter(id => id.length > 0))]
      .slice(0, 24)
  }

  /**
   * Read one page across every package in scope, merged into one answer.
   *
   * Each package is its own database, so this is N reads stitched together:
   * totals add up, rows keep the record ids that embed their archive, and
   * `tasks` keeps each package's own hit count so the model can still say
   * which 检材 a row came from. A single package takes the direct path.
   * @param taskIds - packages in scope, primary first.
   * @param spec - the same structured filter {@link queryRecords} takes.
   * @param signal - cancels every in-flight read when the tool call is aborted.
   * @returns one merged page.
   */
  /**
   * Search the identified media bodies of one package (voice transcripts, picture
   * descriptions, video digests).
   *
   * `queryRecords` only reads `records.col_values`, where a voice message is the
   * in-package path (`WeChat/Message/1793536767.wav`) — the words inside it live
   * in `media_texts` and were unreachable from any model-facing tool. This is
   * the read that makes them searchable.
   * @param taskId - the parsed evidence task.
   * @param request - keyword plus optional kind filter and limit (default 20, max 100).
   * @param signal - cancellation for the engine round trip.
   * @returns matches with their recognized text, plus whether the package has any
   *   identified media at all.
   */
  async mediaSearch(
    taskId: string,
    request: { query: string; kind?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<MediaSearchResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'mediaSearch', taskId, ...request }, signal) as MediaSearchResult
  }

  /**
   * Search media bodies across every package in scope (串并案).
   *
   * One package = one database, so the read fans out and the results merge with
   * their `task_id` attached; the merged list is trimmed to `limit` while `total`
   * stays the sum of the per-package totals.
   * @param taskIds - packages this session reads.
   * @param request - keyword plus optional kind filter and limit.
   * @param signal - cancellation for the engine round trips.
   * @returns merged matches, tagged with the package they came from.
   */
  async scopedMediaSearch(
    taskIds: readonly string[],
    request: { query: string; kind?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<MediaSearchResult> {
    const ids = BcpDataService.splitScope(taskIds)
    const [primary, ...rest] = ids
    if (primary === undefined) {
      throw new EngineError({ code: 'task_not_found', message: '未指定分析范围（检材）。' })
    }
    if (rest.length === 0) return await this.mediaSearch(primary, request, signal)
    const limit = Math.max(1, Math.min(request.limit ?? 20, 100))
    // Per-package ask equals the merged limit: a hit ranked outside its own
    // package's top-N cannot be promoted by merging anyway.
    const pages = await Promise.all(ids.map(async taskId => ({
      taskId,
      result: await this.mediaSearch(taskId, { ...request, limit }, signal),
    })))
    const matches: MediaTextMatch[] = []
    let total = 0
    let available = false
    for (const page of pages) {
      total += page.result.total
      if (page.result.available) available = true
      for (const match of page.result.matches) matches.push({ ...match, task_id: page.taskId })
    }
    matches.sort((a, b) => b.score - a.score)
    return { query: request.query, total, matches: matches.slice(0, limit), available, task_ids: ids }
  }

  async scopedQueryRecords(
    taskIds: readonly string[],
    spec: EvidenceQuerySpec,
    signal?: AbortSignal,
  ): Promise<EvidenceQueryResult> {
    const ids = BcpDataService.splitScope(taskIds)
    const [primary, ...rest] = ids
    if (primary === undefined) {
      throw new EngineError({ code: 'task_not_found', message: '未指定分析范围（检材）。' })
    }
    if (rest.length === 0) return await this.queryRecords(primary, spec, signal)
    // Merged paging reads each package from its head — handing every package
    // the caller's offset would skip `offset` rows per package while the merged
    // stream only advances `limit` per page, so (P-1)×limit rows per page would
    // be unreachable forever (forensic completeness). The engine caps one read
    // at MAX_LIMIT rows, so deep heads are pulled in bounded steps per package.
    const limit = Math.max(1, Math.min(spec.limit ?? 20, 200))
    const offset = Math.max(0, spec.offset ?? 0)
    const head = Math.min(offset + limit, RECORD_SCOPE_SCAN_CAP)
    const names = await this.archiveNames(ids)
    const pages: Array<TaskScoped<EvidenceQueryResult>> = await Promise.all(ids.map(async taskId => ({
      taskId,
      archiveName: names.get(taskId) ?? '',
      result: await this.readPackageHead(taskId, spec, head, signal),
    })))
    return mergeQueryPages(pages, spec.offset ?? 0, offset, limit)
  }

  /**
   * Pull one package's first `head` rows for a merged read, in engine-sized
   * steps (the engine returns at most 200 rows per call). Unlike the clue
   * merge, per-package failures are not swallowed: a record read backs forensic
   * citations, so a broken package must fail loudly rather than report a
   * silently short merged page.
   */
  private async readPackageHead(
    taskId: string,
    spec: EvidenceQuerySpec,
    head: number,
    signal?: AbortSignal,
  ): Promise<EvidenceQueryResult> {
    const rows: EvidenceQueryResult['rows'] = []
    let last: EvidenceQueryResult | undefined
    let total = 0
    let truncated = false
    for (let taken = 0; taken < head; ) {
      if (signal?.aborted === true) {
        throw new EngineError({ code: 'cancelled', message: '读取已取消。' })
      }
      const step = Math.min(200, head - taken)
      last = await this.queryRecords(taskId, { ...spec, limit: step, offset: taken }, signal)
      total = Number(last.total) || 0
      truncated = truncated ||  last.truncated
      const batch = last.rows ?? []
      rows.push(...batch)
      taken += batch.length
      // A short or exhausted batch means the package has no more rows to give.
      if (batch.length < step || taken >= total) break
    }
    if (last === undefined) {
      return {
        task_id: taskId, total: 0, returned: 0, offset: 0,
        columns: [], rows: [], truncated: false,
      }
    }
    return { ...last, rows, truncated }
  }

  /**
   * Aggregate every package in scope into one distribution.
   *
   * Buckets merge by key, so "这段时间怎么分布" spans the whole scope while
   * `tasks` keeps each package's contribution readable. A single package takes
   * the direct path.
   * @param taskIds - packages in scope, primary first.
   * @param spec - grouping plus the filters {@link recordStats} takes.
   * @param signal - cancels every in-flight read.
   * @returns one merged aggregate.
   */
  async scopedRecordStats(
    taskIds: readonly string[],
    spec: EvidenceStatsSpec,
    signal?: AbortSignal,
  ): Promise<EvidenceStatsResult> {
    const ids = BcpDataService.splitScope(taskIds)
    const [primary, ...rest] = ids
    if (primary === undefined) {
      throw new EngineError({ code: 'task_not_found', message: '未指定分析范围（检材）。' })
    }
    if (rest.length === 0) return await this.recordStats(primary, spec, signal)
    const names = await this.archiveNames(ids)
    const groupBy = spec.group_by ?? 'module'
    const pages: Array<TaskScoped<EvidenceStatsResult>> = await Promise.all(ids.map(async taskId => ({
      taskId,
      archiveName: names.get(taskId) ?? '',
      result: await this.recordStats(taskId, spec, signal),
    })))
    return mergeStats(pages, groupBy, spec.top)
  }

  /**
   * Read the clue libraries of every package in scope as one page.
   *
   * Clue libraries are small next to the record tables, so each package is
   * read far enough to page honestly and the merge happens here: newest first,
   * each clue tagged with the package it is stored under.
   * @param taskIds - packages in scope, primary first.
   * @param query - filters plus paging, without a task id.
   * @param signal - cancels every in-flight read.
   * @returns one merged clue page.
   */
  async scopedQueryClues(
    taskIds: readonly string[],
    query: Omit<ClueQuery, 'taskId'>,
    signal?: AbortSignal,
  ): Promise<CluePage> {
    const ids = BcpDataService.splitScope(taskIds)
    const [primary, ...rest] = ids
    if (primary === undefined) {
      throw new EngineError({ code: 'task_not_found', message: '未指定分析范围（检材）。' })
    }
    if (rest.length === 0) return await this.queryClues({ ...query, taskId: primary })
    const limit = Math.max(1, Math.min(query.limit ?? 200, 500))
    const offset = Math.max(0, query.offset ?? 0)
    const take = Math.min(limit + offset, CLUE_SCOPE_SCAN_CAP)
    const pages = await Promise.all(ids.map(async (taskId) => {
      try {
        // The page wire has no per-read signal for clues; honouring an abort up
        // front still keeps a cancelled tool call from walking every library.
        if (signal?.aborted === true) throw new EngineError({ code: 'cancelled', message: '读取已取消。' })
        return { taskId, page: await this.queryClues({ ...query, taskId, limit: take, offset: 0 }) }
      } catch (error: unknown) {
        // A cancellation must not be swallowed as an empty library.
        if (signal?.aborted === true) throw error
        return { taskId, page: { total: 0, clues: [] } }
      }
    }))

    const merged: ClueRecord[] = []
    for (const item of pages) {
      for (const clue of item.page.clues) {
        merged.push({ ...clue, task_id: item.taskId })
      }
    }
    merged.sort((a, b) => {
      const left = Date.parse(a.created_at ?? '') || 0
      const right = Date.parse(b.created_at ?? '') || 0
      if (left !== right) return right - left
      return (b.seq ?? 0) - (a.seq ?? 0)
    })
    const total = pages.reduce((sum, item) => sum + (Number(item.page.total) || 0), 0)
    return { total, clues: merged.slice(offset, offset + limit) }
  }

  /**
   * File one clue across the packages in scope.
   *
   * A cross-package finding cites records several packages own, and the engine
   * only anchors a clue to records that exist in its own task; the clue is
   * therefore filed once per owner, each copy holding only that package's
   * record ids. Every copy stays reopenable in place, and `filed` lists them.
   * @param taskIds - packages in scope, primary first.
   * @param clue - the clue to persist; record ids may span packages.
   * @returns the primary copy, plus where it was filed.
   */
  async scopedSaveClue(taskIds: readonly string[], clue: ClueDraft): Promise<SavedClue> {
    const ids = BcpDataService.splitScope(taskIds)
    const [primary, ...rest] = ids
    if (primary === undefined) {
      throw new EngineError({ code: 'task_not_found', message: '未指定分析范围（检材）。' })
    }
    if (rest.length === 0) return await this.saveClue(primary, clue)
    const names = await this.archiveNames(ids)
    const owners = groupByArchive(clue.record_ids ?? [], ids, names)
      .filter(item => item.recordIds.length > 0)
    if (owners.length === 0) {
      // Nothing maps back to these packages: let the primary refuse it, with
      // its own reason, rather than inventing an anchor.
      return await this.saveClue(primary, clue)
    }

    const filings: NonNullable<SavedClue['filed']> = []
    const refs = new Map<string, RecordRef>()
    const sources = new Set<string>()
    let answer: SavedClue | undefined
    for (const owner of owners) {
      const saved = await this.saveClue(owner.taskId, { ...clue, record_ids: owner.recordIds })
      filings.push({ task_id: owner.taskId, clue_id: saved.clue.id, record_refs: saved.record_refs })
      for (const ref of saved.record_refs) refs.set(ref.record_id, ref)
      for (const source of saved.corroborating_sources ?? []) sources.add(source)
      if (answer === undefined || owner.taskId === primary) answer = saved
    }
    const base = answer as SavedClue
    return {
      ...base,
      record_refs: [...refs.values()],
      corroborating_sources: [...sources],
      filed: filings,
    }
  }

  /**
   * List every prepared evidence task in the workspace.
   * @returns task summaries, largest first.
   *
   * 增量缓存读取端（§4.2）：快照优先、过期后台刷新、永不阻塞等引擎。
   * - 冷启动（rowsAt === 0）：同步扫一次——这是全站唯一一次引擎阻塞，与现状
   *   相同（构造器里已有 prewarm 把它提前到 boot 期）。
   * - 快照在但过期：当前请求照旧返回快照，同时后台 `refreshTasks()` 原子换新
   *   （`refreshing` 折并并发触发）。
   * - `evicted` 非空：过滤后返回（删除立即生效，不等重扫）。
   * 旧的短 TTL 整表失效模型（tasksCache）已由本模型替代——写路径不再丢整表，
   * 读取端不再阻塞。消费方（listCases/scopeForSession/所有权闸门）零改动。
   */
  async tasks(): Promise<TaskSummary[]> {
    if (this.rowsAt === 0) {
      // 冷启动：快照还没建立，同步扫一次（与改造前的首个请求同价）。
      const fresh = await (await this.ensureEngine())
        .request({ op: 'listTasks' }) as TaskSummary[]
      this.applyRows(fresh)
      return this.visibleRows()
    }
    if (!this.refreshing && Date.now() - this.rowsAt >= TASKS_TTL_MS) {
      // 过期：后台刷新，本请求继续用快照（毫秒级返回）。失败只留旧快照，
      // 下次过期再试——绝不把引擎故障传染给页面读取。
      void this.refreshTasks().catch(() => { /* keep serving the snapshot */ })
    }
    return this.visibleRows()
  }

  /** evicted 过滤后的快照视图（过滤本身 O(n)，n = 检材数，可忽略）。 */
  private visibleRows(): TaskSummary[] {
    if (this.evicted.size === 0) return this.rows
    return this.rows.filter(row => !this.evicted.has(row.task_id))
  }

  /** 原子换快照：清 evicted（新扫描必然不含已删项）、刷新时间戳。 */
  private applyRows(fresh: TaskSummary[]): void {
    // 一次重扫可能比 prepare 的落盘慢半拍（引擎刚写完 db，列表扫描那一趟
    // 还没看到它），而 seedTask 之后的这一次刷新会把刚导入的包从快照里冲掉，
    // 让界面上的新检材凭空消失 8 秒才回来。刚 seed 过的条目在宽限期内即使
    // fresh 里缺席也保留下来；fresh 里出现即交回权威数据。
    const ids = new Set(fresh.map(row => row.task_id))
    const now = Date.now()
    const kept: TaskSummary[] = []
    for (const [id, at] of this.seeded) {
      if (now - at > SEED_GRACE_MS || ids.has(id)) {
        this.seeded.delete(id)
        continue
      }
      if (this.evicted.has(id)) continue
      const row = this.rows.find(item => item.task_id === id)
      if (row !== undefined) kept.push(row)
    }
    this.rows = kept.length === 0 ? fresh : [...fresh, ...kept]
    this.evicted.clear()
    this.rowsAt = Date.now()
  }

  /**
   * 后台全量重扫：engine listTasks → 原子换快照。`refreshing` 闸门保证并发
   * 请求只触发一次引擎往返；完成后快照立即精确（evicted/seed 的临时修正被
   * 权威数据覆盖）。
   */
  private async refreshTasks(): Promise<void> {
    if (this.refreshing) return
    this.refreshing = true
    try {
      const fresh = await (await this.ensureEngine())
        .request({ op: 'listTasks' }) as TaskSummary[]
      this.applyRows(fresh)
    } finally {
      this.refreshing = false
    }
  }

  /**
   * 快照剔除一个已删除的 task：下一个 `tasks()`（case 列表 / 所有权闸门）
   * 立刻看不到它，不等引擎重扫。`deleteTask()` 成功分支调用。
   * @param taskId - the deleted evidence task.
   */
  private evictTask(taskId: string): void {
    this.evicted.add(taskId)
    // 已删除的包不能再被 seed 宽限期留在快照里（见 applyRows）。
    this.seeded.delete(taskId)
  }

  /**
   * 快照插入一个刚导入的 task 占位：case 列表 / 所有权闸门立即可见（计数
   * 先按 prepare 结果给，随后台 `refreshTasks()` 精确化）。`prepareTask()`
   * 成功分支调用。
   * @param stub - the freshly imported task's summary.
   */
  private seedTask(stub: TaskSummary): void {
    const rest = this.rows.filter(row => row.task_id !== stub.task_id)
    this.rows = [stub, ...rest]
    this.evicted.delete(stub.task_id)
    this.seeded.set(stub.task_id, Date.now())
    // 不动 rowsAt：seed 只是修正，不延长快照的权威期。
  }

  /**
   * List the chat Apps present in a task.
   * @param taskId - the parsed evidence task.
   * @returns platforms with message volume.
   */
  async chatPlatforms(taskId: string): Promise<ChatPlatform[]> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'chatPlatforms', taskId }) as ChatPlatform[]
  }

  /**
   * List the local accounts (B040002) that used one chat App.
   * @param taskId - the parsed evidence task.
   * @param appCode - the App code the accounts belong to.
   * @returns accounts with message volume, busiest first.
   */
  async chatAccounts(taskId: string, appCode: string): Promise<ChatAccount[]> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'chatAccounts', taskId, app_code: appCode,
    }) as ChatAccount[]
  }

  /**
   * Read the whole chat tree of one task in a single round trip.
   *
   * The data browser drew this from 1 + 2×apps separate reads (9 requests for
   * a four-App phone, ~1 s before the tree could paint), each rebuilding its
   * own store. They all describe one ingestion result, so the bridge answers
   * them together and memoizes the answer.
   * @param taskId - the parsed evidence task.
   * @returns the Apps, their accounts and their conversations.
   */
  async chatIndex(taskId: string): Promise<ChatIndex> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'chatIndex', taskId }) as ChatIndex
  }

  /**
   * List one chat App's conversations, optionally scoped to one account and one kind.
   * @param taskId - the parsed evidence task.
   * @param appCode - the App code the conversations belong to.
   * @param ownerAccount - local account filter; empty means every account.
   * @param kind - `private` / `group` narrows friend chats or groups.
   * @returns conversations, most recently active first.
   */
  async chatConversations(
    taskId: string,
    appCode: string,
    ownerAccount?: string,
    kind?: string,
  ): Promise<ChatConversation[]> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'chatConversations',
      taskId,
      app_code: appCode,
      owner_account: ownerAccount || '',
      kind: kind || '',
    }) as ChatConversation[]
  }

  /**
   * Read one page of a conversation's messages in time order.
   * @param request - conversation identity plus paging / jump anchors.
   * @returns the message page.
   */
  async chatTimeline(request: ChatTimelineRequest): Promise<ChatTimeline> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'chatTimeline', ...request }) as ChatTimeline
  }

  /**
   * Resolve one record back to the conversation it belongs to, so a clue or a
   * citation can reopen the original message inside the chat window.
   * @param taskId - the parsed evidence task.
   * @param recordId - record id carried by the clue / citation.
   * @returns the conversation coordinates, or `chat: false` for non-chat records.
   */
  async chatLocate(taskId: string, recordId: string): Promise<ChatLocate> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'chatLocate', taskId, record_id: recordId }) as ChatLocate
  }

  /**
   * Extract one lazily-indexed media file out of the source package.
   *
   * Videos are indexed at import time but not written to disk: they are the bulk
   * of a package (14.9GB of a 17.5GB real case) while only a handful are ever
   * watched end to end. The route calls this on the first play request, then
   * streams from disk like any other media.
   * @param taskId - the parsed evidence task.
   * @param rel - relative media path recorded at import time.
   * @returns whether the file is on disk now; `false` for a package that no
   * longer carries the member.
   */
  async materializeMedia(taskId: string, rel: string): Promise<boolean> {
    const engine = await this.ensureEngine()
    const out = await engine.request({ op: 'mediaMaterialize', taskId, rel }) as { found?: boolean }
    return out?.found === true
  }

  /**
   * Read-only media availability snapshot for the data browser.
   *
   * Identification progress counts MATERIALIZED files; availability counts
   * REFERENCED media. Keeping both is what lets the UI say "not shipped with
   * the package" instead of "no such media" — conflating them is how the
   * assistant previously concluded there was no birth certificate.
   */
  async mediaCoverage(taskId: string): Promise<PriorWorkMedia> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'mediaCoverage', taskId }) as PriorWorkMedia
  }

  /**
   * Start / poll / cancel local voice transcription for one package.
   *
   * `start` returns immediately and the engine runs the batch on a background
   * thread: a real package carries a couple of thousand voice clips, which is
   * minutes of work — far past any sane request deadline.
   * @param taskId - the parsed evidence task.
   * @param action - `start` | `status` | `cancel`.
   * @param limit - optional cap on how many clips this run converts.
   * @returns the run snapshot (progress, per-outcome counts, corpus totals).
   */
  async transcribeMedia(
    taskId: string, action: 'start' | 'status' | 'cancel', limit: number = 0,
  ): Promise<MediaTranscribeState> {
    const engine = await this.ensureEngine()
    const out = await engine.request({ op: 'mediaTranscribe', taskId, action, limit })
    return out as MediaTranscribeState
  }

  /**
   * Describe one picture (or a video's sampled frames) as text.
   *
   * Vision calls take seconds, so this rides the long deadline instead of the
   * read deadline that answers page queries.
   * @param taskId - the parsed evidence task.
   * @param path - the media's local relative path, empty to batch-describe.
   * @param limit - batch size when `path` is empty.
   * @param kinds - `video` to batch-analyse videos (audio transcript + frames),
   *   empty for still pictures.
   * @returns description text, or the reason it is unavailable.
   */
  async describeMedia(
    taskId: string, path: string, limit: number = 0, kinds: string = '',
  ): Promise<MediaDescribeResult> {
    const engine = await this.ensureEngine()
    const out = await engine.request(
      { op: 'mediaDescribe', taskId, path, limit, kinds }, undefined, 180_000)
    return out as MediaDescribeResult
  }

  /**
   * Whether vision description is available and how much is already described.
   * @param taskId - the parsed evidence task.
   * @returns capability flag plus corpus counts.
   */
  async describeState(taskId: string): Promise<MediaDescribeState> {
    const engine = await this.ensureEngine()
    const out = await engine.request({ op: 'mediaDescribeState', taskId })
    return out as MediaDescribeState
  }

  /**
   * Push the vision endpoint from the admin model page into a running bridge.
   *
   * The bridge reads `BCP_VISION_*` from its process env, which is frozen at
   * spawn — without this, saving a new vision model would only take effect on
   * the next engine respawn. With no profile left (`vision === undefined`)
   * the deployment's static engineEnv is pushed instead, so the running
   * engine matches what the next spawn would get. Best effort by design:
   * when no engine is running there is nothing to push, and a push failure
   * never blocks the admin save.
   * @returns true when a running engine acknowledged the update.
   */
  async pushVisionEnv(vision?: ModelProfile): Promise<boolean> {
    if (this.engine === undefined || !this.engine.isAlive()) return false
    const staticEnv = this.config.engineEnv ?? {}
    const env: Record<string, string> = vision === undefined ? {
      BCP_VISION_API_URL: staticEnv['BCP_VISION_API_URL'] ?? '',
      BCP_VISION_API_KEY: staticEnv['BCP_VISION_API_KEY'] ?? '',
      BCP_VISION_MODEL: staticEnv['BCP_VISION_MODEL'] ?? '',
    } : {
      BCP_VISION_API_URL: vision.base_url,
      BCP_VISION_API_KEY: vision.api_key,
      BCP_VISION_MODEL: vision.model,
      ...(vision.timeout === undefined ? {} : { BCP_VISION_TIMEOUT: String(vision.timeout) }),
      ...(vision.max_tokens === undefined ? {} : { BCP_VISION_MAX_TOKENS: String(vision.max_tokens) }),
    }
    try {
      await this.engine.request({ op: 'visionEnv', env })
      return true
    } catch {
      return false
    }
  }

  /**
   * Drive the background description batch: start / pause / resume / cancel / status.
   *
   * `describeMedia` with an empty path already starts the batch, but this op is
   * what makes it interruptible — pausing parks the worker in place, so resuming
   * continues from where it stopped instead of rescanning the whole corpus.
   * @param taskId - the parsed evidence task.
   * @param action - one of `start` | `pause` | `resume` | `cancel` | `status`.
   * @param kinds - `image` (vision descriptions) or `video` (audio + frames).
   * @param limit - cap for this run, 0 = everything still pending.
   */
  async describeCtl(
    taskId: string, action: string, kinds: string = 'image', limit: number = 0,
  ): Promise<MediaDescribeJob> {
    const engine = await this.ensureEngine()
    const out = await engine.request(
      { op: 'mediaDescribeCtl', taskId, action, kinds, limit }, undefined, 60_000)
    return out as MediaDescribeJob
  }

  /**
   * Per-conversation AI digest for the data browser (the "AI Summary" button).
   *
   * One LLM call over the whole conversation transcript (voice/picture text
   * included, undescribed media as placeholders). Results cache in the task
   * db keyed by message count, so a repeat click answers from cache and any
   * new transcription invalidates it. `refresh` bypasses the cache.
   */
  async chatSummary(
    taskId: string, appCode: string, moduleCode: string,
    peer: string, owner: string, refresh: boolean = false,
  ): Promise<ChatSummary> {
    const engine = await this.ensureEngine()
    const out = await engine.request({
      op: 'chatSummary', taskId, appCode, moduleCode, peer, owner, refresh,
    }, undefined, 180_000)
    return out as ChatSummary
  }

  /**
   * On-demand look for the analysis session (`bcp_media_look` tool).
   *
   * Cache-first by design: a media that already has a description returns it
   * with `cached: true` and no model call; only undescribed media costs one
   * vision request (lazy videos materialize on the way). Rate limiting lives
   * in the tool layer, not here.
   * @param taskId - the parsed evidence task.
   * @param recordId - the library record id, resolved via the GAB map.
   * @param path - the in-package media path seen in a message body; wins.
   */
  async mediaLook(
    taskId: string, recordId: string = '', path: string = '',
  ): Promise<MediaLookResult> {
    const engine = await this.ensureEngine()
    const out = await engine.request({
      op: 'mediaLook', taskId,
      ...(recordId ? { recordId } : {}),
      ...(path ? { path } : {}),
    }, undefined, 180_000)
    return out as MediaLookResult
  }

  /**
   * Query one task's clue library.
   * @param query - filters plus paging; `taskId` is resolved by the caller.
   * @returns one page of clues with their evidence record ids.
   */
  async queryClues(query: ClueQuery): Promise<CluePage> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'queryClues', ...query }) as CluePage
  }

  /**
   * File one clue anchored to existing evidence records.
   * @param taskId - the parsed evidence task.
   * @param clue - the clue to persist; every record id must exist in the task.
   * @returns the stored clue plus resolved references and corroborating sources.
   */
  async saveClue(taskId: string, clue: ClueDraft): Promise<SavedClue> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'saveClue', taskId, request: clue }) as SavedClue
  }

  /**
   * Set the review state of one clue.
   * @param taskId - the parsed evidence task.
   * @param clueId - the clue's numeric id.
   * @param status - draft, confirmed or rejected.
   * @returns the updated clue.
   */
  async updateClueStatus(
    taskId: string, clueId: number, status: ClueStatus, note?: string,
  ): Promise<ClueRecord> {
    const engine = await this.ensureEngine()
    const result = await engine.request({
      op: 'updateClueStatus', taskId, clue_id: clueId, status,
      ...(note ? { note } : {}),
    }) as { clue: ClueRecord }
    return result.clue
  }

  /**
   * Correct content fields of one stored clue (agent-side, revision-logged).
   * @param taskId - the parsed evidence task.
   * @param changes - updatable fields keyed by name (who/what/violation/...).
   * @param reason - why the correction is made; logged in the revision history.
   * @returns the updated clue (bridge raises clue_not_found / invalid_request).
   */
  async updateClue(taskId: string, clueId: number, changes: Record<string, string>, reason: string): Promise<SavedClue> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'updateClue', taskId, request: { clue_id: clueId, changes, reason },
    }) as SavedClue
  }

  /**
   * Soft-retire one stored clue (kept in library, excluded from chains/reports).
   * @param action - 'retire' (default) or 'restore'.
   * @param supersededBy - id of the corrected replacement clue, if any.
   */
  async retireClue(
    taskId: string, clueId: number, reason: string,
    options?: { action?: 'retire' | 'restore'; supersededBy?: number },
  ): Promise<SavedClue> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'retireClue', taskId,
      request: {
        clue_id: clueId, reason,
        ...(options?.action === undefined ? {} : { action: options.action }),
        ...(options?.supersededBy === undefined ? {} : { superseded_by: options.supersededBy }),
      },
    }) as SavedClue
  }

  /**
   * Assemble one person/place/action/time chain over saved clues.
   * @param request - clue ids plus optional human-supplied entities and time range.
   * @returns the stored chain with the clues and records it rests on.
   */
  async buildChain(request: BuildChainRequest): Promise<BuildChainResult> {
    const engine = await this.ensureEngine()
    const { taskId, ...rest } = request
    return await engine.request({ op: 'buildChain', taskId, request: rest }) as BuildChainResult
  }

  /**
   * List one task's saved event chains.
   * @param taskId - the parsed evidence task.
   * @param q - optional keyword over title/summary/persons/actions.
   * @param limit - page size.
   * @param offset - page offset.
   * @param full - include per-node details instead of the slim projection.
   * @returns one page of chains.
   */
  async queryChains(taskId: string, q?: string, limit?: number, offset?: number, full?: boolean): Promise<ChainPage> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'queryChains',
      taskId,
      ...(q === undefined || q.length === 0 ? {} : { q }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
      ...(full === undefined || !full ? {} : { full: true }),
    }) as ChainPage
  }

  /**
   * Situation card for a fresh analysis session: grade totals, A/B subject
   * clusters, saved chains and the module coverage map. Purely read-only; a
   * task without a clue library still answers (empty sections).
   * @param taskId - the parsed evidence task.
   */
  async priorWork(taskId: string): Promise<PriorWork> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'priorWork', taskId }) as PriorWork
  }

  /**
   * Render a review-ready report over the analysis, the clue library and chains.
   * @param request - format plus optional clue / chain restrictions.
   * @returns the report id, size and download path.
   */
  async exportReport(request: ExportReportRequest): Promise<ExportReportResult> {
    const engine = await this.ensureEngine()
    const { taskId, ...rest } = request
    return await engine.request({ op: 'exportReport', taskId, request: rest }) as ExportReportResult
  }

  /**
   * Resolve a previously exported report for the download route.
   * @param taskId - the task the report belongs to.
   * @param reportId - id returned by {@link exportReport}.
   * @param format - markdown, json or html.
   * @returns the absolute file location.
   */
  async reportFile(
    taskId: string, reportId: string, format: 'markdown' | 'json' | 'html',
  ): Promise<ReportFile> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'reportPath', taskId, reportId, format,
    }) as ReportFile
  }

  /**
   * Search the reference knowledge base: slang, law, case experience, platforms.
   * This is reference material injected for interpretation, not case evidence.
   * @param request - query plus optional scope and hit limit.
   * @returns matching passages with their source and score.
   */
  async kbSearch(request: KbSearchRequest): Promise<KbPage> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'kbSearch', ...request }) as KbPage
  }

  /**
   * Search the **bound expert's** knowledge base (C1/C2, B1).
   *
   * The expert id is resolved from the session binding — never from tool
   * arguments — so the model can neither address another analyst's expert nor
   * probe the catalogue. Returns full entry texts (this is the retrieval leg
   * of the >20-entry knowledge index: the prompt carries only
   * `id｜标题｜标签` rows, this tool carries the bodies) plus the expert id
   * and version for citation. Hit counting lives in the store
   * (`searchKnowledge` with countHits=true) so the detail endpoint can report
   * which entries the model actually relies on.
   * @param sessionId - the analysis session whose expert binding to consult.
   * @param query - keyword/phrase; empty queries return an empty page.
   * @param limit - optional hit cap, hard-capped at 10.
   */
  expertKbSearch(sessionId: string, query: string, limit?: number, chapter?: string):
    { expert: string; version: number; total: number; entries: KnowledgeEntry[] } | { error: string } {
    const expertId = this.expertBindings.get(sessionId)
    if (expertId === undefined) {
      return { error: '当前会话未绑定专家。请先在分析面板通过「＋ → 专家」绑定，再检索其知识库。' }
    }
    const expert = this.experts.get(expertId)
    if (expert === undefined) {
      return { error: '绑定的专家已不存在（可能已被删除）' }
    }
    const result = this.experts.searchKnowledge(expertId, query, limit ?? 10, true, chapter)
    if ('error' in result) return result
    return { expert: expert.id, version: expert.version, total: result.length, entries: result }
  }

  /** Cross-module corroboration sweep: one hint, every data family, silence reported. */
  async corroborate(request: CorroborateRequest): Promise<CorroborateResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'corroborate', ...request }) as CorroborateResult
  }

  /** Deterministic full money-transfer extraction (engine SQL, never keyword-swept). */
  async moneyFlow(taskId: string, filter: MoneyFlowFilter = {}): Promise<MoneyFlowResult> {
    const engine = await this.ensureEngine()
    const { time_start, time_end, min_amount, counterparty, status } = filter
    return await engine.request({
      op: 'moneyFlow', taskId,
      ...(time_start === undefined ? {} : { time_start }),
      ...(time_end === undefined ? {} : { time_end }),
      ...(min_amount === undefined ? {} : { min_amount }),
      ...(counterparty === undefined ? {} : { counterparty }),
      ...(status === undefined ? {} : { status }),
    }) as MoneyFlowResult
  }

  /** Cross-module entity linking by phone/IMEI/account (engine entities index). */
  async entityLink(taskId: string, value: string, acrossTasks: boolean = false): Promise<EntityLinkResult> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'entityLink', taskId, value, ...(acrossTasks ? { across_tasks: true } : {}),
    }) as EntityLinkResult
  }

  /** Group-chat sender aggregation (020600): who said how much, with the
   *  wxid + nickname mapping clues can cite. Deleted rows never count. */
  async groupSenders(taskId: string, options: {
    moduleCode: string
    groupAccount?: string
    senderKeyword?: string
    since?: string
    until?: string
    limit?: number
  }): Promise<GroupSendersResult> {
    const engine = await this.ensureEngine()
    const { moduleCode, groupAccount, senderKeyword, since, until, limit } = options
    return await engine.request({
      op: 'groupSenders', taskId, moduleCode,
      ...(groupAccount === undefined ? {} : { groupAccount }),
      ...(senderKeyword === undefined ? {} : { senderKeyword }),
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
      ...(limit === undefined ? {} : { limit }),
    }) as GroupSendersResult
  }

  /** Six-model deterministic anomaly scan over money transfers (rule scores,
   *  template narratives — no LLM, same data always same output). */
  async anomalyScan(taskId: string, timeStart?: string, timeEnd?: string): Promise<AnomalyScanResult> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'anomalyScan', taskId,
      ...(timeStart === undefined ? {} : { time_start: timeStart }),
      ...(timeEnd === undefined ? {} : { time_end: timeEnd }),
    }) as AnomalyScanResult
  }

  /** Mine high-frequency unusual terms from the corpus (no LLM: pure n-gram
   *  stats over normalized search_text, preset slang/direction lists excluded).
   *  The model judges semantics and scans variants — the derivation layer of
   *  direction coverage. */
  async termMine(taskId: string, options?: {
    minLen?: number; maxLen?: number; top?: number; minDocs?: number; moduleCode?: string
  }): Promise<TermMineResult> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'termMine', taskId,
      ...(options?.minLen === undefined ? {} : { min_len: options.minLen }),
      ...(options?.maxLen === undefined ? {} : { max_len: options.maxLen }),
      ...(options?.top === undefined ? {} : { top: options.top }),
      ...(options?.minDocs === undefined ? {} : { min_docs: options.minDocs }),
      ...(options?.moduleCode === undefined ? {} : { module_code: options.moduleCode }),
    }) as TermMineResult
  }

  /** Pivot one module by a dimension with numeric aggregation and an optional
   *  second-dimension split (v5.6.0 M3). Read-only; spec compiled in the
   *  engine so no SQL ever crosses the wire. */
  async pivot(taskId: string, spec: PivotSpec): Promise<PivotResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'pivot', taskId, spec }) as PivotResult
  }

  /** Deterministic outlier detection over one numeric column (IQR / zscore /
   *  MAD), citable record ids included (v5.6.0 M3). */
  async anomalyDetect(taskId: string, spec: AnomalyDetectSpec): Promise<AnomalyDetectResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'anomalyDetect', taskId, spec }) as AnomalyDetectResult
  }

  /** Time-bucketed counts or sums with a linear trend hint (v5.6.0 M3). */
  async timeSeries(taskId: string, spec: TimeSeriesSpec): Promise<TimeSeriesResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'timeSeries', taskId, spec }) as TimeSeriesResult
  }

  /** Convert one session-attached document (interrogation transcript etc.) to
   *  Markdown text via markitdown (v5.6.0 transcript channel). Reads the file
   *  by path; never touches any case database. */
  async readDocument(request: ReadDocumentRequest): Promise<ReadDocumentResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'readDocument', path: request.path }) as ReadDocumentResult
  }

  /** One merged ascending cross-source timeline with citable record ids —
   *  the event-restoration backbone tool (v5.6.0 M3+). */
  async timeline(taskId: string, spec: TimelineSpec): Promise<TimelineResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'timeline', taskId, spec }) as TimelineResult
  }

  /** Restricted code interpreter: run one model-authored snippet over ONE task db.
   *  The engine enforces read-only connections, whitelisted imports and output
   *  caps; the deadline here covers the whole wall clock of the snippet. */
  async runCode(taskId: string, code: string, signal?: AbortSignal): Promise<RunCodeResult> {
    const engine = await this.ensureEngine()
    return await engine.request(
      { op: 'runCode', taskId, code },
      signal,
      RUN_CODE_TIMEOUT_MS,
    ) as RunCodeResult
  }

  /**
   * Run the same snippet once per package in scope.
   *
   * Code analysis cannot share one connection across packages (each package is
   * its own database), so the snippet executes per package and the results
   * come back tagged: the model compares or aggregates across the returned
   * slices instead of pretending one `db` spans the scope. A failing package
   * is reported in `failed` rather than sinking the whole run — a snippet
   * valid on the primary may still trip a column the other package lacks.
   * @param taskIds - packages in scope, primary first.
   * @param code - the same source {@link runCode} takes.
   * @param signal - cancels the remaining packages when aborted.
   */
  async scopedRunCode(
    taskIds: readonly string[],
    code: string,
    signal?: AbortSignal,
  ): Promise<RunCodeResult & { tasks?: Array<{ task_id: string; result: string; stdout: string; elapsed_ms: number }>; failed?: Array<{ task_id: string; message: string }> }> {
    const ids = BcpDataService.splitScope(taskIds)
    const [primary, ...rest] = ids
    if (primary === undefined) {
      throw new EngineError({ code: 'task_not_found', message: '未指定分析范围（检材）。' })
    }
    if (rest.length === 0) return await this.runCode(primary, code, signal)
    const names = await this.archiveNames(ids)
    const slices: Array<{ task_id: string; result: string; stdout: string; elapsed_ms: number }> = []
    const failed: Array<{ task_id: string; message: string }> = []
    for (const taskId of ids) {
      if (signal?.aborted === true) {
        throw new EngineError({ code: 'cancelled', message: '代码执行已取消。' })
      }
      try {
        const out = await this.runCode(taskId, code, signal)
        slices.push({
          task_id: taskId,
          result: out.result,
          stdout: out.stdout,
          elapsed_ms: out.elapsed_ms,
        })
      } catch (error: unknown) {
        // 串并案逐包执行：一个包的 schema 差异不该淹没其余包的结果。
        failed.push({
          task_id: taskId,
          message: toBcpError(error).message,
        })
      }
    }
    if (slices.length === 0) {
      throw new EngineError({
        code: 'invalid_request',
        message: `所有检材上的代码执行都失败：${failed.map(item => `${item.task_id}: ${item.message}`).join('；')}`,
      })
    }
    const totalMs = slices.reduce((sum, item) => sum + item.elapsed_ms, 0)
    return {
      task_id: primary,
      elapsed_ms: totalMs,
      stdout: '',
      result: JSON.stringify({ per_task: slices.map(item => ({
        task_id: item.task_id,
        archive_name: names.get(item.task_id) ?? '',
        result: JSON.parse(item.result || 'null') as unknown,
        stdout_head: item.stdout.slice(0, 2000),
      })) }, null, 1),
      truncated: slices.some(item => item.stdout.length >= 2000),
      tasks: slices,
      ...(failed.length > 0 ? { failed } : {}),
    }
  }

  /** Cross-source event time window around one anchor time (engine event channels). */
  async eventWindow(taskId: string, request: EventWindowRequest): Promise<EventWindowResult> {
    const engine = await this.ensureEngine()
    const { time, pre_minutes, post_minutes, keywords } = request
    return await engine.request({
      op: 'eventWindow', taskId, time,
      ...(pre_minutes === undefined ? {} : { pre_minutes }),
      ...(post_minutes === undefined ? {} : { post_minutes }),
      ...(keywords === undefined ? {} : { keywords }),
    }) as EventWindowResult
  }

  /** Gang-circle mining plus anomaly signals (engine local statistics, zero LLM). */
  async networkMining(taskId: string): Promise<NetworkMiningResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'networkMining', taskId }) as NetworkMiningResult
  }

  /** Relationship graph over one case's checked tasks, anchors merged across packages. */
  async graph(taskIds: string[]): Promise<GraphResult> {
    const engine = await this.ensureEngine()
    return await engine.request({ op: 'graph', taskIds }) as GraphResult
  }

  /** The clues behind one graph node, pulled by (task, id) across packages. */
  async cluesByIds(refs: { task: string; id: number }[]): Promise<GraphClue[]> {
    const engine = await this.ensureEngine()
    const result = await engine.request({ op: 'cluesByIds', refs }) as { clues: GraphClue[] }
    return result.clues ?? []
  }

  /** Review-ready report assembled from the clue library of the given packages. */
  async composeReport(taskIds: string[], minGrade: '' | 'A' | 'AB' = ''): Promise<ReportResult> {
    const engine = await this.ensureEngine()
    return await engine.request({
      op: 'composeReport', taskIds, ...(minGrade === '' ? {} : { min_grade: minGrade }),
    }) as ReportResult
  }

  /**
   * Start the engine once; concurrent callers share one startup.
   * @param hints - optional run-time launch hints. A model profile renders its
   *   endpoint into the child environment, overriding the static engineEnv —
   *   so an analysis started right after an admin edit (or on a cold child)
   *   uses the profile the caller selected. A child already running keeps its
   *   environment: profiles take over on the next respawn.
   *
   *   With no hint the store's **default** profile still wins over engineEnv:
   *   the admin model page is the source of truth for the analysis endpoint,
   *   and the patch only supplies a factory fallback when no profile exists.
   *   (Before this fallback existed the page silently had no effect on the
   *   Python engine — it kept calling whatever key the patch was rendered
   *   with, so an expired key looked like "配置页已经配好了却还是 401".)
   */
  private ensureEngine(hints?: { modelProfileId?: string }): Promise<EngineClient> {
    // A client whose managed child has exited can never answer again: reusing
    // it turns every later call into a full reply-deadline wait and the UI ends
    // up reporting "did not answer <op> in time" for operations that never even
    // reached Python. Drop it so the next call respawns instead.
    if (this.engine !== undefined && !this.engine.isAlive()) {
      const stale = this.engine
      this.engine = undefined
      void stale.dispose().catch(() => { /* already gone */ })
    }
    if (this.engine !== undefined) return Promise.resolve(this.engine)
    if (this.starting !== undefined) return this.starting
    const launch = resolveLaunch(
      this.config,
      hints?.modelProfileId === undefined
        // No explicit pick → the default profile, so the admin page (not the
        // rendered patch) decides which endpoint the engine calls.
        ? this.modelProfiles.resolve(undefined)
        : this.modelProfiles.resolve(hints.modelProfileId),
      // The vision endpoint rides every spawn: the describe queue lives on the
      // same bridge, so a cold child must already know the current vision model.
      this.modelProfiles.visionProfile())
    this.starting = this.launch(launch).then(
      (engine) => {
        this.engine = engine
        // Never keep the resolved attempt around: a later respawn would hand
        // callers the dead client this promise resolved with, and every request
        // would fail with engine_unavailable forever.
        this.starting = undefined
        return engine
      },
      (error: unknown) => {
        this.starting = undefined
        throw error
      },
    )
    return this.starting
  }

  /** Resolve the interpreter and spawn the managed child. */
  private async launch(launch: ReturnType<typeof resolveLaunch>): Promise<EngineClient> {
    const requested = this.config.pythonExecutable ?? 'python3'
    let pythonPath: string
    try {
      pythonPath = await this.ctx.subprocess.resolveExecutable(requested)
    } catch (error: unknown) {
      throw new EngineError({
        code: 'engine_unavailable',
        message: `The Python interpreter "${requested}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
    const engine = await createSubprocessEngine(this.ctx, {
      pythonPath,
      bridgeScript: launch.bridgeScript,
      cwd: launch.engineRoot,
      ...(launch.env === undefined ? {} : { env: launch.env }),
      requestTimeoutMs: launch.requestTimeoutMs,
      graceMs: launch.graceMs,
      captureBytes: launch.captureBytes,
    })
    // 旧跑批进度流（onEvent headline / progress Map / PROGRESS_CAP）
    // 已随跑批链路退役移除。
    return engine
  }
}

export default BcpDataService

/** Narrow any thrown value to a stable BCP error envelope for tool surfaces. */
export function toBcpError(error: unknown): BcpError {
  if (error instanceof EngineError) return { code: error.code, message: error.message }
  return { code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
}
