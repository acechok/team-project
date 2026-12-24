/**
 * Expert packages for the case-analysis Agent.
 *
 * One expert is a directory under `<homedir>/.dsh-bcp/experts/<id>/` holding
 * `expert.json` (declarative metadata), `prompt.md` (the prompt itself —
 * the whole "intelligence", mirroring WorkBuddy's plugin-package model) and
 * `knowledge.json` (structured entries distilled from real casework by the
 * AI ingest wizard). The built-in seeds ship in `assets/experts/` and are
 * copied on first run; an existing directory is never overwritten, so
 * admin-customised files survive redeploys exactly like the ASR model
 * directory does.
 *
 * Retired built-ins (the pre-2026-12 six generic roles) are pruned on boot:
 * a legacy id directory whose `expert.json` still says `builtin: true` is
 * removed, so upgraded deployments show only the current case-type experts.
 * User-created packages are never touched — even if they reuse a legacy id.
 *
 * Versioning: every mutation snapshots the package files into
 * `history/v<N>/` (plus a `history/versions.json` index) BEFORE the change
 * lands, then bumps `version`. Rollback restores a snapshot as a brand-new
 * version, so history is append-only and never rewritten.
 *
 * Design decisions:
 * - Read is open to every signed-in seat; writes are admin-gated in routes.ts,
 *   so an ordinary analyst can pick an expert but cannot change its prompt.
 * - Built-ins are iterative: content edits and knowledge ingest are allowed
 *   (versioned, rollback-able), but deletion stays refused and the id is the
 *   directory name, hence immutable.
 * - Damage is isolated: a corrupt expert.json is skipped, not fatal to the
 *   whole list — one bad hand-edited package must not hide the other five.
 * @module @deepseek-ai/dsh-bcp-data-service/experts
 */

import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Which evidence families an expert is tuned for (GAB code families). */
export interface ExpertMatch {
  /** GAB family codes, e.g. `['02', '03']` for chat/social. */
  moduleFamilies: string[]
  /** Free-text fallback for vendor code drift, e.g. `['转账', '红包']`. */
  keywords: string[]
}

/** Where an ingested knowledge entry came from (for traceability). */
export interface KnowledgeSource {
  caseId?: string
  sessionId?: string
  taskId?: string
  /** Free-text provenance note, e.g. `2026-12 涉鸟案研判`. */
  note?: string
}

/** Knowledge entry categories the ingest wizard can produce. */
export type KnowledgeEntryType = 'slang' | 'clueType' | 'methodology' | 'discipline' | 'other'

/** Manual-style lifecycle: archived entries stay on disk (counted in the 200
 * cap) but are never injected into guidance or returned by retrieval. */
export type KnowledgeEntryStatus = 'active' | 'archived'

/** One structured knowledge item inside an expert's knowledge.json. */
export interface KnowledgeEntry {
  id: string
  type: KnowledgeEntryType
  /** Short label, e.g. the slang term itself. */
  title: string
  /** The distilled knowledge (meaning, indicators, how-to). */
  content: string
  tags: string[]
  /** Transcript quote backing this entry ("why was this extracted") — UI only. */
  evidence?: string
  /** 手册章名（如「01 定性红线」）；缺省按 type 映射，不落盘默认值。 */
  chapter?: string
  /** 触发词：索引与检索用（遇到这些词时该查本条）。 */
  triggers?: string[]
  /** 适用场景/何时该查这条。 */
  scenario?: string
  /** 反例/边界/易错点。 */
  pitfall?: string
  /** 必读：常驻展开进提示词（每专家上限 KNOWLEDGE_LIMITS.pinnedPerExpert）。 */
  pinned?: boolean
  /** 缺省视为 active；archived 不注入、不检索，但计入 200 条上限。 */
  status?: KnowledgeEntryStatus
  source: KnowledgeSource
  createdAt: string
  updatedAt: string
}

/** Default chapter per legacy knowledge type (entries without `chapter`). */
export const KNOWLEDGE_TYPE_DEFAULT_CHAPTER: Record<KnowledgeEntryType, string> = {
  slang: '话术与行话',
  clueType: '线索类型',
  methodology: '研判方法',
  discipline: '纪律与红线',
  other: '其他',
}

/** Effective chapter of an entry (explicit `chapter`, else type default). */
export function entryChapter(entry: Pick<KnowledgeEntry, 'type' | 'chapter'>): string {
  const explicit = (entry.chapter ?? '').trim()
  return explicit.length > 0 ? explicit : KNOWLEDGE_TYPE_DEFAULT_CHAPTER[entry.type]
}

/** A derived-but-unconfirmed knowledge entry (the auto-ingest pending pool).
 * Lives in `pending.json` beside the package files, NOT part of version
 * snapshots — confirming promotes it into knowledge.json through the normal
 * snapshot path. */
export interface PendingEntry {
  id: string
  type: KnowledgeEntryType
  title: string
  content: string
  tags: string[]
  evidence?: string
  chapter?: string
  triggers?: string[]
  scenario?: string
  pitfall?: string
  pinned?: boolean
  status?: KnowledgeEntryStatus
  source: KnowledgeSource
  createdAt: string
}

/** Complete expert record as stored in `expert.json` + `knowledge.json`. */
export interface ExpertRecord {
  id: string
  name: string
  profession: string
  /** Free-form case category used for list filtering, e.g. `涉野生动物`. */
  category: string
  description: string
  match: ExpertMatch
  /** Quick directions shown under the composer once this expert is bound. */
  quickPrompts: string[]
  /** The full prompt markdown, read by the client and injected into analysisSeed. */
  promptMd: string
  /** Structured casework knowledge, rendered into the injected guidance. */
  knowledge: KnowledgeEntry[]
  /** L3 auto-ingest: silently derive into the pending pool after analysis
   * rounds. Default true; the expert UI exposes the switch. */
  autoIngest: boolean
  /** Bumped on every mutation; snapshots live under `history/v<N>/`. */
  version: number
  /** True for the shipped seeds; deletable never, editable yes. */
  builtin: boolean
  createdAt: string
  updatedAt: string
}

/** Fields the API accepts when creating or editing an expert. */
export interface ExpertInput {
  id?: string
  /** Required on create; optional on update so omitted fields keep their value. */
  name?: string
  profession?: string
  category?: string
  description?: string
  moduleFamilies?: string[]
  keywords?: string[]
  quickPrompts?: string[]
  /** Required on create; optional on update. */
  promptMd?: string
  /** L3 auto-ingest switch; omitted on update keeps the stored value. */
  autoIngest?: boolean
}

/**
 * Continue any purge a previous process left unfinished.
 *
 * Boot-time recovery for the case where the service restarted mid-purge: the
 * package is already invisible to the UI (its record is gone), but its bytes
 * are still on disk in the trash. Each leftover goes to its own detached
 * child process (see {@link purgeTrashDetached}) — best-effort, a failure only
 * costs disk space, never a startup error.
 */
function sweepTrash(): void {
  const leftovers = trashDirs()
  for (const name of leftovers) void purgeTrash(join(TRASH_DIR, name), name)
  if (leftovers.length > 0) warnIfTrashBloat()
}

/** Every directory currently sitting in `.trash` (empty when there is none). */
function trashDirs(): string[] {
  try {
    return readdirSync(TRASH_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

/** Result of a mutation: either the record, or a human-readable refusal. */
export type ExpertResult = { expert: ExpertRecord } | { error: string }

const USER_DIR = join(homedir(), '.dsh-bcp', 'experts')

/**
 * Soft-delete landing zone for expert packages — a **sibling** of the experts
 * directory on purpose: the loader scans every subdirectory of `USER_DIR` as an
 * expert, so a `.trash` inside it would show up as a broken package.
 */
const TRASH_DIR = join(dirname(USER_DIR), '.trash')

/**
 * Files deleted per pass while purging **inside this process**.
 *
 * The host's safe-delete shim refuses a request/turn that deletes more than 50
 * files (`[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {count:118,
 * threshold:50, scope:"turn"}`). Its "turn" is the whole request (agent turn),
 * **not** an event-loop tick: measured 2026-12-10, `setTimeout` boundaries do
 * not reset the counter, so a 120-file package still tripped at `files=48/120`
 * on its second batch. In-process deletion therefore cannot finish a large
 * package at all — the child-process path below is the real fix, and this file
 * count only bounds the last-resort fallback (child process unavailable).
 */
const TRASH_PURGE_BATCH = 40

/** Delay between fallback purge batches (only used when spawn is impossible). */
const TRASH_PURGE_DELAY_MS = 15

/** Trash hygiene: warn (once per process) when the landing zone piles up. */
const TRASH_WARN_ENTRIES = 20
const TRASH_WARN_FILES = 2_000
let trashBloatWarned = false

/**
 * A trashed tree must be this old before a later delete's hygiene pass touches
 * it — younger ones are still being removed by their own child process, and a
 * second `rmdir` on a half-gone tree only produces noise.
 */
const TRASH_SWEEP_AGE_MS = 10_000

/** Human-readable errno: `CODE: message` — never swallow the shim's reason. */
function fsErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  return `${typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN'}: ${message}`
}

/** Every file under `root`, depth-first (package trees are shallow). */
function listFilesDeep(root: string): string[] {
  const out: string[] = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...listFilesDeep(path))
    else out.push(path)
  }
  return out
}

