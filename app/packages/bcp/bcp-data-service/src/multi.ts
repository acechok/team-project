/**
 * Merging one read per package into a single answer over a 串并案 scope.
 *
 * Each evidence package is its own SQLite database, so a multi-package read is
 * N single-package reads stitched here rather than one query. The rules matter
 * for forensics honesty:
 *
 * - counts add up, they are never sampled or averaged;
 * - buckets merge by their key (module code, hour, day, column value, keyword)
 *   so "怎么分布的" spans the whole scope, and `tasks` keeps each package's own
 *   contribution visible — an analyst must be able to say which 检材 a number
 *   came from;
 * - record pages are sliced from each package's head read (offset 0), so the
 *   merged stream pages honestly; `total` stays exact and `truncated` flags
 *   both a continuing stream and packages that stopped at their scan cap.
 */

import type {
  EvidenceQueryResult, EvidenceQueryRow, EvidenceStatsBucket, EvidenceStatsResult,
  EvidenceTaskSlice,
} from './types.ts'

/** One package's answer, tagged with the package it came from. */
export interface TaskScoped<T> {
  taskId: string
  archiveName: string
  result: T
}

function sliceOf<T extends { total: number }>(item: TaskScoped<T>, scanned?: number): EvidenceTaskSlice {
  return {
    task_id: item.taskId,
    archive_name: item.archiveName,
    total: Number(item.result.total) || 0,
    ...(scanned === undefined ? {} : { scanned }),
  }
}

/**
 * Concatenate per-package query pages into one page.
 *
 * Each package contributes the rows from its own head (offset 0), so the merged
 * list is the scope's true top of the stream and paging is a plain in-memory
 * slice — never a per-package offset, which would skip `offset` rows in every
 * package while the merged stream advances only `limit` per page.
 * @param items - one single-package result per package, in scope order; each
 *   already holds up to offset+limit rows from its own head.
 * @param askedOffset - the offset the caller asked for (echoed back).
 * @param offset - merged-stream position the page starts at.
 * @param limit - merged-stream page size.
 * @returns the merged page; `rows` keep their own record ids, which embed the archive.
 */
export function mergeQueryPages(
  items: Array<TaskScoped<EvidenceQueryResult>>,
  askedOffset: number,
  offset: number,
  limit: number,
): EvidenceQueryResult {
  const [primary] = items
  const rows: EvidenceQueryRow[] = []
  const columns = new Map<string, string>()
  let total = 0
  let perPackageTruncated = false
  let scannedRows = 0
  for (const item of items) {
    total += Number(item.result.total) || 0
    perPackageTruncated = perPackageTruncated || item.result.truncated === true
    scannedRows += item.result.rows?.length ?? 0
    for (const column of item.result.columns ?? []) {
      if (!columns.has(column.key)) columns.set(column.key, column.chn)
    }
    for (const row of item.result.rows ?? []) rows.push(row)
  }
  const page = rows.slice(offset, offset + limit)
  return {
    task_id: primary?.taskId ?? '',
    task_ids: items.map(item => item.taskId),
    tasks: items.map(item => sliceOf(item)),
    total,
    returned: page.length,
    offset: askedOffset,
    columns: [...columns].map(([key, chn]) => ({ key, chn })),
    rows: page,
    // `truncated` means "more rows match than this page returned": the merged
    // stream continues past this page, or a package stopped at its head cap
    // before contributing everything it matched (the model must narrow filters
    // instead of paging further).
    truncated: perPackageTruncated || total > offset + page.length || scannedRows < total,
  }
}

/**
 * Merge one aggregate per package.
 *
 * Buckets add by key. Module buckets keep the first label seen — module codes
 * are the same dictionary across packages, so one label is right; the rows
 * count still sums to the scope total.
 * @param items - one single-package aggregate per package, in scope order.
 * @param groupBy - the grouping the caller asked for (kept verbatim).
 * @param top - bucket cap for column/keyword groupings; absent keeps all.
 * @returns the merged aggregate.
 */
export function mergeStats(
  items: Array<TaskScoped<EvidenceStatsResult>>,
  groupBy: EvidenceStatsResult['group_by'],
  top?: number,
): EvidenceStatsResult {
  const [primary] = items
  const buckets = new Map<string, EvidenceStatsBucket>()
  const modules = new Map<string, { module_code: string, label: string, rows: number }>()
  let total = 0
  let scanned = 0
  for (const item of items) {
    const result = item.result
    total += Number(result.total) || 0
    scanned += Number(result.scanned) || 0
    for (const bucket of result.buckets ?? []) {
      const found = buckets.get(bucket.key)
      if (found === undefined) {
        buckets.set(bucket.key, {
          key: bucket.key,
          label: bucket.label,
          count: Number(bucket.count) || 0,
          ...(bucket.columns === undefined ? {} : { columns: bucket.columns }),
        })
      } else {
        found.count += Number(bucket.count) || 0
      }
    }
    for (const module of result.modules ?? []) {
      const found = modules.get(module.module_code)
      if (found === undefined) modules.set(module.module_code, { ...module, rows: Number(module.rows) || 0 })
      else found.rows += Number(module.rows) || 0
    }
  }

  const merged = [...buckets.values()]
  // Time buckets read as a timeline; counts read as a ranking.
  if (groupBy === 'day' || groupBy === 'hour') merged.sort((a, b) => a.key.localeCompare(b.key))
  else if (groupBy === 'column' || groupBy === 'keyword') merged.sort((a, b) => b.count - a.count)
  else merged.sort((a, b) => b.count - a.count)
  const capped = top !== undefined && top > 0 && (groupBy === 'column' || groupBy === 'keyword')
    ? merged.slice(0, top)
    : merged

  const moduleList = [...modules.values()].sort((a, b) => b.rows - a.rows)
  return {
    task_id: primary?.taskId ?? '',
    task_ids: items.map(item => item.taskId),
    tasks: items.map(item => sliceOf(item, Number(item.result.scanned) || 0)),
    group_by: groupBy,
    total,
    scanned,
    coverage: scanned === 0 ? 0 : total / scanned,
    buckets: capped,
    ...(moduleList.length === 0 ? {} : { modules: moduleList }),
  }
}

/**
 * Group cited record ids by the package that owns them.
 *
 * A record id starts with the archive key it was ingested under
 * (`<archive_name>/<file>/<row>#<hash>`), and each task stores one archive, so
 * the prefix decides ownership without another round trip. Ids no package
 * claims fall back to the primary, where the engine's own resolution refuses
 * them loudly instead of silently dropping evidence.
 * @param recordIds - ids as the caller cited them.
 * @param taskIds - packages in scope, primary first.
 * @param archiveNames - task id → archive name.
 * @returns owners in scope order, each with its own ids.
 */
export function groupByArchive(
  recordIds: readonly string[],
  taskIds: readonly string[],
  archiveNames: ReadonlyMap<string, string>,
): Array<{ taskId: string, recordIds: string[] }> {
  const primary = taskIds[0]
  const groups = new Map<string, string[]>()
  for (const id of recordIds) {
    const text = String(id)
    const owner = taskIds.find((taskId) => {
      const archive = archiveNames.get(taskId) ?? ''
      return archive.length > 0 && text.startsWith(`${archive}/`)
    }) ?? primary
    if (owner === undefined) continue
    const list = groups.get(owner)
    if (list === undefined) groups.set(owner, [text])
    else list.push(text)
  }
  return [...groups].map(([taskId, ids]) => ({ taskId, recordIds: ids }))
}
