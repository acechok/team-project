/**
 * Admin-owned model profiles for the AI-analysis engine: one json document
 * beside the users store, edited only through admin-guarded routes, read by
 * the engine launcher when it (re)spawns the Python bridge.
 *
 * Design decisions worth restating:
 * - Ordinary users never see a key. They may only *select* one enabled
 *   profile; the selection rides the analysis request, not the user record.
 * - The API key is written back masked on every read (`sk-…abcd`); the
 *   cleartext exists only in this file on disk and in memory.
 * - Changing the profiles does not restart the bridge by itself: the next
 *   `startAnalysis` picks up the selected profile's env override.
 * @module @deepseek-ai/dsh-bcp-data-service/model-config
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** One named model endpoint the admin configured. */
export interface ModelProfile {
  id: string
  /** Display name, e.g. `内网 DeepSeek V4`. */
  name: string
  /** Base URL, e.g. `https://llm.intranet/v1`. */
  base_url: string
  /** API key; serialized masked — see {@link ModelProfileView}. */
  api_key: string
  /** Model id to send, e.g. `deepseek-v4-flash`. */
  model: string
  /** Sampling temperature; `undefined` = the engine's default (0.3). */
  temperature?: number
  /**
   * Output cap in tokens. Engine side this is the per-request `max_tokens`
   * ceiling (the client shrinks it to fit the context window); session side
   * it mirrors into the route's `defaultMaxTokens`. `undefined` = engine
   * default (131072) / session default (32768).
   */
  max_tokens?: number
  /** Context window in tokens; `undefined` = the engine's default (1000000). */
  context_length?: number
  /** Per-request timeout in seconds; `undefined` = the engine's default (900). */
  timeout?: number
  /**
   * What the endpoint is for. `undefined`/`'analysis'` = the研判分析模型
   * (engine batch runs + selectable by ordinary users); `'vision'` = the
   * media vision model the picture/video description queue calls
   * (`BCP_VISION_*` env). Stored only when `'vision'` so old documents and
   * hand-edited files keep meaning "analysis".
   */
  role?: 'analysis' | 'vision'
  /** Whether ordinary users may select this profile. */
  enabled: boolean
  created_at: string
  updated_at: string
}

/** One profile as the API returns it: key masked to its tail. */
export type ModelProfileView = Omit<ModelProfile, 'api_key'> & {
  /** Masked key, e.g. `sk-…9f2a`; empty when none is set. */
  api_key_masked: string
}

/** Persisted document shape. */
interface ModelConfigDoc {
  profiles: ModelProfile[]
  /** Profile users get when the request names none; `undefined` = no LLM. */
  default_id?: string
}

/** The store: whole-document rewrites, in-memory map, crash-safe rename. */
export class ModelConfigStore {
  private readonly path: string
  private profiles = new Map<string, ModelProfile>()
  private defaultId = ''

  constructor(workDir: string) {
    this.path = join(workDir, 'model_config.json')
    this.load()
  }

  /** Read the document; any damage degrades to an empty store. */
  private load(): void {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const doc = parsed as Record<string, unknown>
    if (Array.isArray(doc.profiles)) {
      for (const item of doc.profiles) {
        const record = parseProfile(item)
        if (record !== undefined) this.profiles.set(record.id, record)
      }
    }
    if (typeof doc.default_id === 'string' && this.profiles.has(doc.default_id)) {
      this.defaultId = doc.default_id
    } else {
      // Fall back to the first enabled analysis profile so a hand-edited file
      // still works. Vision profiles are never the analysis default.
      this.defaultId = [...this.profiles.values()].find(isAnalysis)?.id ?? ''
    }
  }