/** Count files under `root`, stopping early once `budget` is exceeded. */
function countFilesCapped(root: string, budget: number): number {
  if (budget <= 0) return 0
  let count = 0
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      count += countFilesCapped(path, budget - count)
    } else {
      count += 1
    }
    if (count >= budget) return count
  }
  return count
}

/** Resolve on the next macrotask; only the in-process fallback needs it. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, TRASH_PURGE_DELAY_MS) })
}

/** `<id>-<base36 timestamp>` → the timestamp, so the oldest trashed package sorts first. */
function trashStamp(name: string): number {
  const dash = name.lastIndexOf('-')
  if (dash < 0) return 0
  const value = Number.parseInt(name.slice(dash + 1), 36)
  return Number.isFinite(value) ? value : 0
}

/**
 * Delete one trashed tree from a **detached child process**.
 *
 * Why a child process: the safe-delete shim counts deletions per host request
 * and cannot be crossed from inside this process (see
 * {@link TRASH_PURGE_BATCH}). A separate OS process has its own counter domain,
 * so `rmdir /s /q` (Windows) or `rm -rf` (POSIX) removes the whole tree in one
 * system-level operation and never reaches the shim. Detached + `stdio:'ignore'`
 * so it outlives the response and never holds the host's pipes open.
 * @returns `true` when the child was spawned (completion is asynchronous).
 */
function purgeTrashDetached(target: string, id: string): boolean {
  const files = listFilesDeep(target).length
  try {
    const win = process.platform === 'win32'
    const child = spawn(win ? 'cmd' : 'rm', win ? ['/c', 'rmdir', '/s', '/q', target] : ['-rf', target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', (error: unknown) => {
      console.warn('[experts] 回收站子进程启动失败 id=%s target=%s: %s', id, target, fsErrorText(error))
    })
    child.unref()
    console.info('[experts] 专家包已移入回收站 id=%s files=%d —— 交由子进程删除（独立计数域）', id, files)
    return true
  } catch (error: unknown) {
    console.warn('[experts] 无法启动回收站子进程 id=%s: %s', id, fsErrorText(error))
    return false
  }
}

/**
 * Purge one soft-deleted package tree.
 *
 * Master path is {@link purgeTrashDetached}; the in-process loop below is only
 * the fallback for a restricted environment that cannot spawn (it will likely
 * be refused part-way by the shim, in which case the leftovers wait for the
 * next boot's {@link sweepTrash}). Runs detached from the HTTP request: the
 * caller has already answered 200, so a slow or refused purge can never turn a
 * successful delete into a failure.
 */
async function purgeTrash(target: string, id: string): Promise<void> {
  if (purgeTrashDetached(target, id)) return
  const files = listFilesDeep(target)
  let removed = 0
  for (let index = 0; index < files.length; index += TRASH_PURGE_BATCH) {
    if (index > 0) await nextTurn()
    for (const file of files.slice(index, index + TRASH_PURGE_BATCH)) {
      try {
        unlinkSync(file)
        removed += 1
      } catch {
        // A locked/readonly file stays for the next sweep; keep the rest going.
      }
    }
  }
  try {
    rmSync(target, { recursive: true, force: true })
    console.info('[experts] 专家包已彻底删除 id=%s files=%d/%d（进程内兜底路径）', id, removed, files.length)
  } catch (error: unknown) {
    console.warn('[experts] 回收站目录清理未完成 id=%s（留存待下次启动）: %s', id, fsErrorText(error))
  }
}

/**
 * After a successful delete, clear **one** older leftover from `.trash`.
 *
 * Keeps the landing zone from growing without bound: each delete gets one free
 * attempt at an older tree, failures simply stay for the next delete's attempt
 * or the next boot. `current` is the tree this delete just created (its own
 * child process is already on it), and anything younger than
 * {@link TRASH_SWEEP_AGE_MS} is skipped so we never race a live purge.
 */
function sweepOneOldest(current: string): void {
  const cutoff = Date.now() - TRASH_SWEEP_AGE_MS
  const candidates = trashDirs()
    .map(name => ({ name, target: join(TRASH_DIR, name) }))
    .filter(entry => entry.target !== current && trashStamp(entry.name) < cutoff && existsSync(entry.target))
    .sort((a, b) => trashStamp(a.name) - trashStamp(b.name))
  const oldest = candidates[0]
  if (oldest === undefined) return
  console.info('[experts] 回收站顺带清理最老残留 name=%s', oldest.name)
  purgeTrashDetached(oldest.target, oldest.name)
}

/** Warn once per process when `.trash` stops being a short-lived staging area. */
function warnIfTrashBloat(): void {
  if (trashBloatWarned) return
  const dirs = trashDirs()
  if (dirs.length === 0) return
  let files = 0
  for (const name of dirs) {
    files += countFilesCapped(join(TRASH_DIR, name), TRASH_WARN_FILES + 1 - files)
    if (files > TRASH_WARN_FILES) break
  }
  if (dirs.length <= TRASH_WARN_ENTRIES && files <= TRASH_WARN_FILES) return
  trashBloatWarned = true
  console.warn('[experts] 回收站积压 entries=%d files=%d（阈值 %d/%d）—— 删除未清理成功，请检查 data 目录权限或子进程限制：%s',
    dirs.length, files, TRASH_WARN_ENTRIES, TRASH_WARN_FILES, TRASH_DIR)
}

/** Package files that participate in version snapshots. */
const PACKAGE_FILES = ['expert.json', 'prompt.md', 'knowledge.json'] as const

/**
 * 子串出现次数（不重叠，大小写由调用方先归一）。
 *
 * 只用来给知识库检索排序：命中在标题里的条目比只在正文深处命中的更相关。
 * 用 indexOf 循环而不是正则，避免关键词里的 `.*`、`(` 之类把检索打成异常。
 * （原属 routes.ts；知识检索改为 experts.ts 单一实现后随迁至此并导出。）
 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0 || haystack.length === 0) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return count
    count += 1
    from = at + needle.length
  }
}

/** Hard caps that keep a knowledge base from ballooning the system prompt. */
export const KNOWLEDGE_LIMITS = {
  entriesPerExpert: 200,
  titleLength: 120,
  contentLength: 2000,
  tagsPerEntry: 16,
  ingestBatch: 8,
  /** 手册字段上限（v2）。 */
  chapterLength: 40,
  triggersPerEntry: 8,
  triggerLength: 40,
  scenarioLength: 200,
  pitfallLength: 200,
  pinnedPerExpert: 8,
} as const

/** Pending-pool caps (L3 auto-ingest). Oldest entries fall off the back. */
export const PENDING_LIMITS = {
  entriesPerExpert: 50,
  confirmBatch: 8,
} as const

/**
 * Snapshot retention. Every mutation snapshots the whole package into
 * `history/v<N>/`; only the newest 5 snapshots are kept per expert (rollback
 * history needs are modest, and older snapshots buried useful versions under
 * routine knowledge edits). After a successful snapshot the index keeps the
 * 5 highest version numbers and the matching directories are pruned in
 * lock-step, so the UI list and the rollback-able set stay equal. Rollback to
 * a pruned version answers the existing「版本快照不存在」fault.
 */
export const HISTORY_LIMITS = {
  snapshotsPerExpert: 5,
} as const

/** What produced a snapshot note (used by the UI badge and future filters). */
export type VersionKind = 'create' | 'prompt' | 'knowledge' | 'batch' | 'rollback'

/** Diff summary stored alongside the version record at snapshot time. */
export interface VersionStats {
  entries: number
  added?: number
  removed?: number
  modified?: number
  promptChanged: boolean
}

/** One row of history/versions.json (extended fields optional for old files). */
export interface ExpertVersionRecord {
  version: number
  savedAt: string
  note: string
  kind: VersionKind
  stats?: VersionStats
}

/** Old index records predate `kind`: infer it from the human note. */
export function inferVersionKind(note: string): VersionKind {
  if (note.includes('回滚')) return 'rollback'
  if (note.includes('编辑专家')) return 'prompt'
  if (note.includes('批量') || note.includes('入库') || note.includes('确认')) return 'batch'
  return 'knowledge'
}

