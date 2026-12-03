/**
 * What one analysis run produced, for the evidence column.
 *
 * The right column must never do its own reasoning — association is the
 * Agent's job, and the chain it files with `bcp_build_chain` is the record of
 * that judgement. This hook only reads the chains and clues of the selected 检材
 * (one request per package, merged here) and flattens their cited records so
 * the column can show "what this run rests on" and jump back to the originals.
 */

import { useEffect, useState } from 'react'

/** One node of an event chain, as the engine stores it. */
export interface ChainNodeView {
  kind: string
  label: string
  clue_ids: number[]
  record_ids: string[]
  /** Set when no clue mentions this node: the Agent should query and rebuild. */
  pending_anchors?: boolean
}

/** One assembled event chain: one reconstructed incident. */
export interface ChainView {
  chain_id: string
  title: string
  summary: string
  persons: string[]
  locations: string[]
  actions: string[]
  time_start: string
  time_end: string
  clue_ids: number[]
  nodes: ChainNodeView[]
  corroborating_sources: string[]
  confidence: string
  created_at: string
}

/** One clue, narrowed to what the column displays. */
export interface ClueView {
  id: number
  type: string
  evidence: string
  record_ids: string[]
  evidence_grade: string
  direction: string
  /** Package storing this clue, when the scope spans several (串并案). */
  task_id?: string
  /** Analysis session that produced it; absent for library material. */
  session_id?: string
}

/** One cited record, with the display summary the engine resolved for it. */
export interface RecordCite {
  taskId: string
  recordId: string
  time?: string
  moduleLabel?: string
  excerpt?: string
}

/** Merged view of the current scope's chains, clues and cited records. */
export interface RunView {
  chains: ChainView[]
  /** Clues this session produced — this run's own conclusions. */
  mine: ClueView[]
  /** Clues already in the library before this run — material to corroborate against. */
  prior: ClueView[]
  cites: RecordCite[]
  /** Clue id → the apps its cited records came from (display names, count order). */
  apps: Map<number, string[]>
}

async function getJSON<T>(url: string): Promise<T> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json() as T
}

/** Node kinds in the order 人地事物时 reads. */
export const NODE_KIND_LABEL: Record<string, string> = {
  person: '人',
  place: '地',
  action: '事',
  object: '物',
  time: '时',
}

/** One clues-page response, including the cross-app mapping the engine annotates. */
interface CluePageBody {
  total: number
  clues: ClueView[]
  /** Clue id → apps its cited records came from; absent on older bridges. */
  apps?: Record<string, string[]>
}

/**
 * @param taskIds - packages in the current scope; one read per package.
 * @param sessionId - the analysis conversation; clues it produced are reported
 *                    separately from the ones already in the library.
 * @returns the merged chains, own/prior clues and cited records, or undefined
 *          while loading / on failure (the column shows its empty state).
 */
export function useAnalysisRun(taskIds: readonly string[], sessionId: string | undefined): RunView | undefined {
  const ids = [...new Set(taskIds)].sort()
  const key = ids.join(',')
  const [run, setRun] = useState<RunView | undefined>(undefined)

  useEffect(() => {
    if (ids.length === 0) {
      setRun(undefined)
      return undefined
    }
    const session = encodeURIComponent(sessionId ?? '')
    let alive = true
    // Each package contributes its chains, its own-session clues, and the
    // library it had before: the last two are the same endpoint with and
    // without the session filter, kept apart so a review never mistakes
    // yesterday's material for today's conclusion.
    //
    // With no session there is nothing to separate — both URLs are identical,
    // and asking twice meant downloading the same 60-clue page twice per package
    // on every panel paint. One request then serves both roles.
    const libraryUrl = (id: string): string => `/bcp/api/clues?task=${encodeURIComponent(id)}&limit=60`
    const ownUrl = (id: string): string => (sessionId === undefined || sessionId.length === 0
      ? libraryUrl(id)
      : `${libraryUrl(id)}&session=${session}`)
    Promise.all(ids.map((id) => {
      const library = getJSON<CluePageBody>(libraryUrl(id))
      const own = ownUrl(id) === libraryUrl(id) ? library : getJSON<CluePageBody>(ownUrl(id))
      return Promise.all([
        getJSON<{ chains: ChainView[] }>(`/bcp/api/chains?task=${encodeURIComponent(id)}&limit=20`),
        own,
        library,
      ])
    })).then(pages => {
      if (!alive) return
      const chains: ChainView[] = []
      const mine: ClueView[] = []
      const prior: ClueView[] = []
      const cites: RecordCite[] = []
      const seen = new Set<string>()
      const ownIds = new Set<number>()
      const apps = new Map<number, string[]>()
      const addCite = (taskId: string, recordId: string): void => {
        const dedupeKey = `${taskId}/${recordId}`
        if (seen.has(dedupeKey)) return
        seen.add(dedupeKey)
        cites.push({ taskId, recordId })
      }
      pages.forEach(([chainPage, minePage, allPage], index) => {
        const taskId = ids[index]
        if (taskId === undefined) return
        for (const chain of chainPage.chains ?? []) {
          chains.push(chain)
          for (const node of chain.nodes ?? []) {
            for (const recordId of node.record_ids ?? []) addCite(taskId, recordId)
          }
        }
        // 跨应用印证映射：两页线索共用一份（引擎按线索 id 返回，天然不冲突）。
        for (const [id, names] of Object.entries(minePage.apps ?? {})) {
          apps.set(Number(id), names)
        }
        for (const [id, names] of Object.entries(allPage.apps ?? {})) {
          if (!apps.has(Number(id))) apps.set(Number(id), names)
        }
        for (const clue of minePage.clues ?? []) {
          ownIds.add(Number(clue.id))
          mine.push(clue)
          for (const recordId of clue.record_ids ?? []) addCite(taskId, recordId)
        }
        for (const clue of allPage.clues ?? []) {
          if (ownIds.has(Number(clue.id))) continue
          prior.push(clue)
        }
      })
      chains.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      // 先截断到展示窗口，摘要补齐也只针对窗口内的 id——否则 enrich 的对象
      // 与渲染的对象不一致，会出现「接口命中但页面仍显示裸 id」。
      const visibleCites = cites.slice(0, 80)
      setRun({ chains, mine, prior, cites: visibleCites, apps })
      // 引用摘要是二次增强：先把列表画出来，再按检材分批补时间/模块/摘录。
      // 失败仅损失摘要，记录仍可点开。
      void Promise.all(ids.map(async (taskId) => {
        const batch = visibleCites.filter(cite => cite.taskId === taskId).map(cite => cite.recordId)
        if (batch.length === 0) return
        const response = await fetch(
          `/bcp/api/recordSummaries?task=${encodeURIComponent(taskId)}&ids=${encodeURIComponent(batch.join(','))}`)
        if (!response.ok) return
        const body = await response.json() as {
          summaries: Record<string, { time: string, module_label: string, excerpt: string }>
        }
        if (!alive) return
        setRun((current) => {
          if (current === undefined) return current
          const enriched = current.cites.map((cite) => {
            if (cite.taskId !== taskId) return cite
            const summary = body.summaries?.[cite.recordId]
            return summary === undefined ? cite : { ...cite, ...summary }
          })
          return { ...current, cites: enriched }
        })
      })).catch(() => { /* display sugar only */ })
    }).catch(() => {
      if (alive) setRun(undefined)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sessionId])

  return run
}