  /** Persist atomically; a failure keeps the memory copy serving. */
  private persist(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const doc: ModelConfigDoc = {
        profiles: [...this.profiles.values()],
        ...(this.defaultId.length > 0 ? { default_id: this.defaultId } : {}),
      }
      const temp = `${this.path}.tmp`
      writeFileSync(temp, JSON.stringify(doc, null, 2), 'utf8')
      renameSync(temp, this.path)
    } catch {
      // Best effort.
    }
  }

  /** Every profile, admin eyes only (keys still masked). */
  list(): ModelProfileView[] {
    return [...this.profiles.values()]
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map(viewOf)
  }

  /**
   * Every profile with cleartext keys, for in-process consumers only (the
   * session-model mirror stores keys into the credentials store). Never send
   * these over HTTP — the wire view is {@link list}.
   */
  listRaw(): ModelProfile[] {
    return [...this.profiles.values()]
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

  /** The profiles ordinary users may pick (no keys at all; vision excluded). */
  listSelectable(): { id: string, name: string, model: string }[] {
    return [...this.profiles.values()]
      .filter(isAnalysis)
      .filter((p) => p.enabled)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((p) => ({ id: p.id, name: p.name, model: p.model }))
  }

  /**
   * The enabled vision profile the media description queue should call.
   * First by creation time wins when the admin configured several; the
   * engine env falls back to `BCP_VISION_*`/`LLM_*` when this is undefined.
   */
  visionProfile(): ModelProfile | undefined {
    return [...this.profiles.values()]
      .filter((p) => p.role === 'vision' && p.enabled)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  }

  /** The profile a request should use: named override → default → none. */
  resolve(profileId?: string): ModelProfile | undefined {
    if (profileId !== undefined && profileId.length > 0) {
      const named = this.profiles.get(profileId)
      if (named !== undefined && named.enabled) return named
    }
    if (this.defaultId.length > 0) return this.profiles.get(this.defaultId)
    return [...this.profiles.values()].find((p) => p.enabled)
  }

  /** Current default id (may be empty = engine falls back to engineEnv). */
  get defaultProfileId(): string {
    return this.defaultId
  }

  /** Create one profile from validated admin input. */
  create(input: ProfileInput): { profile: ModelProfileView } | { error: string } {
    const check = validateInput(input)
    if (check !== undefined) return { error: check }
    const now = new Date().toISOString()
    const record: ModelProfile = {
      id: `mp_${randomUUID()}`,
      name: input.name.trim(),
      base_url: input.baseUrl.trim().replace(/\/+$/u, ''),
      api_key: input.apiKey.trim(),
      model: input.model.trim(),
      ...input.temperature === undefined ? {} : { temperature: input.temperature },
      ...input.maxTokens === undefined ? {} : { max_tokens: input.maxTokens },
      ...input.contextLength === undefined ? {} : { context_length: input.contextLength },
      ...input.timeout === undefined ? {} : { timeout: input.timeout },
      ...input.role === 'vision' ? { role: 'vision' as const } : {},
      enabled: input.enabled !== false,
      created_at: now,
      updated_at: now,
    }
    this.profiles.set(record.id, record)
    // Only analysis profiles auto-become the default: the vision model is not
    // a chat/analysis candidate and must never ride a request's profile hint.
    if (this.defaultId.length === 0 && record.enabled && record.role !== 'vision') {
      this.defaultId = record.id
    }
    this.persist()
    return { profile: viewOf(record) }
  }

  /** Update one profile; absent fields keep their value. */
  update(profileId: string, input: Partial<ProfileInput> & { enabled?: boolean }):
    { profile: ModelProfileView } | { error: string } {
    const record = this.profiles.get(profileId)
    if (record === undefined) return { error: '模型配置不存在' }
    // Role: present → switch; a non-empty value that is neither kind is a
    // typo, refuse it rather than silently storing garbage.
    if (input.role !== undefined && input.role !== '' &&
        input.role !== 'analysis' && input.role !== 'vision') {
      return { error: '用途只能是 analysis（研判分析）或 vision（视觉识别）' }
    }
    // Tuning fields never enter `next` (they are not required fields); they
    // are applied straight onto the record after the required-field check.
    const next: ProfileInput = {
      name: input.name ?? record.name,
      baseUrl: input.baseUrl ?? record.base_url,
      apiKey: input.apiKey ?? record.api_key,
      model: input.model ?? record.model,
      enabled: input.enabled ?? record.enabled,
    }
    const check = validateInput(next)
    if (check !== undefined) return { error: check }
    record.name = next.name.trim()
    record.base_url = next.baseUrl.trim().replace(/\/+$/u, '')
    // An empty apiKey on update means "keep the stored one" (masked round trip).
    if (input.apiKey !== undefined && input.apiKey.trim().length > 0) record.api_key = input.apiKey.trim()
    record.model = next.model.trim()
    // Tuning fields: present → set; explicitly null/blank → clear back to the
    // engine default; absent → keep.
    applyTuning(record, input)
    record.enabled = next.enabled !== false
    // Role switch: '' / 'analysis' clears back to analysis (the stored shape
    // omits the field); 'vision' marks it as the media vision endpoint.
    if (input.role !== undefined) {
      const mutable = record as unknown as Record<string, unknown>
      if (input.role === 'vision') mutable['role'] = 'vision'
      else Reflect.deleteProperty(mutable, 'role')
    }
    // A profile that just became vision (or got disabled) can no longer be
    // the analysis default — hand the pointer to another enabled analysis
    // profile so ordinary users never land on a vision endpoint.
    if ((record.role === 'vision' || record.enabled === false) && this.defaultId === record.id) {
      this.defaultId = [...this.profiles.values()].find((p) => isAnalysis(p) && p.enabled && p.id !== record.id)?.id ?? ''
    }
    record.updated_at = new Date().toISOString()
    this.persist()
    return { profile: viewOf(record) }
  }

  /** Remove one profile; clears the default pointer when it pointed here. */
  remove(profileId: string): { ok: true } | { error: string } {
    if (this.profiles.get(profileId) === undefined) return { error: '模型配置不存在' }
    this.profiles.delete(profileId)
    if (this.defaultId === profileId) {
      this.defaultId = [...this.profiles.values()].find((p) => isAnalysis(p) && p.enabled)?.id ?? ''
    }
    this.persist()
    return { ok: true }
  }

  /** Set the default profile. */
  setDefault(profileId: string): { ok: true } | { error: string } {
    const record = this.profiles.get(profileId)
    if (record === undefined) return { error: '模型配置不存在' }
    if (!record.enabled) return { error: '不能把未启用的配置设为默认' }
    this.defaultId = profileId
    this.persist()
    return { ok: true }
  }
}