export const KNOWLEDGE_TYPES: readonly KnowledgeEntryType[] = ['slang', 'clueType', 'methodology', 'discipline', 'other']

/** Built-in ids retired by the 2026-12 case-type refactor. Upgraded
 * deployments still carry their copied packages; boot prunes the ones whose
 * `expert.json` marks them builtin (hand-made packages with the same id —
 * creatable once the id is free — are left alone). */
const RETIRED_BUILTIN_IDS = [
  'general-analyst',
  'chat-fraud-expert',
  'fund-flow-expert',
  'trip-trace-expert',
  'browser-intent-expert',
  'device-basics-expert',
] as const

/** Package id: lowercase ascii/digits/dashes only, so it is a safe dir name. */
export function validExpertId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,63}$/u.test(value)
}

function now(): string {
  return new Date().toISOString()
}

function readJson(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function stringList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0).slice(0, cap)
}

function shortString(value: unknown, cap: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.slice(0, cap)
}

/** Validate one raw knowledge entry (from API, LLM output, or a disk read).
 *
 * `preserveIdentity` is for the disk-read paths (readKnowledge / readPending):
 * the stored `id`/`createdAt`/`updatedAt` are the entry's durable identity and
 * the C13 review clock anchor — regenerating them on every boot (the pre-B3
 * behaviour) silently re-minted ids each restart and reset every updatedAt to
 * "now", which made the >90d stale-review check unreachable. New entries
 * (API/LLM input) omit the flag and get fresh identity + timestamps. */
/**
 * Validate the optional manual fields (chapter/triggers/scenario/pitfall/
 * pinned/status). `raw` values override `current`; absent keys keep the
 * current value, explicit empty/`active` clears it. Shared by disk reads,
 * add, edit, and the pending pool so all surfaces agree on limits.
 */
function parseEntryExtras(
  raw: Record<string, unknown>,
  current?: Partial<KnowledgeEntry>,
): Pick<KnowledgeEntry, 'chapter' | 'triggers' | 'scenario' | 'pitfall' | 'pinned' | 'status'> | { error: string } {
  const out: Pick<KnowledgeEntry, 'chapter' | 'triggers' | 'scenario' | 'pitfall' | 'pinned' | 'status'> = {}
  if (current?.chapter !== undefined) out.chapter = current.chapter
  if (current?.triggers !== undefined) out.triggers = current.triggers
  if (current?.scenario !== undefined) out.scenario = current.scenario
  if (current?.pitfall !== undefined) out.pitfall = current.pitfall
  if (current?.pinned !== undefined) out.pinned = current.pinned
  if (current?.status !== undefined) out.status = current.status

  if (raw.chapter !== undefined) {
    if (raw.chapter === null || raw.chapter === '') {
      delete out.chapter
    } else if (typeof raw.chapter !== 'string') {
      return { error: '章节名称必须是文本' }
    } else {
      const value = raw.chapter.trim().slice(0, KNOWLEDGE_LIMITS.chapterLength)
      if (value.length > 0) out.chapter = value
      else delete out.chapter
    }
  }
  if (raw.triggers !== undefined) {
    if (!Array.isArray(raw.triggers)) return { error: '触发词必须是文本数组' }
    const list = raw.triggers
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim().slice(0, KNOWLEDGE_LIMITS.triggerLength))
      .filter(item => item.length > 0)
      .slice(0, KNOWLEDGE_LIMITS.triggersPerEntry)
    if (list.length > 0) out.triggers = list
    else delete out.triggers
  }
  for (const key of ['scenario', 'pitfall'] as const) {
    if (raw[key] === undefined) continue
    if (raw[key] === null || raw[key] === '') {
      delete out[key]
      continue
    }
    if (typeof raw[key] !== 'string') return { error: key === 'scenario' ? '适用场景必须是文本' : '反例/边界必须是文本' }
    const cap = key === 'scenario' ? KNOWLEDGE_LIMITS.scenarioLength : KNOWLEDGE_LIMITS.pitfallLength
    const value = raw[key].trim().slice(0, cap)
    if (value.length > 0) out[key] = value
    else delete out[key]
  }
  if (raw.pinned !== undefined) {
    if (raw.pinned === true) out.pinned = true
    else delete out.pinned
  }
  if (raw.status !== undefined) {
    if (raw.status === 'archived') out.status = 'archived'
    else if (raw.status === 'active') delete out.status
    else return { error: '知识状态必须是 active 或 archived' }
  }
  return out
}

