/**
 * Expert packages for the case-analysis Agent.
 *
 * One expert is a directory under `<homedir>/.dsh-bcp/experts/<id>/` holding
 * `expert.json` (declarative metadata) and `prompt.md` (the prompt itself —
 * the whole "intelligence", mirroring WorkBuddy's plugin-package model). The
 * six built-in seeds ship in `assets/experts/` and are copied on first run;
 * an existing directory is never overwritten, so admin-customised files
 * survive redeploys exactly like the ASR model directory does.
 *
 * Design decisions:
 * - Read is open to every signed-in seat; writes are admin-gated in routes.ts,
 *   so an ordinary analyst can pick an expert but cannot change its prompt.
 * - Built-ins are immutable: update/delete are refused. A user who wants a
 *   variant must create a new expert (the WorkBuddy "create your own" path).
 * - Damage is isolated: a corrupt expert.json is skipped, not fatal to the
 *   whole list — one bad hand-edited package must not hide the other five.
 * @module @deepseek-ai/dsh-bcp-data-service/experts
 */

import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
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

/** Complete expert record as stored in `expert.json`. */
export interface ExpertRecord {
  id: string
  name: string
  profession: string
  description: string
  match: ExpertMatch
  /** Three quick directions shown under the composer once this expert is bound. */
  quickPrompts: string[]
  /** The full prompt markdown, read by the client and injected into analysisSeed. */
  promptMd: string
  /** True for the six shipped seeds; immutable through the API. */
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
  description?: string
  moduleFamilies?: string[]
  keywords?: string[]
  quickPrompts?: string[]
  /** Required on create; optional on update. */
  promptMd?: string
}

/** Result of a mutation: either the record, or a human-readable refusal. */
export type ExpertResult = { expert: ExpertRecord } | { error: string }

const USER_DIR = join(homedir(), '.dsh-bcp', 'experts')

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

  constructor(seedDir?: string) {
    this.dir = USER_DIR
    this.seedDir = seedDir
    this.seed()
    this.load()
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
      if (record !== undefined) this.records.set(id, record)
    }
  }

  /** Read one package; id comes from the directory name, not the JSON. */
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
        description: typeof meta.description === 'string' ? meta.description : '',
        match: {
          moduleFamilies: stringList(match?.moduleFamilies, 32),
          keywords: stringList(match?.keywords, 64),
        },
        quickPrompts: stringList(meta.quickPrompts, 3),
        promptMd,
        builtin: meta.builtin === true,
        createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : now(),
        updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : now(),
      }
    } catch {
      return undefined
    }
  }

  /** Persist one package atomically (metadata then prompt). */
  private write(record: ExpertRecord): void {
    const dir = join(this.dir, record.id)
    mkdirSync(dir, { recursive: true })
    const meta = {
      name: record.name,
      profession: record.profession,
      description: record.description,
      match: record.match,
      quickPrompts: record.quickPrompts,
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
      description: (input.description ?? '').trim(),
      match: {
        moduleFamilies: stringList(input.moduleFamilies, 32),
        keywords: stringList(input.keywords, 64),
      },
      quickPrompts: stringList(input.quickPrompts, 3),
      promptMd: input.promptMd ?? '',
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

  /** Edit a user expert. Built-ins are immutable; only mentioned fields change. */
  update(id: string, patch: ExpertInput): ExpertResult {
    const existing = this.records.get(id)
    if (existing === undefined) return { error: '专家不存在' }
    if (existing.builtin) return { error: '内置专家不可修改' }
    const updated: ExpertRecord = {
      ...existing,
      name: patch.name === undefined ? existing.name : patch.name.trim(),
      profession: patch.profession === undefined ? existing.profession : patch.profession.trim(),
      description: patch.description === undefined ? existing.description : patch.description.trim(),
      match: {
        moduleFamilies: patch.moduleFamilies === undefined
          ? existing.match.moduleFamilies : stringList(patch.moduleFamilies, 32),
        keywords: patch.keywords === undefined
          ? existing.match.keywords : stringList(patch.keywords, 64),
      },
      quickPrompts: patch.quickPrompts === undefined
        ? existing.quickPrompts : stringList(patch.quickPrompts, 3),
      promptMd: patch.promptMd === undefined ? existing.promptMd : patch.promptMd,
      updatedAt: now(),
    }
    if (updated.name.length === 0) return { error: '专家名称不能为空' }
    if (updated.promptMd.trim().length === 0) return { error: 'prompt.md 不能为空' }
    try {
      this.write(updated)
    } catch {
      return { error: '写入专家包失败' }
    }
    this.records.set(id, updated)
    return { expert: updated }
  }

  /** Remove a user expert. Built-ins are immutable; directory is deleted. */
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
    return { expert: existing }
  }
}