/** Fields one create/update carries (camelCase wire, snake storage). */
export interface ProfileInput {
  name: string
  baseUrl: string
  apiKey: string
  model: string
  /** Optional tuning; `undefined` keeps the engine default. */
  temperature?: number
  maxTokens?: number
  contextLength?: number
  timeout?: number
  /** `'vision'` marks the media vision endpoint; absent/`'analysis'` = analysis. */
  role?: string
  enabled?: boolean
}

/** Numeric bounds for the optional tuning fields. */
const TUNING_LIMITS = {
  temperature: { min: 0, max: 2 },
  maxTokens: { min: 256, max: 1_000_000 },
  contextLength: { min: 1024, max: 10_000_000 },
  timeout: { min: 10, max: 3600 },
} as const

/** Validate one optional number; returns '' when absent, the error text when invalid. */
function checkNumber(value: unknown, key: keyof typeof TUNING_LIMITS): string {
  if (value === undefined) return ''
  const { min, max } = TUNING_LIMITS[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${key} 必须是数字`
  // Temperature steps in tenths; the token counts must be whole numbers.
  if (key !== 'temperature' && !Number.isInteger(value)) return `${key} 必须是整数`
  if (value < min || value > max) return `${key} 需在 ${min} ~ ${max} 之间`
  return ''
}

/**
 * Extract the optional tuning fields from raw admin input. Blank string
 * means "back to the engine default" and clears the stored value; a number
 * must land inside its bounds.
 */
export function parseTuning(input: Record<string, unknown>):
  { temperature?: number, maxTokens?: number, contextLength?: number, timeout?: number } | { error: string } {
  const out: { temperature?: number, maxTokens?: number, contextLength?: number, timeout?: number } = {}
  const wireToKey: Record<string, keyof typeof TUNING_LIMITS> = {
    temperature: 'temperature',
    maxTokens: 'maxTokens',
    contextLength: 'contextLength',
    timeout: 'timeout',
  }
  for (const [wire, key] of Object.entries(wireToKey)) {
    const raw = input[wire]
    if (raw === undefined || raw === null || raw === '') continue
    const value = typeof raw === 'string' ? Number(raw) : raw
    if (typeof value !== 'number' || !Number.isFinite(value)) return { error: `${wire} 必须是数字` }
    const boundError = checkNumber(value, key)
    if (boundError !== '') return { error: boundError }
    out[key] = value
  }
  return out
}

/** Validate one profile input; `undefined` means acceptable. */
function validateInput(input: ProfileInput): string | undefined {
  if (typeof input.name !== 'string' || input.name.trim().length === 0) return '配置名称不能为空'
  if (input.name.trim().length > 60) return '配置名称过长'
  if (typeof input.baseUrl !== 'string' || !/^https?:\/\//iu.test(input.baseUrl.trim())) {
    return 'API 地址需以 http(s):// 开头'
  }
  if (typeof input.model !== 'string' || input.model.trim().length === 0) return '模型名不能为空'
  if (input.model.trim().length > 120) return '模型名过长'
  if (typeof input.apiKey !== 'string' || input.apiKey.trim().length > 4096) return 'API Key 格式不正确'
  for (const key of ['temperature', 'maxTokens', 'contextLength', 'timeout'] as const) {
    const value = input[key]
    if (value === undefined) continue
    const boundError = checkNumber(value, key)
    if (boundError !== '') return boundError
  }
  return undefined
}

/** Apply optional tuning fields onto a record; blank/null clears to the engine default. */
function applyTuning(record: ModelProfile, input: Partial<ProfileInput> & { enabled?: boolean }): void {
  const mutable = record as unknown as Record<string, unknown>
  const pairs: Array<{ wire: 'temperature' | 'maxTokens' | 'contextLength' | 'timeout', store: 'temperature' | 'max_tokens' | 'context_length' | 'timeout' }> = [
    { wire: 'temperature', store: 'temperature' },
    { wire: 'maxTokens', store: 'max_tokens' },
    { wire: 'contextLength', store: 'context_length' },
    { wire: 'timeout', store: 'timeout' },
  ]
  for (const { wire, store } of pairs) {
    const raw = (input as Record<string, unknown>)[wire]
    if (raw === undefined) continue
    if (raw === null || raw === '') {
      Reflect.deleteProperty(mutable, store)
      continue
    }
    const value = typeof raw === 'string' ? Number(raw) : raw
    if (typeof value === 'number' && Number.isFinite(value)) {
      mutable[store] = value
    }
  }
}

/** Analysis candidate = anything not explicitly marked vision. */
function isAnalysis(p: ModelProfile): boolean {
  return p.role !== 'vision'
}

/** Mask a key for display: keep the last four chars at most. */
function maskKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length === 0) return ''
  if (trimmed.length <= 8) return `…${trimmed.slice(-2)}`
  return `…${trimmed.slice(-4)}`
}

/** Storage record → wire view with the masked key. */
function viewOf(record: ModelProfile): ModelProfileView {
  const { api_key: _key, ...rest } = record
  return { ...rest, api_key_masked: maskKey(record.api_key) }
}

/** Narrow one parsed json value into a profile record. */
function parseProfile(item: unknown): ModelProfile | undefined {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
  const doc = item as Record<string, unknown>
  const id = typeof doc.id === 'string' ? doc.id : ''
  const baseUrl = typeof doc.base_url === 'string' ? doc.base_url : ''
  const model = typeof doc.model === 'string' ? doc.model : ''
  if (id.length === 0 || baseUrl.length === 0 || model.length === 0) return undefined
  const numberField = (key: string): number | undefined => {
    const value = doc[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }
  const temperature = numberField('temperature')
  const maxTokens = numberField('max_tokens')
  const contextLength = numberField('context_length')
  const timeout = numberField('timeout')
  return {
    id,
    name: typeof doc.name === 'string' ? doc.name : model,
    base_url: baseUrl,
    api_key: typeof doc.api_key === 'string' ? doc.api_key : '',
    model,
    ...(temperature === undefined ? {} : { temperature }),
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(contextLength === undefined ? {} : { context_length: contextLength }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(doc.role === 'vision' ? { role: 'vision' as const } : {}),
    enabled: doc.enabled !== false,
    created_at: typeof doc.created_at === 'string' ? doc.created_at : new Date(0).toISOString(),
    updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : new Date(0).toISOString(),
  }
}