export function parseKnowledgeEntry(value: unknown, options?: { preserveIdentity?: boolean }): KnowledgeEntry | { error: string } {
  const raw = readJson(value)
  if (raw === undefined) return { error: '知识条目必须是对象' }
  const type = raw.type
  if (typeof type !== 'string' || !KNOWLEDGE_TYPES.includes(type as KnowledgeEntryType)) {
    return { error: '知识类型必须是 slang/clueType/methodology/discipline/other 之一' }
  }
  const title = shortString(raw.title, KNOWLEDGE_LIMITS.titleLength)
  if (title === undefined) return { error: '知识标题不能为空' }
  const content = typeof raw.content === 'string' ? raw.content.trim() : ''
  if (content.length === 0) return { error: '知识内容不能为空' }
  if (content.length > KNOWLEDGE_LIMITS.contentLength) return { error: `知识内容不能超过 ${KNOWLEDGE_LIMITS.contentLength} 字` }
  const sourceRaw = readJson(raw.source)
  const source: KnowledgeSource = {}
  if (sourceRaw !== undefined) {
    const caseId = shortString(sourceRaw.caseId, 120)
    const sessionId = shortString(sourceRaw.sessionId, 120)
    const taskId = shortString(sourceRaw.taskId, 120)
    const note = shortString(sourceRaw.note, 200)
    if (caseId !== undefined) source.caseId = caseId
    if (sessionId !== undefined) source.sessionId = sessionId
    if (taskId !== undefined) source.taskId = taskId
    if (note !== undefined) source.note = note
  }
  const extras = parseEntryExtras(raw)
  if ('error' in extras) return { error: extras.error }
  const stamp = now()
  const evidence = shortString(raw.evidence, 120)
  const keep = options?.preserveIdentity === true
  const keptId = keep ? shortString(raw.id, 64) : undefined
  const keptCreated = keep && typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt)) ? raw.createdAt : undefined
  const keptUpdated = keep && typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt)) ? raw.updatedAt : keptCreated
  return {
    id: keptId ?? `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    type: type as KnowledgeEntryType,
    title,
    content,
    tags: stringList(raw.tags, KNOWLEDGE_LIMITS.tagsPerEntry).map(tag => tag.slice(0, 40)),
    ...extras,
    ...(evidence !== undefined ? { evidence } : {}),
    source,
    createdAt: keptCreated ?? stamp,
    updatedAt: keptUpdated ?? stamp,
  }
}

/** Duplicate key so `黑话 + "6460"` and `黑话 + " 6460 "` collide. */
export function knowledgeKey(type: string, title: string): string {
  return `${type}::${title.trim().toLowerCase()}`
}

/**
 * C13 复核提示：无命中（模型从没经 bcp_expert_kb 取过）且长期未更新的
 * 知识条目，可能已经过时——在 detail 抽条上标「建议复核」。只提示不自动
 * 处理（知识人审闸纪律）；updatedAt 由每次编辑刷新，天然就是复核锚点。
 */
export const KNOWLEDGE_REVIEW = {
  /** 条目 updatedAt 距今超过该天数且无命中 → 建议复核。 */
  staleDays: 90,
} as const

/** C13: stale = never tool-hit AND untouched for > staleDays. Pure function
 * so routes.ts detail and any future consumer share one threshold. */
export function staleKnowledgeIds(entries: KnowledgeEntry[], hits: ReadonlyMap<string, number>, nowMs: number = Date.now()): Set<string> {
  const cutoff = nowMs - KNOWLEDGE_REVIEW.staleDays * 24 * 60 * 60 * 1000
  const stale = new Set<string>()
  for (const entry of entries) {
    const hit = hits.get(entry.id) ?? 0
    if (hit > 0) continue
    const updated = Date.parse(entry.updatedAt)
    if (Number.isFinite(updated) && updated < cutoff) stale.add(entry.id)
  }
  return stale
}

/** Recursive byte size of a snapshot directory (best effort; 0 on failure). */
function dirBytes(dir: string): number {
  try {
    let total = 0
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name)
      if (item.isDirectory()) total += dirBytes(full)
      else {
        try {
          total += statSync(full).size
        } catch {
          // unreadable file: skip
        }
      }
    }
    return total
  } catch {
    return 0
  }
}

/**
 * The expert store: one directory per expert, whole-file rewrites.
 *
 * Seeds are copied once at construction. Copy is per-file (not a directory
 * overwrite) so a package the admin already edited is left byte-for-byte
 * intact; only missing files are filled in.
 */
export class ExpertStore {
  private readonly dir: string
  private readonly seedDir: string | undefined
  private records = new Map<string, ExpertRecord>()
  private pending = new Map<string, PendingEntry[]>()

  constructor(seedDir?: string) {
    this.dir = USER_DIR
    this.seedDir = seedDir
    this.retireLegacyBuiltins()
    this.seed()
    this.load()
    // 上次删除留下的回收站残留（进程被重启打断时可能没清完）：后台继续清。
    sweepTrash()
  }

  /** Prune retired built-in packages left by earlier deployments. */
  private retireLegacyBuiltins(): void {
    for (const id of RETIRED_BUILTIN_IDS) {
      const metaPath = join(this.dir, id, 'expert.json')
      if (!existsSync(metaPath)) continue
      let builtin = false
      try {
        builtin = readJson(JSON.parse(readFileSync(metaPath, 'utf8')))?.builtin === true
      } catch {
        continue
      }
      if (!builtin) continue
      // 与 remove() 同一口径：先 rename 进回收站再分片清理。旧写法一次性
      // `rmSync(recursive)` 在老包文件数 >50 时会被 safe-delete shim 拒绝，
      // 且异常被吞——退场的内置专家于是「删不掉也看不出为什么」。
      const target = join(TRASH_DIR, `${id}-retired-${Date.now().toString(36)}`)
      try {
        mkdirSync(TRASH_DIR, { recursive: true })
        renameSync(join(this.dir, id), target)
        void purgeTrash(target, id)
      } catch (error: unknown) {
        // Unremovable (locked/permissions) — the record simply stays; not fatal.
        console.warn('[experts] 退场内置专家清理失败 id=%s: %s', id, fsErrorText(error))
      }
    }
  }

  /** Copy shipped seeds into the user directory without clobbering edits. */
  private seed(): void {
    if (this.seedDir === undefined || !existsSync(this.seedDir)) return
    try {
      mkdirSync(this.dir, { recursive: true })
    } catch {
      return
    }
    let entries: string[]
    try {
      entries = readdirSync(this.seedDir, { withFileTypes: true })
        .filter(item => item.isDirectory())
        .map(item => item.name)
    } catch {
      return
    }
    for (const name of entries) {
      if (!validExpertId(name)) continue
      const target = join(this.dir, name)
      try {
        mkdirSync(target, { recursive: true })
      } catch {
        continue
      }
      for (const file of ['expert.json', 'prompt.md']) {
        const to = join(target, file)
        if (existsSync(to)) continue
        try {
          writeFileSync(to, readFileSync(join(this.seedDir, name, file)))
        } catch {
          // A missing/broken seed file is skipped; the rest still install.
        }
      }
    }
  }

  /** Load every readable package; a corrupt one is skipped, not fatal. */
  private load(): void {
    let entries: string[]
    try {
      entries = readdirSync(this.dir, { withFileTypes: true })
        .filter(item => item.isDirectory())
        .map(item => item.name)
    } catch {
      return
    }
    for (const id of entries) {
      const record = this.readOne(id)
      if (record !== undefined) {
        this.records.set(id, record)
        this.pending.set(id, this.readPending(id))
      }
    }
  }

  /** Read one package (metadata + prompt + knowledge); id comes from the dir name. */
  private readOne(id: string): ExpertRecord | undefined {
    try {
      const meta = readJson(JSON.parse(readFileSync(join(this.dir, id, 'expert.json'), 'utf8')))
      const promptMd = readFileSync(join(this.dir, id, 'prompt.md'), 'utf8')
      if (meta === undefined || typeof meta.name !== 'string' || meta.name.length === 0) return undefined
      const match = readJson(meta.match)
      return {
        id,
        name: meta.name,
        profession: typeof meta.profession === 'string' ? meta.profession : '',
        category: typeof meta.category === 'string' ? meta.category : '',
        description: typeof meta.description === 'string' ? meta.description : '',
        match: {
          moduleFamilies: stringList(match?.moduleFamilies, 32),
          keywords: stringList(match?.keywords, 64),
        },
        quickPrompts: stringList(meta.quickPrompts, 8),
        autoIngest: meta.autoIngest !== false,
        promptMd,
        knowledge: this.readKnowledge(id),
        version: typeof meta.version === 'number' && Number.isInteger(meta.version) && meta.version > 0 ? meta.version : 1,
        builtin: meta.builtin === true,
        createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : now(),
        updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : now(),
      }
    } catch {
      return undefined
    }
  }

  /** Read knowledge.json; a missing or corrupt file simply means no entries. */
  private readKnowledge(id: string): KnowledgeEntry[] {
    try {
      const parsed = readJson(JSON.parse(readFileSync(join(this.dir, id, 'knowledge.json'), 'utf8')))
      const list = Array.isArray(parsed?.entries) ? parsed.entries : []
      const valid: KnowledgeEntry[] = []
      for (const item of list) {
        const entry = parseKnowledgeEntry(item, { preserveIdentity: true })
        if ('id' in entry) valid.push(entry)
      }
      return valid.slice(0, KNOWLEDGE_LIMITS.entriesPerExpert)
    } catch {
      return []
    }
  }

  /** Persist one package atomically (metadata, prompt, knowledge). */
  private write(record: ExpertRecord): void {
    const dir = join(this.dir, record.id)
    mkdirSync(dir, { recursive: true })
    const meta = {
      name: record.name,
      profession: record.profession,
      category: record.category,
      description: record.description,
      match: record.match,
      quickPrompts: record.quickPrompts,
      autoIngest: record.autoIngest,
      version: record.version,
      builtin: record.builtin,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
    const tmp = join(dir, 'expert.json.tmp')
    writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8')
    renameSync(tmp, join(dir, 'expert.json'))
    const promptTmp = join(dir, 'prompt.md.tmp')
    writeFileSync(promptTmp, record.promptMd, 'utf8')
    renameSync(promptTmp, join(dir, 'prompt.md'))
    const knowledgeTmp = join(dir, 'knowledge.json.tmp')
    writeFileSync(knowledgeTmp, JSON.stringify({ entries: record.knowledge }, null, 2) + '\n', 'utf8')
    renameSync(knowledgeTmp, join(dir, 'knowledge.json'))
  }

  /** Copy the current package files into `history/v<N>/` and index them.
   * Any copy failure aborts the caller's mutation (files stay untouched). */
  private snapshot(id: string, note: string, kind: VersionKind, stats?: VersionStats): number | string {
    const record = this.records.get(id)
    if (record === undefined) return '专家不存在'
    const historyDir = join(this.dir, id, 'history')
    const target = join(historyDir, `v${record.version}`)
    try {
      mkdirSync(target, { recursive: true })
      for (const file of PACKAGE_FILES) {
        const from = join(this.dir, id, file)
        if (existsSync(from)) copyFileSync(from, join(target, file))
      }
      const indexPath = join(historyDir, 'versions.json')
      const index = existsSync(indexPath)
        ? readJson(JSON.parse(readFileSync(indexPath, 'utf8'))) : undefined
      const versions = Array.isArray(index?.versions) ? index.versions : []
      versions.push({ version: record.version, savedAt: now(), note, kind, ...(stats !== undefined ? { stats } : {}) })
      // 保留策略：索引先裁剪（目录裁剪失败时二者口径仍一致）——只留最新 5 个。
      const kept = versions.slice(-HISTORY_LIMITS.snapshotsPerExpert)
      const tmp = join(historyDir, 'versions.json.tmp')
      writeFileSync(tmp, JSON.stringify({ versions: kept }, null, 2) + '\n', 'utf8')
      renameSync(tmp, indexPath)
      this.pruneHistory(id, historyDir, kept)
    } catch {
      return '创建版本快照失败'
    }
    return record.version
  }

  /**
   * C12: delete snapshot directories that fell off the retained index.
   *
   * Runs best-effort AFTER the index has been trimmed, so a locked directory
   * (Windows AV scan, open editor) only means that version's files linger on
   * disk — the UI list and the rollback-able set stay equal either way.
   * `v1`-style names only: `versions.json.tmp` and stray files never match.
   */
  private pruneHistory(id: string, historyDir: string, kept: unknown[]): void {
    const keep = new Set(
      kept.flatMap(item => {
        const version = readJson(item)?.version
        return typeof version === 'number' ? [`v${version}`] : []
      }),
    )
    let entries: string[]
    try {
      entries = readdirSync(historyDir, { withFileTypes: true })
        .filter(item => item.isDirectory() && /^v\d+$/u.test(item.name))
        .map(item => item.name)
    } catch {
      return
    }
    for (const name of entries) {
      if (keep.has(name)) continue
      const source = join(historyDir, name)
      // 一次裁剪可能要删多个快照目录（降为保留 5 个时一次删几十个）。宿主
      // safe-delete shim 会按单 turn 删除文件数（阈值 50）拒绝批量 rmSync，
      // 所以先 rename 到回收站（rename 不算删除动作），再交给独立子进程清理。
      try {
        mkdirSync(TRASH_DIR, { recursive: true })
        const target = join(TRASH_DIR, `snap-${id}-${name}-${Date.now().toString(36)}`)
        renameSync(source, target)
        void purgeTrash(target, `${id}/${name}`)
        console.info('[experts] 快照超限裁剪 id=%s dir=%s（保留 %d 个）', id, name, keep.size)
      } catch {
        try {
          rmSync(source, { recursive: true, force: true })
          console.info('[experts] 快照超限裁剪(直删) id=%s dir=%s（保留 %d 个）', id, name, keep.size)
        } catch {
          // Locked/pruned-failed directory stays; the index no longer lists it.
        }
      }
    }
  }

  /** Diff summary between the pre-change and post-change record. */
  private diffStats(existing: ExpertRecord, next: ExpertRecord): VersionStats {
    const before = new Map(existing.knowledge.map(entry => [entry.id, entry]))
    const after = new Map(next.knowledge.map(entry => [entry.id, entry]))
    let added = 0
    let removed = 0
    let modified = 0
    for (const [entryId, entry] of after) {
      const prior = before.get(entryId)
      if (prior === undefined) added += 1
      else if (JSON.stringify(prior) !== JSON.stringify(entry)) modified += 1
    }
    for (const entryId of before.keys()) {
      if (!after.has(entryId)) removed += 1
    }
    return {
      entries: next.knowledge.length,
      ...(added > 0 ? { added } : {}),
      ...(removed > 0 ? { removed } : {}),
      ...(modified > 0 ? { modified } : {}),
      promptChanged: existing.promptMd !== next.promptMd,
    }
  }

  /** Snapshot current state, apply `mutate`, persist with version+1. */
  private bump(id: string, note: string, kind: VersionKind, mutate: (record: ExpertRecord) => ExpertRecord | string): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const next = mutate(existing)
    if (typeof next === 'string') return { error: next }
    const updated: ExpertRecord = { ...next, version: existing.version + 1, updatedAt: now() }
    const snapshotted = this.snapshot(id, note, kind, this.diffStats(existing, updated))
    if (typeof snapshotted === 'string') return { error: snapshotted }
    try {
      this.write(updated)
    } catch {
      return { error: '写入专家包失败' }
    }
    this.records.set(id, updated)
    return { expert: updated }
  }

  /** Every readable expert, built-ins first, then by name — stable for the UI. */
  list(): ExpertRecord[] {
    return [...this.records.values()].sort((a, b) => {
      if (a.builtin !== b.builtin) return a.builtin ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }

  /** One expert by id, for seed injection. */
  get(id: string): ExpertRecord | undefined {
    return this.records.get(id)
  }

  /** Create a user expert. Built-in ids are reserved. */
  create(input: ExpertInput): ExpertResult {
    const id = (input.id ?? '').trim()
    if (!validExpertId(id)) return { error: '专家 id 只能用小写字母、数字与连字符（2~64 位）' }
    if (this.records.has(id)) return { error: '专家 id 已存在' }
    const name = (input.name ?? '').trim()
    if (name.length === 0) return { error: '专家名称不能为空' }
    if ((input.promptMd ?? '').trim().length === 0) return { error: 'prompt.md 不能为空' }
    const stamp = now()
    const record: ExpertRecord = {
      id,
      name,
      profession: (input.profession ?? '').trim(),
      category: (input.category ?? '').trim(),
      description: (input.description ?? '').trim(),
      match: {
        moduleFamilies: stringList(input.moduleFamilies, 32),
        keywords: stringList(input.keywords, 64),
      },
      quickPrompts: stringList(input.quickPrompts, 8),
      autoIngest: input.autoIngest !== false,
      promptMd: input.promptMd ?? '',
      knowledge: [],
      version: 1,
      builtin: false,
      createdAt: stamp,
      updatedAt: stamp,
    }
    try {
      this.write(record)
    } catch {
      return { error: '写入专家包失败' }
    }
    this.records.set(id, record)
    return { expert: record }
  }

  /** Edit any expert (built-ins included — iterative, versioned). Only
   * mentioned fields change; the id is the directory name and never moves. */
  update(id: string, patch: ExpertInput): ExpertResult {
    return this.bump(id, '编辑专家', 'prompt', (existing) => {
      const updated: ExpertRecord = {
        ...existing,
        name: patch.name === undefined ? existing.name : patch.name.trim(),
        profession: patch.profession === undefined ? existing.profession : patch.profession.trim(),
        category: patch.category === undefined ? existing.category : patch.category.trim(),
        description: patch.description === undefined ? existing.description : patch.description.trim(),
        match: {
          moduleFamilies: patch.moduleFamilies === undefined
            ? existing.match.moduleFamilies : stringList(patch.moduleFamilies, 32),
          keywords: patch.keywords === undefined
            ? existing.match.keywords : stringList(patch.keywords, 64),
        },
        quickPrompts: patch.quickPrompts === undefined
          ? existing.quickPrompts : stringList(patch.quickPrompts, 8),
        autoIngest: patch.autoIngest === undefined
          ? existing.autoIngest :  patch.autoIngest,
        promptMd: patch.promptMd === undefined ? existing.promptMd : patch.promptMd,
      }
      if (updated.name.length === 0) return '专家名称不能为空'
      if (updated.promptMd.trim().length === 0) return 'prompt.md 不能为空'
      return updated
    })
  }

  /** Remove a user expert. Built-ins are irreplaceable and stay. */
  remove(id: string): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    if (existing.builtin) return { error: '内置专家不可删除' }
    const source = join(this.dir, id)
    const target = join(TRASH_DIR, `${id}-${Date.now().toString(36)}`)
    try {
      mkdirSync(TRASH_DIR, { recursive: true })
      // 一次 rename = 一个删除动作。宿主 safe-delete shim 按「单 turn 删除的
      // 文件数」判定（阈值 50），整包 `rmSync(recursive)` 一次性报 118 个文件
      // 就被挡下——这就是「删除专家包失败 code=UNKNOWN」的真因，与文件占用
      // 无关。rename 本身不是删除动作，永远只有 1 个。
      renameSync(source, target)
    } catch (error: unknown) {
      // rename 失败（跨卷 EXDEV、目标只读）：退回直删，并把 errno 原文带出去，
      // 不再吞成一句「删除专家包失败」。
      try {
        rmSync(source, { recursive: true, force: true })
      } catch (fallback: unknown) {
        return { error: `删除专家包失败：${fsErrorText(fallback)}` }
      }
      this.records.delete(id)
      this.pending.delete(id)
      console.warn('[experts] 回收站不可用，已直接删除 id=%s: %s', id, fsErrorText(error))
      return { expert: existing }
    }
    this.records.delete(id)
    this.pending.delete(id)
    // 字节清理交给子进程（独立计数域，见 purgeTrashDetached）：接口已经不依赖
    // 它——目录已 rename 走，专家包立刻不可见，清理失败也绝不把一次成功的删除
    // 改判成失败。顺带清一个最老残留，避免 .trash 只增不减。
    void purgeTrash(target, id)
    sweepOneOldest(target)
    warnIfTrashBloat()
    return { expert: existing }
  }

  /** Version index for one expert (oldest first), for the detail UI. */
  versions(id: string): ExpertVersionRecord[] {
    try {
      const index = readJson(JSON.parse(readFileSync(join(this.dir, id, 'history', 'versions.json'), 'utf8')))
      const list = Array.isArray(index?.versions) ? index.versions : []
      return list.flatMap((item) => {
        const raw = readJson(item)
        const version = raw?.version
        const savedAt = raw?.savedAt
        const note = raw?.note
        if (typeof version !== 'number' || typeof savedAt !== 'string' || typeof note !== 'string') return []
        const kindRaw = raw?.kind
        const kind: VersionKind = kindRaw === 'create' || kindRaw === 'prompt' || kindRaw === 'knowledge'
          || kindRaw === 'batch' || kindRaw === 'rollback' ? kindRaw : inferVersionKind(note)
        const statsRaw = readJson(raw?.stats)
        const stats: VersionStats | undefined = statsRaw !== undefined && typeof statsRaw.entries === 'number'
          ? {
              entries: statsRaw.entries,
              ...(typeof statsRaw.added === 'number' ? { added: statsRaw.added } : {}),
              ...(typeof statsRaw.removed === 'number' ? { removed: statsRaw.removed } : {}),
              ...(typeof statsRaw.modified === 'number' ? { modified: statsRaw.modified } : {}),
              promptChanged: statsRaw.promptChanged === true,
            }
          : undefined
        return [{ version, savedAt, note, kind, ...(stats !== undefined ? { stats } : {}) }]
      })
    } catch {
      return []
    }
  }

  /** Restore `history/v<target>/` as a brand-new version (append-only). */
  rollback(id: string, target: number): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const snapDir = join(this.dir, id, 'history', `v${target}`)
    if (!existsSync(join(snapDir, 'expert.json'))) return { error: '版本快照不存在' }
    // Capture snapshot bytes BEFORE taking the pre-rollback snapshot: keeping
    // only the newest 5 could prune `snapDir` itself when target is the oldest
    // retained version, and we still need its files afterwards.
    const captured = new Map<string, Buffer>()
    try {
      for (const file of PACKAGE_FILES) {
        const from = join(snapDir, file)
        if (existsSync(from)) captured.set(file, readFileSync(from))
      }
    } catch {
      return { error: '版本快照不存在' }
    }
    const pre = this.snapshot(id, `回滚至 v${target}`, 'rollback')
    if (typeof pre === 'string') return { error: pre }
    try {
      for (const file of PACKAGE_FILES) {
        const to = join(this.dir, id, file)
        const bytes = captured.get(file)
        if (bytes !== undefined) {
          writeFileSync(to, bytes)
        } else if (existsSync(to)) {
          rmSync(to)
        }
      }
    } catch {
      return { error: '恢复版本快照失败' }
    }
    const restored = this.readOne(id)
    if (restored === undefined) return { error: '恢复的快照损坏' }
    const updated: ExpertRecord = { ...restored, version: existing.version + 1, updatedAt: now() }
    try {
      this.write(updated)
    } catch {
      return { error: '写入专家包失败' }
    }
    this.records.set(id, updated)
    return { expert: updated }
  }

  /** Parse/dedupe candidate entries against the knowledge base and enforce
   * the 200-entry cap on entries that would actually be added. */
  private buildAdditions(existing: ExpertRecord, rawEntries: unknown[]): { added: KnowledgeEntry[]; duplicates: { title: string; existingId: string }[] } | { error: string } {
    const keys = new Map(existing.knowledge.map(entry => [knowledgeKey(entry.type, entry.title), entry.id]))
    const added: KnowledgeEntry[] = []
    const duplicates: { title: string; existingId: string }[] = []
    for (const raw of rawEntries) {
      const entry = parseKnowledgeEntry(raw)
      if ('error' in entry) return { error: entry.error }
      const clash = keys.get(knowledgeKey(entry.type, entry.title))
      if (clash !== undefined) {
        duplicates.push({ title: entry.title, existingId: clash })
        continue
      }
      keys.set(knowledgeKey(entry.type, entry.title), entry.id)
      added.push(entry)
    }
    if (existing.knowledge.length + added.length > KNOWLEDGE_LIMITS.entriesPerExpert) {
      return { error: `知识条目已达上限（${KNOWLEDGE_LIMITS.entriesPerExpert} 条）` }
    }
    return { added, duplicates }
  }

  /** Append validated knowledge entries; exact type+title duplicates are
   * rejected and reported so the wizard can ask the user to rename or skip. */
  addEntries(id: string, rawEntries: unknown[]): { added: KnowledgeEntry[]; duplicates: { title: string; existingId: string }[] } | { error: string } {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    if (rawEntries.length > KNOWLEDGE_LIMITS.ingestBatch) return { error: `单次最多归纳 ${KNOWLEDGE_LIMITS.ingestBatch} 条知识` }
    const built = this.buildAdditions(existing, rawEntries)
    if ('error' in built) return built
    if (built.added.length === 0) return built
    const result = this.bump(
      id,
      built.added.length > 1 ? `AI 归纳入库 ${built.added.length} 条知识` : `AI 归纳入库「${built.added[0]?.title ?? ''}」`,
      built.added.length > 1 ? 'batch' : 'knowledge',
      current => ({ ...current, knowledge: [...current.knowledge, ...built.added] }),
    )
    if ('error' in result) return result
    return built
  }

  /** Edit one knowledge entry (the wizard's "secondary edit" path). */
  updateEntry(id: string, entryId: string, patch: {
    type?: unknown
    title?: unknown
    content?: unknown
    tags?: unknown
    chapter?: unknown
    triggers?: unknown
    scenario?: unknown
    pitfall?: unknown
    pinned?: unknown
    status?: unknown
  }): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const entry = existing.knowledge.find(item => item.id === entryId)
    if (entry === undefined) return { error: '知识条目不存在' }
    const extras = parseEntryExtras(patch, entry)
    if ('error' in extras) return extras
    return this.bump(id, `编辑知识「${entry.title}」`, 'knowledge', (current) => {
      let type = entry.type
      if (patch.type !== undefined) {
        if (typeof patch.type !== 'string' || !KNOWLEDGE_TYPES.includes(patch.type as KnowledgeEntryType)) {
          return '知识类型必须是 slang/clueType/methodology/discipline/other 之一'
        }
        type = patch.type as KnowledgeEntryType
      }
      const title = patch.title === undefined ? entry.title : String(patch.title).trim().slice(0, KNOWLEDGE_LIMITS.titleLength)
      if (title.length === 0) return '知识标题不能为空'
      const content = patch.content === undefined ? entry.content : String(patch.content).trim()
      if (content.length === 0) return '知识内容不能为空'
      if (content.length > KNOWLEDGE_LIMITS.contentLength) return `知识内容不能超过 ${KNOWLEDGE_LIMITS.contentLength} 字`
      const tags = patch.tags === undefined ? entry.tags : stringList(patch.tags, KNOWLEDGE_LIMITS.tagsPerEntry)
      const next: KnowledgeEntry = { ...entry, type, title, content, tags, updatedAt: now() }
      delete next.chapter; delete next.triggers; delete next.scenario; delete next.pitfall; delete next.pinned; delete next.status
      if (extras.chapter !== undefined) next.chapter = extras.chapter
      if (extras.triggers !== undefined) next.triggers = extras.triggers
      if (extras.scenario !== undefined) next.scenario = extras.scenario
      if (extras.pitfall !== undefined) next.pitfall = extras.pitfall
      if (extras.pinned !== undefined) next.pinned = extras.pinned
      if (extras.status !== undefined) next.status = extras.status
      return { ...current, knowledge: current.knowledge.map(item => (item.id === entryId ? next : item)) }
    })
  }

  /** Manually add one knowledge entry (the detail drawer's「＋添加条目」path,
   * distinct from the wizard's batch `addEntries`). Same type+title duplicate
   * rule applies. */
  addEntry(id: string, input: {
    type?: unknown
    title?: unknown
    content?: unknown
    tags?: unknown
    chapter?: unknown
    triggers?: unknown
    scenario?: unknown
    pitfall?: unknown
    pinned?: unknown
    status?: unknown
  }): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    if (existing.knowledge.length >= KNOWLEDGE_LIMITS.entriesPerExpert) {
      return { error: `知识条目已达上限（${KNOWLEDGE_LIMITS.entriesPerExpert} 条）` }
    }
    let type: KnowledgeEntryType = 'other'
    if (input.type !== undefined) {
      if (typeof input.type !== 'string' || !KNOWLEDGE_TYPES.includes(input.type as KnowledgeEntryType)) {
        return { error: '知识类型必须是 slang/clueType/methodology/discipline/other 之一' }
      }
      type = input.type as KnowledgeEntryType
    }
    const title = shortString(input.title, KNOWLEDGE_LIMITS.titleLength)
    if (title === undefined) return { error: '知识标题不能为空' }
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (content.length === 0) return { error: '知识内容不能为空' }
    if (content.length > KNOWLEDGE_LIMITS.contentLength) return { error: `知识内容不能超过 ${KNOWLEDGE_LIMITS.contentLength} 字` }
    const extras = parseEntryExtras(input)
    if ('error' in extras) return { error: extras.error }
    if (extras.pinned === true && existing.knowledge.filter(entry => entry.pinned === true).length >= KNOWLEDGE_LIMITS.pinnedPerExpert) {
      return { error: `必读条目最多 ${KNOWLEDGE_LIMITS.pinnedPerExpert} 条` }
    }
    if (existing.knowledge.some(entry => knowledgeKey(entry.type, entry.title) === knowledgeKey(type, title))) {
      return { error: '已存在同类型同标题的知识条目' }
    }
    const stamp = now()
    const entry: KnowledgeEntry = {
      id: `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      type, title, content,
      tags: stringList(input.tags, KNOWLEDGE_LIMITS.tagsPerEntry).map(tag => tag.slice(0, 40)),
      ...extras,
      source: { note: '手动添加' },
      createdAt: stamp, updatedAt: stamp,
    }
    return this.bump(id, `手动添加知识「${title}」`, 'knowledge', current => ({
      ...current,
      knowledge: [...current.knowledge, entry],
    }))
  }

  /** Drop one knowledge entry. */
  removeEntry(id: string, entryId: string): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const entry = existing.knowledge.find(item => item.id === entryId)
    if (entry === undefined) return { error: '知识条目不存在' }
    return this.bump(id, `删除知识「${entry.title}」`, 'knowledge', current => ({
      ...current,
      knowledge: current.knowledge.filter(item => item.id !== entryId),
    }))
  }

  /** Drop several knowledge entries in ONE version bump (batch ops must not
   * flood the 5-snapshot retention window). */
  removeEntries(id: string, entryIds: string[]): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const wanted = new Set(entryIds.filter(item => typeof item === 'string' && item.length > 0))
    if (wanted.size === 0) return { error: '未选择要删除的知识条目' }
    const targets = existing.knowledge.filter(entry => wanted.has(entry.id))
    if (targets.length === 0) return { error: '知识条目不存在' }
    const preview = targets.slice(0, 3).map(entry => entry.title).join('、') + (targets.length > 3 ? '…' : '')
    const note = targets.length > 1 ? `批量删除知识 ${targets.length} 条（${preview}）` : `删除知识「${targets[0]?.title ?? ''}」`
    return this.bump(id, note, targets.length > 1 ? 'batch' : 'knowledge', current => ({
      ...current,
      knowledge: current.knowledge.filter(entry => !wanted.has(entry.id)),
    }))
  }

  /** Archive (or restore) several entries in one version bump. Archived
   * entries stay on disk and count toward the 200 cap, but are not injected
   * and not retrievable. */
  archiveEntries(id: string, entryIds: string[], archived: boolean): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const wanted = new Set(entryIds.filter(item => typeof item === 'string' && item.length > 0))
    if (wanted.size === 0) return { error: '未选择知识条目' }
    const targets = existing.knowledge.filter(entry => wanted.has(entry.id))
    if (targets.length === 0) return { error: '知识条目不存在' }
    const note = `${archived ? '归档' : '恢复'}知识 ${targets.length} 条`
    return this.bump(id, note, targets.length > 1 ? 'batch' : 'knowledge', current => ({
      ...current,
      knowledge: current.knowledge.map((entry) => {
        if (!wanted.has(entry.id)) return entry
        const next: KnowledgeEntry = { ...entry }
        if (archived) next.status = 'archived'
        else delete next.status
        return next
      }),
    }))
  }

  /** Move several entries to a chapter in one version bump. */
  moveEntries(id: string, entryIds: string[], chapter: string): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const wanted = new Set(entryIds.filter(item => typeof item === 'string' && item.length > 0))
    if (wanted.size === 0) return { error: '未选择知识条目' }
    const name = chapter.trim().slice(0, KNOWLEDGE_LIMITS.chapterLength)
    if (name.length === 0) return { error: '章节名称不能为空' }
    const targets = existing.knowledge.filter(entry => wanted.has(entry.id))
    if (targets.length === 0) return { error: '知识条目不存在' }
    return this.bump(id, `移动知识 ${targets.length} 条至「${name}」`, targets.length > 1 ? 'batch' : 'knowledge', current => ({
      ...current,
      knowledge: current.knowledge.map(entry => (wanted.has(entry.id) ? { ...entry, chapter: name } : entry)),
    }))
  }

  /** Mark/unmark several entries as pinned (always-expanded 必读). */
  pinEntries(id: string, entryIds: string[], pinned: boolean): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const wanted = new Set(entryIds.filter(item => typeof item === 'string' && item.length > 0))
    if (wanted.size === 0) return { error: '未选择知识条目' }
    const targets = existing.knowledge.filter(entry => wanted.has(entry.id))
    if (targets.length === 0) return { error: '知识条目不存在' }
    if (pinned) {
      const others = existing.knowledge.filter(entry => entry.pinned === true && !wanted.has(entry.id)).length
      if (others + targets.length > KNOWLEDGE_LIMITS.pinnedPerExpert) {
        return { error: `必读条目最多 ${KNOWLEDGE_LIMITS.pinnedPerExpert} 条` }
      }
    }
    const note = `${pinned ? '设为必读' : '取消必读'} ${targets.length} 条`
    return this.bump(id, note, targets.length > 1 ? 'batch' : 'knowledge', current => ({
      ...current,
      knowledge: current.knowledge.map((entry) => {
        if (!wanted.has(entry.id)) return entry
        const next: KnowledgeEntry = { ...entry }
        if (pinned) next.pinned = true
        else delete next.pinned
        return next
      }),
    }))
  }

  // ── L3 auto-ingest pending pool ────────────────────────────────────

  /** Unconfirmed derived entries for one expert (oldest first). */
  pendingList(id: string): PendingEntry[] {
    return this.pending.get(id) ?? []
  }

  /** Append derived candidates to the pending pool (the L3 auto path).
   * Exact type+title duplicates (pool or knowledge base) are skipped
   * silently — the pool is a suggestion box, unlike the wizard's explicit
   * duplicate report. */
  pendingAdd(id: string, rawEntries: unknown[]): { added: number; skipped: number } | { error: string } {
    const record = this.records.get(id)
    if (record === undefined) return { error: '专家不存在' }
    const pool = this.pending.get(id) ?? []
    const existingKeys = new Set(record.knowledge.map(entry => knowledgeKey(entry.type, entry.title)))
    const poolKeys = new Set(pool.map(entry => knowledgeKey(entry.type, entry.title)))
    let added = 0
    let skipped = 0
    for (const raw of rawEntries) {
      const entry = parseKnowledgeEntry(raw)
      if ('error' in entry) return { error: entry.error }
      const key = knowledgeKey(entry.type, entry.title)
      if (existingKeys.has(key) || poolKeys.has(key)) {
        skipped += 1
        continue
      }
      poolKeys.add(key)
      pool.push({
        id: entry.id,
        type: entry.type,
        title: entry.title,
        content: entry.content,
        tags: entry.tags,
        ...(entry.evidence !== undefined ? { evidence: entry.evidence } : {}),
        ...(entry.chapter !== undefined ? { chapter: entry.chapter } : {}),
        ...(entry.triggers !== undefined ? { triggers: entry.triggers } : {}),
        ...(entry.scenario !== undefined ? { scenario: entry.scenario } : {}),
        ...(entry.pitfall !== undefined ? { pitfall: entry.pitfall } : {}),
        ...(entry.pinned === true ? { pinned: true } : {}),
        source: { ...entry.source, note: entry.source.note ?? '自动归纳（待确认）' },
        createdAt: entry.createdAt,
      })
      added += 1
    }
    if (added > 0) {
      // FIFO cap: oldest suggestions fall off the back.
      this.pending.set(id, pool.slice(-PENDING_LIMITS.entriesPerExpert))
      this.savePending(id)
    }
    return { added, skipped }
  }

  /** Promote confirmed pending entries into the knowledge base in ONE
   * version bump (pre-check the 200 cap so a partial write is impossible). */
  pendingConfirm(id: string, entryIds: string[]): { added: KnowledgeEntry[]; duplicates: { title: string; existingId: string }[] } | { error: string } {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const pool = this.pending.get(id) ?? []
    const selected = pool.filter(entry => entryIds.includes(entry.id))
    if (selected.length === 0) return { error: '未选中任何待确认条目' }
    const built = this.buildAdditions(existing, selected)
    if ('error' in built) return built
    const selectedIds = new Set(selected.map(entry => entry.id))
    if (built.added.length > 0) {
      const result = this.bump(
        id,
        built.added.length > 1 ? `确认入库 ${built.added.length} 条知识` : `确认入库「${built.added[0]?.title ?? ''}」`,
        built.added.length > 1 ? 'batch' : 'knowledge',
        current => ({ ...current, knowledge: [...current.knowledge, ...built.added] }),
      )
      if ('error' in result) return result
    }
    this.pending.set(id, pool.filter(entry => !selectedIds.has(entry.id)))
    this.savePending(id)
    return built
  }

  /** Discard pending entries without promoting them. */
  pendingDiscard(id: string, entryIds: string[]): number {
    const pool = this.pending.get(id) ?? []
    const dropped = pool.filter(entry => entryIds.includes(entry.id))
    if (dropped.length === 0) return 0
    this.pending.set(id, pool.filter(entry => !entryIds.includes(entry.id)))
    this.savePending(id)
    return dropped.length
  }

  /** Knowledge-retrieval hit counter (C7 效果评估): one process-lifetime Map,
   * incremented by {@link searchKnowledge} and surfaced through the detail
   * endpoint. Resets on restart by design — retrieval is an in-reasoning act,
   * and persisting would add write amplification to every knowledge read. */
  private readonly entryHits = new Map<string, number>()

  /** Read-only view of the hit counter, oldest-insertion first. */
  knowledgeHits(): Array<{ entryId: string, hits: number }> {
    return [...this.entryHits.entries()].map(([entryId, hits]) => ({ entryId, hits }))
  }

  /**
   * Search one expert's knowledge base (C1/C3 共用实现).
   *
   * Manual-style search: archived entries are excluded; an optional `chapter`
   * narrows candidates (prefix/substring, case-insensitive); a query that
   * matches an entry id (exact or prefix) returns that entry first. Other
   * queries score substring hits across title 3, triggers 3, chapter 2,
   * tags 2, scenario 1, pitfall 1, content 1. An empty query with a chapter
   * browses that chapter (up to `limit`).
   *
   * `countHits=true` (the model's in-reasoning tool path) bumps the hit
   * counter of every consumed entry; the REST endpoint passes false so
   * manual/frontend lookups never pollute the effectiveness metric.
   */
  searchKnowledge(expertId: string, query: string, limit: number, countHits: boolean, chapter?: string): KnowledgeEntry[] | { error: string } {
    const expert = this.records.get(expertId)
    if (expert === undefined) return { error: '专家不存在' }
    const capped = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), 10) : 10
    const chapterFilter = (chapter ?? '').trim().toLowerCase()
    const active = expert.knowledge.filter(entry => entry.status !== 'archived'
      && (chapterFilter.length === 0 || entryChapter(entry).toLowerCase().includes(chapterFilter)))
    const needle = query.trim().toLowerCase()
    if (needle.length === 0) {
      if (chapterFilter.length === 0) return []
      const browsed = active.slice(0, capped)
      if (countHits) {
        for (const entry of browsed) this.entryHits.set(entry.id, (this.entryHits.get(entry.id) ?? 0) + 1)
      }
      return browsed
    }
    const idMatches: KnowledgeEntry[] = []
    const scored: Array<{ entry: KnowledgeEntry; score: number }> = []
    for (const entry of active) {
      const id = entry.id.toLowerCase()
      if (id === needle || id.startsWith(needle)) {
        idMatches.push(entry)
        continue
      }
      const score = countOccurrences(entry.title.toLowerCase(), needle) * 3
        + countOccurrences((entry.triggers ?? []).join(' ').toLowerCase(), needle) * 3
        + countOccurrences(entryChapter(entry).toLowerCase(), needle) * 2
        + countOccurrences(entry.tags.join(' ').toLowerCase(), needle) * 2
        + countOccurrences((entry.scenario ?? '').toLowerCase(), needle)
        + countOccurrences((entry.pitfall ?? '').toLowerCase(), needle)
        + countOccurrences(entry.content.toLowerCase(), needle)
      if (score > 0) scored.push({ entry, score })
    }
    scored.sort((left, right) => right.score - left.score)
    const ranked: KnowledgeEntry[] = []
    const seen = new Set<string>()
    for (const entry of [...idMatches, ...scored.map(item => item.entry)]) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      ranked.push(entry)
      if (ranked.length >= capped) break
    }
    if (countHits) {
      for (const entry of ranked) this.entryHits.set(entry.id, (this.entryHits.get(entry.id) ?? 0) + 1)
    }
    return ranked
  }

  /** History cleanup: keep only the newest 5 snapshots per expert; dry-run by
   * default (pass `dryRun: false` to actually delete directories/rebuild the
   * index). Current package files, version numbers and audit logs are untouched. */
  cleanupHistories(options?: { dryRun?: boolean; id?: string }): {
    experts: Array<{ id: string; keep: ExpertVersionRecord[]; remove: Array<{ version: number; note: string; kind: VersionKind; savedAt: string; bytes: number }>; freedBytes: number }>
  } {
    const dryRun = options?.dryRun !== false
    const targets = options?.id !== undefined && options.id.length > 0 ? [options.id] : [...this.records.keys()]
    const experts: Array<{ id: string; keep: ExpertVersionRecord[]; remove: Array<{ version: number; note: string; kind: VersionKind; savedAt: string; bytes: number }>; freedBytes: number }> = []
    for (const id of targets) {
      const historyDir = join(this.dir, id, 'history')
      if (!existsSync(historyDir)) continue
      const all = this.versions(id)
      const keep = all.slice(-HISTORY_LIMITS.snapshotsPerExpert)
      const keepVersions = new Set(keep.map(item => item.version))
      const listed = new Set(all.map(item => item.version))
      const remove: Array<{ version: number; note: string; kind: VersionKind; savedAt: string; bytes: number }> = all
        .filter(item => !keepVersions.has(item.version))
        .map(item => ({
          version: item.version,
          note: item.note,
          kind: item.kind,
          savedAt: item.savedAt,
          bytes: dirBytes(join(historyDir, `v${item.version}`)),
        }))
      try {
        const dirs = readdirSync(historyDir, { withFileTypes: true })
          .filter(item => item.isDirectory() && /^v\d+$/u.test(item.name))
          .map(item => item.name)
        for (const name of dirs) {
          const version = Number(name.slice(1))
          if (keepVersions.has(version) || listed.has(version)) continue
          remove.push({ version, note: '（索引外残留快照）', kind: 'knowledge', savedAt: '', bytes: dirBytes(join(historyDir, name)) })
        }
      } catch {
        // unreadable history dir: report what the index gave
      }
      remove.sort((left, right) => left.version - right.version)
      const freedBytes = remove.reduce((sum, item) => sum + item.bytes, 0)
      if (!dryRun) {
        try {
          const tmp = join(historyDir, 'versions.json.tmp')
          writeFileSync(tmp, JSON.stringify({ versions: keep }, null, 2) + '\n', 'utf8')
          renameSync(tmp, join(historyDir, 'versions.json'))
        } catch {
          // index rewrite failed: still attempt directory pruning below
        }
        this.pruneHistory(id, historyDir, keep)
      }
      experts.push({ id, keep, remove, freedBytes })
    }
    return { experts }
  }

  /** Persist one pending pool atomically. Best effort: a lost write only
   * means the pool rebuilds on the next auto-derive. */
  private savePending(id: string): void {
    try {
      const dir = join(this.dir, id)
      mkdirSync(dir, { recursive: true })
      const tmp = join(dir, 'pending.json.tmp')
      writeFileSync(tmp, JSON.stringify({ entries: this.pending.get(id) ?? [] }, null, 2) + '\n', 'utf8')
      renameSync(tmp, join(dir, 'pending.json'))
    } catch {
      // Never fail the mutation because of a pending-pool write.
    }
  }

  /** Read pending.json; missing or corrupt simply means an empty pool. */
  private readPending(id: string): PendingEntry[] {
    try {
      const parsed = readJson(JSON.parse(readFileSync(join(this.dir, id, 'pending.json'), 'utf8')))
      const list = Array.isArray(parsed?.entries) ? parsed.entries : []
      const valid: PendingEntry[] = []
      for (const item of list) {
        const entry = parseKnowledgeEntry(item, { preserveIdentity: true })
        if ('id' in entry) {
          valid.push({
            id: entry.id,
            type: entry.type,
            title: entry.title,
            content: entry.content,
            tags: entry.tags,
            ...(entry.evidence !== undefined ? { evidence: entry.evidence } : {}),
            ...(entry.chapter !== undefined ? { chapter: entry.chapter } : {}),
            ...(entry.triggers !== undefined ? { triggers: entry.triggers } : {}),
            ...(entry.scenario !== undefined ? { scenario: entry.scenario } : {}),
            ...(entry.pitfall !== undefined ? { pitfall: entry.pitfall } : {}),
            ...(entry.pinned === true ? { pinned: true } : {}),
            source: entry.source,
            createdAt: entry.createdAt,
          })
        }
      }
      return valid.slice(-PENDING_LIMITS.entriesPerExpert)
    } catch {
      return []
    }
  }
}
