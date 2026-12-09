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
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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
  source: KnowledgeSource
  createdAt: string
  updatedAt: string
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

/** Result of a mutation: either the record, or a human-readable refusal. */
export type ExpertResult = { expert: ExpertRecord } | { error: string }

const USER_DIR = join(homedir(), '.dsh-bcp', 'experts')

/** Package files that participate in version snapshots. */
const PACKAGE_FILES = ['expert.json', 'prompt.md', 'knowledge.json'] as const

/** Hard caps that keep a knowledge base from ballooning the system prompt. */
export const KNOWLEDGE_LIMITS = {
  entriesPerExpert: 200,
  titleLength: 120,
  contentLength: 2000,
  tagsPerEntry: 16,
  ingestBatch: 8,
} as const

/** Pending-pool caps (L3 auto-ingest). Oldest entries fall off the back. */
export const PENDING_LIMITS = {
  entriesPerExpert: 50,
  confirmBatch: 8,
} as const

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

/** Validate one raw knowledge entry (from API or LLM output). */
export function parseKnowledgeEntry(value: unknown): KnowledgeEntry | { error: string } {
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
  const stamp = now()
  const evidence = shortString(raw.evidence, 120)
  return {
    id: `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    type: type as KnowledgeEntryType,
    title,
    content,
    tags: stringList(raw.tags, KNOWLEDGE_LIMITS.tagsPerEntry).map(tag => tag.slice(0, 40)),
    ...(evidence !== undefined ? { evidence } : {}),
    source,
    createdAt: stamp,
    updatedAt: stamp,
  }
}

/** Duplicate key so `黑话 + "6460"` and `黑话 + " 6460 "` collide. */
export function knowledgeKey(type: string, title: string): string {
  return `${type}::${title.trim().toLowerCase()}`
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
      try {
        rmSync(join(this.dir, id), { recursive: true, force: true })
      } catch {
        // Unremovable (locked/permissions) — the record simply stays; not fatal.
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
        const entry = parseKnowledgeEntry(item)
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
  private snapshot(id: string, note: string): number | string {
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
      versions.push({ version: record.version, savedAt: now(), note })
      const tmp = join(historyDir, 'versions.json.tmp')
      writeFileSync(tmp, JSON.stringify({ versions: versions.slice(-100) }, null, 2) + '\n', 'utf8')
      renameSync(tmp, indexPath)
    } catch {
      return '创建版本快照失败'
    }
    return record.version
  }

  /** Snapshot current state, apply `mutate`, persist with version+1. */
  private bump(id: string, note: string, mutate: (record: ExpertRecord) => ExpertRecord | string): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const snapshotted = this.snapshot(id, note)
    if (typeof snapshotted === 'string') return { error: snapshotted }
    const next = mutate(existing)
    if (typeof next === 'string') return { error: next }
    const updated: ExpertRecord = { ...next, version: existing.version + 1, updatedAt: now() }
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
    return this.bump(id, '编辑专家', (existing) => {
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
    try {
      rmSync(join(this.dir, id), { recursive: true, force: true })
    } catch {
      return { error: '删除专家包失败' }
    }
    this.records.delete(id)
    this.pending.delete(id)
    return { expert: existing }
  }

  /** Version index for one expert (oldest first), for the detail UI. */
  versions(id: string): { version: number; savedAt: string; note: string }[] {
    try {
      const index = readJson(JSON.parse(readFileSync(join(this.dir, id, 'history', 'versions.json'), 'utf8')))
      const list = Array.isArray(index?.versions) ? index.versions : []
      return list.flatMap((item) => {
        const version = readJson(item)?.version
        const savedAt = readJson(item)?.savedAt
        const note = readJson(item)?.note
        return typeof version === 'number' && typeof savedAt === 'string' && typeof note === 'string'
          ? [{ version, savedAt, note }]
          : []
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
    const pre = this.snapshot(id, `回滚前快照（回滚到 v${target}）`)
    if (typeof pre === 'string') return { error: pre }
    try {
      for (const file of PACKAGE_FILES) {
        const from = join(snapDir, file)
        const to = join(this.dir, id, file)
        if (existsSync(from)) {
          copyFileSync(from, to)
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

  /** Append validated knowledge entries; exact type+title duplicates are
   * rejected and reported so the wizard can ask the user to rename or skip. */
  addEntries(id: string, rawEntries: unknown[]): { added: KnowledgeEntry[]; duplicates: { title: string; existingId: string }[] } | { error: string } {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    if (rawEntries.length > KNOWLEDGE_LIMITS.ingestBatch) return { error: `单次最多归纳 ${KNOWLEDGE_LIMITS.ingestBatch} 条知识` }
    if (existing.knowledge.length + rawEntries.length > KNOWLEDGE_LIMITS.entriesPerExpert) {
      return { error: `知识条目已达上限（${KNOWLEDGE_LIMITS.entriesPerExpert} 条）` }
    }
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
    if (added.length === 0) return { added, duplicates }
    const result = this.bump(id, `AI 归纳入库 ${added.length} 条知识`, current => ({
      ...current,
      knowledge: [...current.knowledge, ...added],
    }))
    if ('error' in result) return result
    return { added, duplicates }
  }

  /** Edit one knowledge entry (the wizard's "secondary edit" path). */
  updateEntry(id: string, entryId: string, patch: {
    type?: unknown
    title?: unknown
    content?: unknown
    tags?: unknown
  }): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    const entry = existing.knowledge.find(item => item.id === entryId)
    if (entry === undefined) return { error: '知识条目不存在' }
    return this.bump(id, `编辑知识「${entry.title}」`, (current) => {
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
      const updated: KnowledgeEntry = { ...entry, type, title, content, tags, updatedAt: now() }
      return { ...current, knowledge: current.knowledge.map(item => (item.id === entryId ? updated : item)) }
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
    if (existing.knowledge.some(entry => knowledgeKey(entry.type, entry.title) === knowledgeKey(type, title))) {
      return { error: '已存在同类型同标题的知识条目' }
    }
    const stamp = now()
    const entry: KnowledgeEntry = {
      id: `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      type, title, content,
      tags: stringList(input.tags, KNOWLEDGE_LIMITS.tagsPerEntry).map(tag => tag.slice(0, 40)),
      source: { note: '手动添加' },
      createdAt: stamp, updatedAt: stamp,
    }
    return this.bump(id, `手动添加知识「${title}」`, current => ({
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
    return this.bump(id, `删除知识「${entry.title}」`, current => ({
      ...current,
      knowledge: current.knowledge.filter(item => item.id !== entryId),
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

  /** Promote confirmed pending entries into the knowledge base. Batched in
   * groups of 8 so each group rides the wizard's snapshot/version path. */
  pendingConfirm(id: string, entryIds: string[]): { added: KnowledgeEntry[]; duplicates: { title: string; existingId: string }[] } | { error: string } {
    const pool = this.pending.get(id) ?? []
    const selected = pool.filter(entry => entryIds.includes(entry.id))
    if (selected.length === 0) return { error: '未选中任何待确认条目' }
    const added: KnowledgeEntry[] = []
    const duplicates: { title: string; existingId: string }[] = []
    for (let i = 0; i < selected.length; i += KNOWLEDGE_LIMITS.ingestBatch) {
      const batch = selected.slice(i, i + KNOWLEDGE_LIMITS.ingestBatch)
      const result = this.addEntries(id, batch)
      if ('error' in result) return result
      added.push(...result.added)
      duplicates.push(...result.duplicates)
    }
    const selectedIds = new Set(selected.map(entry => entry.id))
    this.pending.set(id, pool.filter(entry => !selectedIds.has(entry.id)))
    this.savePending(id)
    return { added, duplicates }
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
        const entry = parseKnowledgeEntry(item)
        if ('id' in entry) {
          valid.push({
            id: entry.id,
            type: entry.type,
            title: entry.title,
            content: entry.content,
            tags: entry.tags,
            ...(entry.evidence !== undefined ? { evidence: entry.evidence } : {}),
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
