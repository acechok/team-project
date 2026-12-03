/**
 * Case registry: the Host-owned container that files parsed evidence tasks
 * under an investigation. The engine has no notion of a case — a case is a
 * JSON document beside the task databases that names the task ids it owns, so
 * opening or deleting a case never touches parsed evidence.
 *
 * One document per case under `<workdir>/cases/<case_id>.json` keeps the store
 * crash-safe without a migration: the directory is the index, a missing file
 * is a deleted case, and a restart re-reads whatever survived.
 * @module @deepseek-ai/dsh-bcp-data-service/cases
 */

import {
  mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type {
  BcpErrorCode, CaseCreateRequest, CaseRecord, CaseStatus, CaseUpdateRequest,
} from './types.ts'

/** Case-number prefix; a case opened without one gets `DZWZ-<year>-<seq>`. */
const CASE_NO_PREFIX = 'DZWZ'
/** Longest accepted free-text fields, so one document stays small. */
const MAX_NAME = 120
const MAX_TEXT = 512
const MAX_DESCRIPTION = 4000

/** A failure the caller can act on, carrying the code the HTTP layer maps. */
export class CaseError extends Error {
  readonly code: BcpErrorCode

  /**
   * @param code - stable error code.
   * @param message - message shown to the caller.
   */
  constructor(code: BcpErrorCode, message: string) {
    super(message)
    this.name = 'CaseError'
    this.code = code
  }
}

/** Trim, bound, and default one optional text field. */
function text(value: unknown, fallback = '', limit = MAX_TEXT): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed
}

/** Local date stamp for the human-facing case number. */
function yearOf(iso: string): string {
  return iso.slice(0, 4)
}

/** `case_` + monotonic time + entropy: stable, sortable, never reused. */
function newCaseId(): string {
  const stamp = Date.now().toString(36)
  const noise = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
  return `case_${stamp}${noise}`
}

/** One parsed case document, or undefined when the file is not a case. */
function parseCase(raw: string): CaseRecord | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const doc = parsed as Record<string, unknown>
  const caseId = typeof doc['case_id'] === 'string' ? doc['case_id'] : ''
  const name = typeof doc['name'] === 'string' ? doc['name'] : ''
  if (caseId.length === 0 || name.length === 0) return undefined
  const createdAt = typeof doc['created_at'] === 'string' ? doc['created_at'] : new Date(0).toISOString()
  const status = doc['status'] === 'closed' || doc['status'] === 'archived' ? doc['status'] : 'open'
  const taskIds = Array.isArray(doc['task_ids'])
    ? (doc['task_ids'] as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  return {
    case_id: caseId,
    name,
    case_no: text(doc['case_no']),
    case_type: text(doc['case_type']),
    investigator: text(doc['investigator']),
    save_path: text(doc['save_path']),
    description: text(doc['description'], '', MAX_DESCRIPTION),
    status,
    created_at: createdAt,
    updated_at: typeof doc['updated_at'] === 'string' ? doc['updated_at'] : createdAt,
    task_ids: [...new Set(taskIds)],
    // Legacy documents predate the account system: absent stays absent, and
    // the ownership filter reads that as "unclaimed" (admin-visible only).
    ...(typeof doc['owner_id'] === 'string' && doc['owner_id'].length > 0
      ? { owner_id: doc['owner_id'] }
      : {}),
  }
}

/** Case documents on disk, loaded once at startup and kept in memory. */
export class CaseStore {
  private readonly dir: string
  private readonly records = new Map<string, CaseRecord>()

  /**
   * @param workDir - the engine work directory the task databases live in.
   */
  constructor(workDir: string) {
    this.dir = join(workDir, 'cases')
  }

  /** Read every case document; a damaged file is skipped, not fatal. */
  load(): void {
    this.records.clear()
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      let raw: string
      try {
        raw = readFileSync(join(this.dir, name), 'utf8')
      } catch {
        continue
      }
      const record = parseCase(raw)
      if (record !== undefined) this.records.set(record.case_id, record)
    }
  }

  /** Every case, most recently touched first. */
  list(): CaseRecord[] {
    return [...this.records.values()].sort((left, right) => right.updated_at.localeCompare(left.updated_at))
  }

  /**
   * @param caseId - the case to read.
   * @returns the case, or undefined when it does not exist.
   */
  get(caseId: string): CaseRecord | undefined {
    return this.records.get(caseId)
  }

  /**
   * Open a case.
   * @param request - the fields the investigator supplied.
   * @param defaultPath - directory used when the caller names none.
   * @returns the stored case.
   */
  create(request: CaseCreateRequest, defaultPath: string): CaseRecord {
    const name = text(request.name, '', MAX_NAME)
    if (name.length === 0) throw new CaseError('invalid_request', '案件名称不能为空')
    const caseNo = text(request.case_no)
    // 手动编号必须唯一：编号撞车会造出两张无法区分的档案（编辑弹窗把原编号
    // 预填进创建请求的历史事故就是这么来的）。自动编号（空串）不受此限。
    if (caseNo.length > 0) this.assertCaseNoFree(caseNo)
    const now = new Date().toISOString()
    const caseId = newCaseId()
    const record: CaseRecord = {
      case_id: caseId,
      name,
      case_no: caseNo || this.nextCaseNo(now),
      case_type: text(request.case_type),
      investigator: text(request.investigator),
      save_path: text(request.save_path) || defaultPath,
      description: text(request.description, '', MAX_DESCRIPTION),
      status: 'open',
      created_at: now,
      updated_at: now,
      task_ids: [],
      ...(typeof request.owner_id === 'string' && request.owner_id.length > 0
        ? { owner_id: request.owner_id }
        : {}),
    }
    this.records.set(caseId, record)
    this.persist(record)
    return record
  }

  /**
   * Change an existing case.
   * @param caseId - the case to change.
   * @param patch - fields to overwrite; absent fields keep their value.
   * @returns the updated case.
   */
  update(caseId: string, patch: CaseUpdateRequest): CaseRecord {
    const current = this.records.get(caseId)
    if (current === undefined) throw new CaseError('case_not_found', `案件不存在：${caseId}`)
    // Validate every field before touching the record: mutating first and
    // throwing halfway left the in-memory case different from the file on disk
    // (a rejected status still renamed the case until the next restart).
    const next: CaseRecord = { ...current }
    if (patch.name !== undefined) {
      const name = text(patch.name, '', MAX_NAME)
      if (name.length === 0) throw new CaseError('invalid_request', '案件名称不能为空')
      next.name = name
    }
    if (patch.case_no !== undefined) {
      const caseNo = text(patch.case_no)
      // 编号变更且非空时查重（排除自身）：两个案件不能共用一个编号。
      if (caseNo.length > 0 && caseNo !== current.case_no) this.assertCaseNoFree(caseNo, caseId)
      next.case_no = caseNo
    }
    if (patch.case_type !== undefined) next.case_type = text(patch.case_type)
    if (patch.investigator !== undefined) next.investigator = text(patch.investigator)
    if (patch.save_path !== undefined) {
      const path = text(patch.save_path)
      if (path.length > 0) next.save_path = path
    }
    if (patch.description !== undefined) next.description = text(patch.description, '', MAX_DESCRIPTION)
    if (patch.status !== undefined) next.status = assertStatus(patch.status)
    next.updated_at = new Date().toISOString()
    this.records.set(caseId, next)
    this.persist(next)
    return next
  }

  /**
   * Delete a case document. Parsed evidence tasks and their databases stay on
   * disk — dropping a case must never destroy evidence — and the returned ids
   * let the caller report what became unassigned.
   * @param caseId - the case to delete.
   * @returns the task ids the case used to own.
   */
  remove(caseId: string): string[] {
    const current = this.records.get(caseId)
    if (current === undefined) throw new CaseError('case_not_found', `案件不存在：${caseId}`)
    this.records.delete(caseId)
    try {
      unlinkSync(this.pathOf(caseId))
    } catch {
      // The in-memory removal already took effect; a stale file re-appears on
      // the next restart, which is the lesser failure than a refused delete.
    }
    return [...current.task_ids]
  }

  /**
   * File one evidence task under a case. A task belongs to at most one case,
   * so it is first detached from whichever case held it.
   * @param caseId - the destination case.
   * @param taskId - the parsed evidence task.
   * @returns the updated case.
   */
  attachTask(caseId: string, taskId: string): CaseRecord {
    const target = this.records.get(caseId)
    if (target === undefined) throw new CaseError('case_not_found', `案件不存在：${caseId}`)
    const trimmed = text(taskId, '', 200)
    if (trimmed.length === 0) throw new CaseError('invalid_request', '检材 id 不能为空')
    for (const record of this.records.values()) {
      if (record.case_id === caseId) continue
      const index = record.task_ids.indexOf(trimmed)
      if (index < 0) continue
      record.task_ids.splice(index, 1)
      record.updated_at = new Date().toISOString()
      this.persist(record)
    }
    if (!target.task_ids.includes(trimmed)) {
      target.task_ids.push(trimmed)
      target.updated_at = new Date().toISOString()
      this.persist(target)
    }
    return target
  }

  /**
   * Remove one evidence task from whichever case holds it.
   * @param taskId - the parsed evidence task.
   * @returns the case that lost the task, when one did.
   */
  detachTask(taskId: string): CaseRecord | undefined {
    for (const record of this.records.values()) {
      const index = record.task_ids.indexOf(taskId)
      if (index < 0) continue
      record.task_ids.splice(index, 1)
      record.updated_at = new Date().toISOString()
      this.persist(record)
      return record
    }
    return undefined
  }

  /**
   * Reverse lookup, used to resolve a Session's case from its evidence task.
   * @param taskId - the parsed evidence task.
   * @returns the owning case id, when the task is filed.
   */
  caseForTask(taskId: string): string | undefined {
    for (const record of this.records.values()) {
      if (record.task_ids.includes(taskId)) return record.case_id
    }
    return undefined
  }

  /**
   * Reassign one case to an account (admin claim/assign flow).
   * @param caseId - the case to reassign.
   * @param ownerId - the new owner, or empty string to unclaim.
   * @returns the updated case.
   */
  setOwner(caseId: string, ownerId: string): CaseRecord {
    const current = this.records.get(caseId)
    if (current === undefined) throw new CaseError('case_not_found', `案件不存在：${caseId}`)
    const next: CaseRecord = { ...current }
    if (ownerId.length === 0) delete next.owner_id
    else next.owner_id = ownerId
    next.updated_at = new Date().toISOString()
    this.records.set(caseId, next)
    this.persist(next)
    return next
  }

  /**
   * The case ids a given account may see: own cases plus, for admins and for
   * the pre-account legacy data, everything. The HTTP layer passes the flag.
   * @param userId - the asking account.
   * @param includeUnowned - when true, cases without an owner pass too.
   * @returns set of visible case ids.
   */
  visibleCaseIds(userId: string, includeUnowned: boolean): Set<string> {
    const visible = new Set<string>()
    for (const record of this.records.values()) {
      if (record.owner_id === undefined) {
        if (includeUnowned) visible.add(record.case_id)
        continue
      }
      if (record.owner_id === userId) visible.add(record.case_id)
    }
    return visible
  }

  /** Refuse a case number another case already holds (omit `except` to check all). */
  private assertCaseNoFree(caseNo: string, except?: string): void {
    for (const record of this.records.values()) {
      if (record.case_id === except) continue
      if (record.case_no === caseNo) {
        throw new CaseError('invalid_request', '案件编号已存在')
      }
    }
  }

  /** Next free `DZWZ-<year>-<seq>` number for the given instant. */
  private nextCaseNo(now: string): string {
    const year = yearOf(now)
    let highest = 0
    for (const record of this.records.values()) {
      const match = /-(\d+)$/u.exec(record.case_no)
      if (match === null || !record.case_no.startsWith(`${CASE_NO_PREFIX}-${year}-`)) continue
      const seq = Number(match[1])
      if (Number.isFinite(seq) && seq > highest) highest = seq
    }
    return `${CASE_NO_PREFIX}-${year}-${String(highest + 1).padStart(4, '0')}`
  }

  /** Path of one case document. */
  private pathOf(caseId: string): string {
    return join(this.dir, `${caseId}.json`)
  }

  /** Write one case atomically: temp file then rename, so a crash cannot truncate it. */
  private persist(record: CaseRecord): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      const path = this.pathOf(record.case_id)
      const temp = `${path}.tmp`
      writeFileSync(temp, JSON.stringify(record, null, 2), 'utf8')
      renameSync(temp, path)
    } catch {
      // Best effort: the in-memory case still serves this process.
    }
  }
}

/** Narrow a caller-supplied status. */
function assertStatus(value: CaseStatus): CaseStatus {
  if (value === 'open' || value === 'closed' || value === 'archived') return value
  throw new CaseError('invalid_request', `未知的案件状态：${String(value)}`)
}
