/**
 * Relationship graph panel: one card-style atlas over the checked evidence
 * packages, identity anchors merged across packages.
 *
 * 数据通路：GET /bcp/api/graph?tasks=a,b,c（案件级读，桥接聚合），
 *           点开主体时 GET /bcp/api/clueRefs?refs=task:id,...
 *
 * 这一层只管状态与编排：取数、算可见集合、调布局、把结果交给画布与图外面板。
 * 渲染在 GraphCanvas / GraphChrome / GraphDrawer，视觉令牌在 graph/theme.ts，
 * 对外文案在 graph/copy.ts——改配色不用进这个文件。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { ScopePicker } from './ScopePicker'
import type { ScopeTask } from './ScopePicker'
import { GraphCanvas, zoomTierOf } from './GraphCanvas'
import {
  EdgeTipCard, FilterPanel, GraphHeader, GraphStateView, Legend, NodeTipCard, PathBar, ScaleNotice,
  SearchBox, ViewBook, emptyFilter, filterActive,
} from './GraphChrome'
import type { FilterState, SearchResult } from './GraphChrome'
import { GraphDrawer } from './GraphDrawer'
import type { DrawerTab } from './GraphDrawer'
import { buildLayout } from './graph/layout'
import { scaleTierOf } from './graph/copy'
import { PATH_MAX_HOPS, findPath } from './graph/path'
import type { GraphPath } from './graph/path'
import { loadViews, newViewId, saveViews } from './graph/views'
import type { SavedView, ViewSnapshot } from './graph/views'
import {
  C, MOTION_MS, TYPE, kindStyle, prefersReducedMotion, proofOf,
} from './graph/theme'
import type { ScaleTier } from './graph/copy'
import type { CardNode, ClusterBox, GraphClue, GraphData, GraphEdge, GraphNode } from './graph/types'

/** Owner share: scope tasks come from the main-view session's package binding. */
export interface GraphPanelProps {
  sessionId: string | undefined
}

const LEAN_LIMIT = 38
const MIN_ZOOM = 0.06
const MAX_ZOOM = 3.2
const DEFAULT_DRAWER = 348

interface TipState {
  key: string
  x: number
  y: number
}

export function GraphPanel({ sessionId }: GraphPanelProps): ReactNode {
  // ── 勾选范围：案件优先于会话 ─────────────────────────────────────────
  const [scopeTasks, setScopeTasks] = useState<readonly string[]>([])
  const [allTasks, setAllTasks] = useState<readonly ScopeTask[]>([])
  const [picked, setPicked] = useState<readonly string[] | undefined>(() => {
    const raw = new URLSearchParams(window.location.search).get('bcpTasks') ?? ''
    const ids = raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
    return ids.length > 0 ? ids : undefined
  })
  const [scopeOpen, setScopeOpen] = useState(false)
  const [caseTick, setCaseTick] = useState(0)

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const payload = event.data as { type?: string } | null
      if (payload !== null && typeof payload === 'object'
        && (payload.type === 'bcp:open-case' || payload.type === 'bcp:open-cases')) {
        setCaseTick(tick => tick + 1)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  useEffect(() => {
    const pull = async (): Promise<void> => {
      const openCase = sessionStorage.getItem('bcp:handoff:openCase')
        ?? sessionStorage.getItem('bcp:lastCase') ?? ''
      let caseTaskIds: string[] = []
      try {
        const res = await fetch('/bcp/api/cases')
        if (res.ok) {
          const payload = await res.json() as {
            cases?: { case?: { case_id?: string }, tasks?: { task_id?: string, archive_name?: string }[] }[]
          }
          const found = (payload.cases ?? []).find(item => item.case?.case_id === openCase)
          const rows = found?.tasks ?? []
          caseTaskIds = rows.map(item => item.task_id ?? '').filter(id => id.length > 0)
          setAllTasks(rows
            .filter(item => (item.task_id ?? '').length > 0)
            .map(item => ({ id: item.task_id ?? '', name: item.archive_name || (item.task_id ?? '') })))
        }
      } catch {
        setAllTasks([])
      }
      if (sessionId !== undefined && sessionId.length > 0) {
        try {
          const res = await fetch(`/bcp/api/scope?session=${encodeURIComponent(sessionId)}`)
          if (res.ok) {
            const value = await res.json() as { task_ids?: string[], caseId?: string }
            const scopeCase = value.caseId ?? ''
            if ((value.task_ids ?? []).length > 0
              && (openCase.length === 0 || scopeCase === openCase)) {
              setScopeTasks(value.task_ids ?? [])
              return
            }
          }
        } catch { /* 落到案件级兜底 */ }
      }
      if (openCase.length === 0) { setScopeTasks([]); return }
      setScopeTasks(caseTaskIds)
    }
    void pull()
  }, [sessionId, caseTick])

  const taskIds = useMemo(() => {
    if (picked === undefined) return scopeTasks
    if (allTasks.length === 0) return picked
    const keep = picked.filter(id => allTasks.some(task => task.id === id))
    return keep.length > 0 ? keep : scopeTasks
  }, [picked, scopeTasks, allTasks])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (picked === undefined || (allTasks.length > 0 && picked.length === allTasks.length)) {
      params.delete('bcpTasks')
    } else {
      params.set('bcpTasks', picked.join(','))
    }
    const query = params.toString()
    window.history.replaceState(null, '', window.location.pathname + (query.length > 0 ? '?' + query : ''))
  }, [picked, allTasks.length])

  // ── 数据 ──────────────────────────────────────────────────────────────
  const [data, setData] = useState<GraphData | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const key = useMemo(() => taskIds.join(','), [taskIds])
  const runId = useRef(0)

  useEffect(() => {
    if (key.length === 0) { setData(undefined); return }
    const id = runId.current + 1
    runId.current = id
    setLoading(true)
    setError(undefined)
    setSelected(undefined)
    setPinnedKey(undefined)
    setActiveKinds([])
    setCollapsed(new Set())
    setExpanded(new Set())
    setFilter(emptyFilter())
    // 换检材时路径必然失效（主体 key 都变了），别把上一条路径挂在新图上。
    setPathPick(undefined)
    setPathFrom(undefined)
    setPath(undefined)
    setPathNote(undefined)
    fetch(`/bcp/api/graph?tasks=${encodeURIComponent(key)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<GraphData>
      })
      .then((payload) => { if (runId.current === id) setData(payload) })
      .catch((err: unknown) => { if (runId.current === id) setError(String(err)) })
      .finally(() => { if (runId.current === id) setLoading(false) })
  }, [key])

  // ── 视图状态 ──────────────────────────────────────────────────────────
  const [activeKinds, setActiveKinds] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [pinnedKey, setPinnedKey] = useState<string | undefined>(undefined)
  const [hovered, setHovered] = useState<string | undefined>(undefined)
  const [showIsolated, setShowIsolated] = useState(false)
  const [lean, setLean] = useState(true)
  // 默认显示全部关系。真实样本（69d30ba3，22 条边）里每次往来都对应一条有
  // 记录的线索，weight>=2 的只有 2 条——默认折叠会把 91% 的关系藏起来，
  // 首屏只剩 3 个主体，人只会以为图没画出来。取证场景宁可多显示，
  // 减噪留给用户主动点。
  const [strongOnly, setStrongOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [searchActive, setSearchActive] = useState(0)
  const [filter, setFilter] = useState<FilterState>(emptyFilter)
  const [filterOpen, setFilterOpen] = useState(false)
  const [legendOpen, setLegendOpen] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [tab, setTab] = useState<Record<string, DrawerTab>>({})
  const [drawerWidth, setDrawerWidth] = useState(DEFAULT_DRAWER)
  const [activeEdge, setActiveEdge] = useState<string | undefined>(undefined)
  const [edgeClues, setEdgeClues] = useState<GraphClue[]>([])
  const [edgeCluesLoading, setEdgeCluesLoading] = useState(false)
  const [nodeTip, setNodeTip] = useState<TipState | undefined>(undefined)
  const [edgeTip, setEdgeTip] = useState<{ edge: GraphEdge, x: number, y: number } | undefined>(undefined)
  const tipTimer = useRef<number | undefined>(undefined)
  const [reducedMotion] = useState(() => prefersReducedMotion())

  // W6.3 路径查询：先选起点、再选终点，出来一条最多 5 跳的链。
  const [pathPick, setPathPick] = useState<'from' | 'to' | undefined>(undefined)
  const [pathFrom, setPathFrom] = useState<string | undefined>(undefined)
  const [path, setPath] = useState<GraphPath | undefined>(undefined)
  const [pathNote, setPathNote] = useState<string | undefined>(undefined)

  // W6.4 保存视图
  const [views, setViews] = useState<readonly SavedView[]>([])
  const [viewsOpen, setViewsOpen] = useState(false)

  const [clues, setClues] = useState<GraphClue[]>([])
  const [cluesLoading, setCluesLoading] = useState(false)
  const [view, setView] = useState({ k: 0.4, tx: 0, ty: 0 })
  const [cards, setCards] = useState<CardNode[]>([])
  const [boxes, setBoxes] = useState<ReturnType<typeof buildLayout>['boxes']>([])
  // 径向布局的分区标题（机主→对方 / 对方→机主 / 联络与旁支）。网格布局下为空。
  const [zones, setZones] = useState<ReturnType<typeof buildLayout>['zones']>([])
  const [size, setSize] = useState({ w: 960, h: 640 })

  const wrapRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<{ key?: string, sx: number, sy: number, tx: number, ty: number, moved: boolean } | undefined>(undefined)
  const pinRef = useRef<Set<string>>(new Set())
  const cardsRef = useRef<CardNode[]>([])
  const boxesRef = useRef<ClusterBox[]>([])
  const posMemory = useRef<Map<string, { x: number, y: number }>>(new Map())
  const relayoutRef = useRef(false)
  const scopeRef = useRef<string | undefined>(undefined)
  const [layoutNonce, setLayoutNonce] = useState(0)

  const paintRef = useRef<ResizeObserver | undefined>(undefined)
  const attachCanvas = useCallback((element: HTMLDivElement | null) => {
    wrapRef.current = element
    paintRef.current?.disconnect()
    if (element === null) return
    const measure = (): void => {
      const next = { w: element.clientWidth, h: element.clientHeight }
      setSize(previous => (previous.w === next.w && previous.h === next.h ? previous : next))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    paintRef.current = observer
  }, [])

  // ── 可见集合 ──────────────────────────────────────────────────────────
  const visibleEdges = useMemo(() => {
    if (data === undefined) return []
    if (activeKinds.length === 0) return data.edges
    return data.edges.filter(edge => edge.kinds.some(kind => activeKinds.includes(kind)))
  }, [data, activeKinds])

  const displayEdges = useMemo(() => {
    if (!strongOnly) return visibleEdges
    // 强关系：有转账行为，或有一条会话记录撑着（接触）。推断边一律不算强关系
    // ——"只看强关系"是给办案人缩小范围用的，把推演塞进来等于让他误判。
    return visibleEdges.filter(edge =>
      edge.type === 'transfer' || edge.tier === 'contact' || edge.weight >= 2)
  }, [visibleEdges, strongOnly])
  const collapsedEdges = visibleEdges.length - displayEdges.length

  const visibleNodes = useMemo(() => {
    if (data === undefined) return []
    const touched = new Set<string>()
    for (const edge of displayEdges) { touched.add(edge.a); touched.add(edge.b) }
    // W7.4 展开邻居：被展开的主体把它的对手一并拉进来，最多 20 个。
    const pulled = new Set<string>()
    if (expanded.size > 0) {
      for (const edge of visibleEdges) {
        if (expanded.has(edge.a)) pulled.add(edge.b)
        if (expanded.has(edge.b)) pulled.add(edge.a)
      }
    }
    const candidates = data.nodes.filter(node => touched.has(node.key) || pulled.has(node.key))
    const ranked = candidates.slice().sort((left, right) => {
      if (right.clue_count !== left.clue_count) return right.clue_count - left.clue_count
      return right.degree - left.degree
    })
    const kept = lean ? ranked.slice(0, Math.max(LEAN_LIMIT, pulled.size)) : ranked
    // 一条关系都没有时（老线索没有 with_whom），不能交一张空白图：主体是
    // 按"被关系碰到"筛的，0 条边等于 0 个主体。这时直接列出全部主体，
    // 让人至少能看到"这个案子里有谁"，再由顶部提示解释为什么没有连线。
    const noEdges = displayEdges.length === 0
    const isolated = (showIsolated || noEdges) && activeKinds.length === 0
      ? data.nodes.filter(node => !touched.has(node.key))
      : []
    return [...kept, ...isolated]
  }, [data, displayEdges, visibleEdges, showIsolated, activeKinds.length, lean, expanded])

  const isolatedCount = useMemo(() => {
    if (data === undefined) return 0
    const touched = new Set<string>()
    for (const edge of visibleEdges) { touched.add(edge.a); touched.add(edge.b) }
    return data.nodes.filter(node => !touched.has(node.key)).length
  }, [data, visibleEdges])

  const tier: ScaleTier = useMemo(
    () => (data === undefined ? 'card' : scaleTierOf(data.nodes.length)),
    [data],
  )

  // ── 布局 ──────────────────────────────────────────────────────────────
  const layoutKey = useMemo(() => visibleNodes.map(node => node.key).join('|'), [visibleNodes])

  /**
   * 适应画布。必须把团伙色块一起算进来——只按卡片包围盒缩放时，色块（比
   * 卡片外扩 20px 还有标题带）会顶到画布外面，被头部统计条压住。
   * 上下预留不同：顶部有统计条与搜索框，底部有图例。
   */
  const fitToView = useCallback((list: CardNode[], boxList: readonly ClusterBox[] = []) => {
    if (list.length === 0 || size.w === 0 || size.h === 0) return
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity
    const consider = (x1: number, y1: number, x2: number, y2: number): void => {
      if (x1 < minX) minX = x1
      if (x2 > maxX) maxX = x2
      if (y1 < minY) minY = y1
      if (y2 > maxY) maxY = y2
    }
    for (const card of list) {
      consider(card.x - card.w / 2, card.y - card.h / 2, card.x + card.w / 2, card.y + card.h / 2)
    }
    for (const box of boxList) {
      consider(box.x - box.w / 2, box.y - box.h / 2, box.x + box.w / 2, box.y + box.h / 2)
    }
    const width = Math.max(1, maxX - minX)
    const height = Math.max(1, maxY - minY)
    const padX = 64
    const padTop = 118
    const padBottom = 104
    const availW = Math.max(120, size.w - padX * 2)
    const availH = Math.max(120, size.h - padTop - padBottom)
    const k = Math.min(Math.max(Math.min(availW / width, availH / height), MIN_ZOOM), 1.1)
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    setView({ k, tx: padX + availW / 2 - cx * k, ty: padTop + availH / 2 - cy * k })
  }, [size.w, size.h])

  useEffect(() => {
    const fresh = relayoutRef.current || scopeRef.current !== key || cardsRef.current.length === 0
    const present = new Set(visibleNodes.map(node => node.key))
    const seeded = fresh
      ? undefined
      : new Map([...posMemory.current].filter(([nodeKey]) => present.has(nodeKey)))
    const built = buildLayout(visibleNodes, displayEdges, { seed: seeded, tier })
    for (const card of built.cards) posMemory.current.set(card.key, { x: card.x, y: card.y })
    if (fresh) relayoutRef.current = false
    scopeRef.current = key
    const pinned = pinRef.current
    const previous = cardsRef.current
    const merged = built.cards.map((card) => {
      if (!pinned.has(card.key)) return card
      const kept = previous.find(item => item.key === card.key)
      return kept === undefined ? card : { ...card, x: kept.x, y: kept.y, pinned: true }
    })
    cardsRef.current = merged
    boxesRef.current = built.boxes
    setCards(merged)
    setBoxes(built.boxes)
    setZones(built.zones)
    if (fresh) fitToView(merged, built.boxes)
  }, [layoutKey, layoutNonce, key, visibleNodes, displayEdges, tier, fitToView])

  useEffect(() => {
    if (cardsRef.current.length > 0) fitToView(cardsRef.current, boxesRef.current)
  }, [size.w, size.h, fitToView])

  // ── 线索回取 ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (selected === undefined) { setClues([]); return }
    const node = data?.nodes.find(item => item.key === selected)
    if (node === undefined || node.clue_refs.length === 0) { setClues([]); return }
    const refs = node.clue_refs.map(ref => `${ref.task}:${ref.id}`).join(',')
    setCluesLoading(true)
    fetch(`/bcp/api/clueRefs?refs=${encodeURIComponent(refs)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<{ clues?: GraphClue[] }>
      })
      .then((payload) => setClues(payload.clues ?? []))
      .catch(() => setClues([]))
      .finally(() => setCluesLoading(false))
  }, [selected, data])

  useEffect(() => {
    if (activeEdge === undefined) { setEdgeClues([]); return }
    const edge = data?.edges.find(item => `${item.a}>${item.b}` === activeEdge)
    if (edge === undefined || edge.clue_ids.length === 0) { setEdgeClues([]); return }
    const refs = edge.clue_ids.map(id => `${edge.tasks[0] ?? ''}:${id}`).join(',')
    setEdgeCluesLoading(true)
    fetch(`/bcp/api/clueRefs?refs=${encodeURIComponent(refs)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<{ clues?: GraphClue[] }>
      })
      .then((payload) => setEdgeClues(payload.clues ?? []))
      .catch(() => setEdgeClues([]))
      .finally(() => setEdgeCluesLoading(false))
  }, [activeEdge, data])

  const cardByKey = useMemo(() => new Map(cards.map(card => [card.key, card] as const)), [cards])
  const nodeByKey = useMemo(
    () => new Map((data?.nodes ?? []).map(node => [node.key, node] as const)),
    [data],
  )
  const boxByCluster = useMemo(() => new Map(boxes.map(box => [box.id, box] as const)), [boxes])

  // ── 交互 ──────────────────────────────────────────────────────────────
  /**
   * 把视口移到某个主体。`select=false` 用于搜索定位——只移动和高亮，
   * 不替用户打开抽屉（搜完还要接着搜下一个的人，不希望每搜一次就弹一屏）。
   */
  const focusNode = useCallback((nodeKey: string, select = true): void => {
    const card = cardByKey.get(nodeKey)
    if (card === undefined) return
    const k = Math.min(MAX_ZOOM, Math.max(view.k, 0.75))
    setView({ k, tx: size.w / 2 - card.x * k, ty: size.h / 2 - card.y * k })
    if (select) {
      setSelected(nodeKey)
      setActiveEdge(undefined)
    }
  }, [cardByKey, view.k, size.w, size.h])

  const revealKey = useCallback((nodeKey: string): void => {
    if (visibleNodes.some(node => node.key === nodeKey)) { focusNode(nodeKey, false); return }
    setActiveKinds([])
    setLean(false)
    setStrongOnly(false)
    setShowIsolated(true)
    setFilter(emptyFilter())
    setPendingFocus(nodeKey)
  }, [visibleNodes, focusNode])

  const [pendingFocus, setPendingFocus] = useState<string | undefined>(undefined)
  const [flashKey, setFlashKey] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (pendingFocus === undefined) return
    if (!cards.some(card => card.key === pendingFocus)) return
    focusNode(pendingFocus, false)
    setFlashKey(pendingFocus)
    setPendingFocus(undefined)
  }, [pendingFocus, cards, focusNode])

  useEffect(() => {
    if (flashKey === undefined) return
    const timer = window.setTimeout(() => setFlashKey(undefined), 2000)
    return () => { window.clearTimeout(timer) }
  }, [flashKey])

  // 滚轮缩放：原生监听，React 的 wheel 是被动的，拦不住页面滚动。
  const detachWheel = useRef<(() => void) | undefined>(undefined)
  const attachSvg = useCallback((element: SVGSVGElement | null) => {
    detachWheel.current?.()
    detachWheel.current = undefined
    svgRef.current = element
    if (element === null) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const mx = event.clientX - rect.left
      const my = event.clientY - rect.top
      setView((previous) => {
        const factor = Math.exp(-event.deltaY * 0.0016)
        const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, previous.k * factor))
        const ratio = k / previous.k
        return { k, tx: mx - (mx - previous.tx) * ratio, ty: my - (my - previous.ty) * ratio }
      })
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    detachWheel.current = () => element.removeEventListener('wheel', onWheel)
  }, [])

  const beginDrag = (event: ReactPointerEvent<SVGSVGElement>): void => {
    dragRef.current = { sx: event.clientX, sy: event.clientY, tx: view.tx, ty: view.ty, moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const beginCardDrag = (key_: string, event: ReactPointerEvent<SVGGElement>): void => {
    event.stopPropagation()
    const card = cardByKey.get(key_)
    if (card === undefined) return
    dragRef.current = { key: key_, sx: event.clientX, sy: event.clientY, tx: card.x, ty: card.y, moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onDrag = (event: { clientX: number, clientY: number }): void => {
    const drag = dragRef.current
    if (drag === undefined) return
    const dx = event.clientX - drag.sx
    const dy = event.clientY - drag.sy
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true
    if (drag.key === undefined) {
      setView(previous => ({ ...previous, tx: drag.tx + dx, ty: drag.ty + dy }))
      return
    }
    const targetKey = drag.key
    setCards((previous) => {
      const next = previous.map(card => card.key === targetKey
        ? { ...card, x: drag.tx + dx / view.k, y: drag.ty + dy / view.k, pinned: true }
        : card)
      cardsRef.current = next
      return next
    })
  }
  const endDrag = (): void => {
    const drag = dragRef.current
    dragRef.current = undefined
    if (drag?.key !== undefined && drag.moved) pinRef.current.add(drag.key)
  }
  const endCardDrag = (cardKey: string, event: ReactPointerEvent<SVGGElement>): void => {
    const drag = dragRef.current
    endDrag()
    event.stopPropagation()
    if (drag?.key === cardKey && drag.moved) return
    // 路径选点期间，点卡片是"选端点"，不是"看这个人"——不能顺带弹抽屉。
    if (pathPick !== undefined) { pickPathNode(cardKey); return }
    setSelected(previous => (previous === cardKey ? undefined : cardKey))
    setActiveEdge(undefined)
  }

  const localPoint = (event: { clientX: number, clientY: number }): { x: number, y: number } => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (rect === undefined) return { x: 0, y: 0 }
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  const hoverNode = (nodeKey: string, event: { clientX: number, clientY: number }): void => {
    setHovered(nodeKey)
    window.clearTimeout(tipTimer.current)
    const at = localPoint(event)
    tipTimer.current = window.setTimeout(() => { setNodeTip({ key: nodeKey, x: at.x, y: at.y }) }, 250)
  }
  const leaveNode = (): void => {
    window.clearTimeout(tipTimer.current)
    setHovered(undefined)
    setNodeTip(undefined)
  }

  const toggleKind = (kind: string): void => {
    setActiveKinds(previous => previous.includes(kind)
      ? previous.filter(item => item !== kind)
      : [...previous, kind])
    setSelected(undefined)
  }

  // ── 搜索（W6.1）────────────────────────────────────────────────────────
  const searchResults = useMemo<SearchResult[]>(() => {
    const needle = query.trim().toLowerCase()
    if (needle.length === 0 || data === undefined) return []
    const inView = new Set(visibleNodes.map(node => node.key))
    return data.nodes
      .filter(node => node.label.toLowerCase().includes(needle)
        || node.aliases.some(alias => alias.toLowerCase().includes(needle))
        || node.anchors.some(anchor => anchor.toLowerCase().includes(needle)))
      .slice(0, 8)
      .map((node) => {
        const card = cardByKey.get(node.key)
        const box = card === undefined ? undefined : boxByCluster.get(card.cluster)
        return {
          key: node.key,
          label: node.label,
          role: node.role,
          clueCount: node.clue_count,
          clusterLabel: box?.label ?? '',
          inView: inView.has(node.key),
        }
      })
  }, [query, data, visibleNodes, cardByKey, boxByCluster])

  useEffect(() => { setSearchActive(0) }, [query])

  // ── 筛选（W6.2：只淡出，不重排）───────────────────────────────────────
  const dimmed = useMemo(() => {
    const out = new Set<string>()
    if (data === undefined) return out
    const neighbourSet = (() => {
      if (!filter.neighbourOnly) return undefined
      const focus = pinnedKey ?? selected
      if (focus === undefined) return undefined
      const set = new Set<string>([focus])
      for (const edge of visibleEdges) {
        if (edge.a === focus) set.add(edge.b)
        if (edge.b === focus) set.add(edge.a)
      }
      return set
    })()
    for (const node of data.nodes) {
      let hide = false
      if (filter.roles.length > 0 && !filter.roles.includes(node.role)) hide = true
      if (filter.proof.length > 0) {
        const proof = proofOf(node)
        if (!filter.proof.includes(proof)) hide = true
      }
      if (filter.crossOnly && node.cross_task !== true) hide = true
      if (filter.withCluesOnly && node.clue_count === 0) hide = true
      const card = cardByKey.get(node.key)
      if (filter.cluster !== null && card !== undefined && card.cluster !== filter.cluster) hide = true
      if (neighbourSet !== undefined && !neighbourSet.has(node.key)) hide = true
      if (hide) out.add(node.key)
    }
    return out
  }, [data, filter, visibleEdges, visibleNodes, selected, pinnedKey, cardByKey])

  const mutedEdges = useMemo(() => {
    const out = new Set<string>()
    if (data === undefined) return out
    if (filter.from.length === 0 && filter.to.length === 0) return out
    const from = filter.from.length > 0 ? `${filter.from} 00:00:00` : ''
    const to = filter.to.length > 0 ? `${filter.to} 23:59:59` : ''
    for (const edge of data.edges) {
      const stamp = edge.first_local
      if (stamp.length === 0) { out.add(`${edge.a}>${edge.b}`); continue }
      if (from.length > 0 && stamp < from) out.add(`${edge.a}>${edge.b}`)
      else if (to.length > 0 && stamp > to) out.add(`${edge.a}>${edge.b}`)
    }
    return out
  }, [data, filter.from, filter.to])

  // ── 图例/筛选计数 ─────────────────────────────────────────────────────
  const counts = useMemo(() => {
    const roles: Record<string, number> = {}
    const proof: Record<string, number> = {}
    for (const node of data?.nodes ?? []) {
      roles[node.role] = (roles[node.role] ?? 0) + 1
      const state = proofOf(node)
      proof[state] = (proof[state] ?? 0) + 1
    }
    const kinds: Record<string, number> = {}
    for (const edge of data?.edges ?? []) {
      for (const kind of new Set(edge.kinds)) kinds[kind] = (kinds[kind] ?? 0) + 1
    }
    return { roles, proof, kinds }
  }, [data])

  const clusterList = useMemo(
    () => boxes.slice().sort((left, right) => right.size - left.size)
      .map(box => ({ id: box.id, label: box.label, size: box.size })),
    [boxes],
  )

  const focus = hovered ?? pinnedKey ?? selected
  const neighbours = useMemo(() => {
    if (focus === undefined) return undefined
    const set = new Set<string>([focus])
    for (const edge of visibleEdges) {
      if (edge.a === focus) set.add(edge.b)
      if (edge.b === focus) set.add(edge.a)
    }
    return set
  }, [focus, visibleEdges])

  // ── W6.3 路径查询 ─────────────────────────────────────────────────────
  const pathNodes = useMemo(
    () => (path === undefined ? undefined : new Set(path.nodes)),
    [path],
  )
  const pathEdges = useMemo(
    () => (path === undefined ? undefined : new Set(path.edges)),
    [path],
  )

  const cancelPath = useCallback((): void => {
    setPathPick(undefined)
    setPathFrom(undefined)
    setPath(undefined)
    setPathNote(undefined)
  }, [])

  const startPath = useCallback((): void => {
    cancelPath()
    setPathPick('from')
    // 折起的团伙里藏着路径经过的人，先展开——否则算得出路径却画不出来。
    setCollapsed(new Set())
    setSelected(undefined)
    setPinnedKey(undefined)
  }, [cancelPath])

  const pickPathNode = useCallback((nodeKey: string): void => {
    if (pathFrom === undefined || pathPick === 'from') {
      setPathFrom(nodeKey)
      setPathPick('to')
      return
    }
    if (nodeKey === pathFrom) {
      setPathNote('起点和终点是同一个主体，换一个试试。')
      return
    }
    const direct = findPath(displayEdges, pathFrom, nodeKey)
    if (direct !== undefined) {
      setPath(direct)
      setPathPick(undefined)
      setPathNote(undefined)
      return
    }
    // 屏上找不到，不代表数据里不通——可能只是弱关系被折叠了。用全部关系
    // 再算一次，算得出来就顺手把折叠打开，并说明"为什么刚才没连上"。
    const relaxed = findPath(visibleEdges, pathFrom, nodeKey)
    if (relaxed !== undefined) {
      setStrongOnly(false)
      setPath(relaxed)
      setPathPick(undefined)
      setPathNote('有弱关系被折叠了，已展开后再算。')
      return
    }
    setPath(undefined)
    setPathNote(`两点之间 ${PATH_MAX_HOPS} 跳内没有连线，换一个人或放宽筛选试试。`)
  }, [pathFrom, pathPick, displayEdges, visibleEdges])

  // ── W6.4 保存视图 ─────────────────────────────────────────────────────
  useEffect(() => { setViews(loadViews(key)) }, [key])

  const snapshot = useCallback((): ViewSnapshot => ({
    filter: {
      roles: [...filter.roles],
      proof: [...filter.proof],
      crossOnly: filter.crossOnly,
      cluster: filter.cluster,
      from: filter.from,
      to: filter.to,
      neighbourOnly: filter.neighbourOnly,
      withCluesOnly: filter.withCluesOnly,
    },
    activeKinds: [...activeKinds],
    lean,
    strongOnly,
    showIsolated,
    collapsed: [...collapsed],
    view: { k: view.k, tx: view.tx, ty: view.ty },
  }), [filter, activeKinds, lean, strongOnly, showIsolated, collapsed, view])

  const keepView = useCallback((name: string): void => {
    const fallback = `视图 ${views.length + 1}`
    const next: SavedView[] = [{
      id: newViewId(),
      name: name.length > 0 ? name : fallback,
      at: Date.now(),
      snap: snapshot(),
    }, ...views]
    setViews(next)
    saveViews(key, next)
  }, [views, snapshot, key])

  const applyView = useCallback((id: string): void => {
    const found = views.find(item => item.id === id)
    if (found === undefined) return
    setFilter({ ...emptyFilter(), ...found.snap.filter })
    setActiveKinds(found.snap.activeKinds)
    setLean(found.snap.lean)
    setStrongOnly(found.snap.strongOnly)
    setShowIsolated(found.snap.showIsolated)
    setCollapsed(new Set(found.snap.collapsed))
    setView(found.snap.view)
    setViewsOpen(false)
  }, [views])

  const dropView = useCallback((id: string): void => {
    const next = views.filter(item => item.id !== id)
    setViews(next)
    saveViews(key, next)
  }, [views, key])

  // Esc 退出选点：点错人时不必去找那个"取消"按钮。
  useEffect(() => {
    if (pathPick === undefined) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') cancelPath()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pathPick, cancelPath])

  // ── 渲染分支 ──────────────────────────────────────────────────────────
  if (key.length === 0) return <GraphStateView kind="empty" />
  if (loading) return <GraphStateView kind="loading" />
  if (error !== undefined) return <GraphStateView kind="error" detail={error} />
  if (data === undefined) return null

  const displayKey = pinnedKey ?? selected
  const selectedNode = displayKey === undefined ? undefined : data.nodes.find(node => node.key === displayKey)
  const selectedCard = displayKey === undefined ? undefined : cardByKey.get(displayKey)
  const drawerTab: DrawerTab = displayKey === undefined ? 'overview' : (tab[displayKey] ?? 'overview')
  const relations = displayKey === undefined ? [] : displayEdges
    .filter(edge => edge.a === displayKey || edge.b === displayKey)
    .sort((left, right) => right.weight - left.weight)
  const clusterLabel = selectedCard === undefined
    ? ''
    : (boxByCluster.get(selectedCard.cluster)?.label ?? '')
  const canShowAll = lean || strongOnly || activeKinds.length > 0 || showIsolated || filterActive(filter)
  const foldedCount = [...collapsed].reduce((sum, id) => {
    const box = boxByCluster.get(id)
    return sum + (box === undefined ? 0 : Math.max(0, box.size - 1))
  }, 0)

  return (
    <div
      ref={attachCanvas}
      style={{
        position: 'relative',
        height: '100%',
        minHeight: 420,
        overflow: 'hidden',
        background: `radial-gradient(circle at 50% 42%, #ffffff 0%, ${C.canvas} 55%, #eef2f7 100%)`,
      }}
      onPointerDown={(event) => {
        if ((event.target as Element).tagName !== 'svg') return
        if (pinnedKey !== undefined) return
        setSelected(undefined)
        setActiveEdge(undefined)
      }}
    >
      <svg
        ref={attachSvg}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: dragRef.current === undefined ? 'grab' : 'grabbing' }}
        onPointerDown={beginDrag}
        onPointerMove={onDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={(event) => {
          // 双击团伙色块是"折叠/展开"，不能被画布的"双击放大"再吃一次
          // ——两者叠在一起会同时折叠并放大，用户看到的是图突然跳一档。
          if ((event.target as Element).closest('[data-cluster]') !== null) return
          const rect = event.currentTarget.getBoundingClientRect()
          const mx = event.clientX - rect.left
          const my = event.clientY - rect.top
          setView((previous) => {
            const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, previous.k * 1.55))
            const ratio = k / previous.k
            return { k, tx: mx - (mx - previous.tx) * ratio, ty: my - (my - previous.ty) * ratio }
          })
        }}
      >
        <defs>
          <filter id="gp-shadow" x="-20%" y="-30%" width="140%" height="180%">
            <feDropShadow dx="0" dy="2" stdDeviation="2.4" floodColor="#0f172a" floodOpacity="0.14" />
          </filter>
          <filter id="gp-glow" x="-40%" y="-40%" width="180%" height="180%">
            <feDropShadow dx="0" dy="0" stdDeviation="4" floodColor="#2563eb" floodOpacity="0.45" />
          </filter>
        </defs>
        <GraphCanvas
          cards={cards}
          boxes={boxes}
          zones={zones}
          edges={displayEdges}
          view={view}
          tier={tier}
          focus={focus}
          selected={displayKey}
          flashKey={flashKey}
          neighbours={neighbours}
          dimmedNodes={dimmed}
          dimmedEdges={mutedEdges}
          pathNodes={pathNodes}
          pathEdges={pathEdges}
          collapsed={collapsed}
          reducedMotion={reducedMotion}
          onCardDown={beginCardDrag}
          onCardMove={(event) => { onDrag(event) }}
          onCardUp={endCardDrag}
          onCardEnter={hoverNode}
          onCardLeave={leaveNode}
          onCardFocus={(nodeKey) => { setSelected(nodeKey); setActiveEdge(undefined) }}
          onCardBlur={() => setHovered(undefined)}
          onEdgeEnter={(edge, at) => setEdgeTip({ edge, ...localPoint(at) })}
          onEdgeMove={(edge, at) => setEdgeTip({ edge, ...localPoint(at) })}
          onEdgeLeave={() => setEdgeTip(undefined)}
          onBoxToggle={(id) => {
            setCollapsed((previous) => {
              const next = new Set(previous)
              if (next.has(id)) next.delete(id)
              else next.add(id)
              return next
            })
          }}
          onEdgeClick={(edge) => {
            setSelected(edge.a)
            setActiveEdge(`${edge.a}>${edge.b}`)
            setTab(previous => ({ ...previous, [edge.a]: 'relations' }))
          }}
        />
      </svg>

      {/* 顶部：统计 + 范围 + 分面 */}
      <div style={{
        position: 'absolute', top: 12, left: 14,
        // 抽屉是覆盖在画布上的，工具栏必须让开——否则「视图」「筛选」被压在
        // 抽屉下面，点不到，人会以为这两个功能没了。
        right: selectedNode === undefined ? 14 : drawerWidth + 24,
        display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 8,
        pointerEvents: 'none',
        transition: reducedMotion ? undefined : `right ${MOTION_MS}ms ease`,
      }}>
        <div style={{ pointerEvents: 'auto' }}>
          <GraphHeader
            stats={{
              shown: visibleNodes.length,
              total: data.nodes.length,
              shownEdges: displayEdges.length,
              totalEdges: data.edges.length,
              collapsedEdges,
              clues: data.total_clues,
              tasks: data.tasks.length,
              merged: data.merged_anchors,
              clusters: boxes.length,
              folded: foldedCount,
            }}
            canShowAll={canShowAll}
            onShowAll={() => {
              setActiveKinds([])
              setLean(false)
              setStrongOnly(false)
              setShowIsolated(true)
              setFilter(emptyFilter())
              setCollapsed(new Set())
              setSelected(undefined)
            }}
          />
        </div>
        <div style={{ pointerEvents: 'auto' }}>
          <ScopePicker all={allTasks} value={taskIds} onChange={setPicked} floating
            open={scopeOpen} onOpenChange={setScopeOpen} />
        </div>
        <div style={{
          pointerEvents: 'auto', display: 'flex', gap: 6, flexWrap: 'wrap',
          background: C.panel, border: `1px solid ${C.hair}`, borderRadius: 12,
          padding: 5, boxShadow: '0 2px 10px rgba(15,23,42,0.06)',
        }}>
          <button type="button" onClick={() => { setActiveKinds([]); setSelected(undefined) }}
            style={chipFor(activeKinds.length === 0, C.ink)}>
            全部
          </button>
          {KINDS.map((kind) => {
            const count = data.kinds.find(item => item.key === kind.key)?.edges ?? 0
            if (count === 0) return null
            const on = activeKinds.includes(kind.key)
            return (
              <button key={kind.key} type="button" onClick={() => toggleKind(kind.key)}
                style={chipFor(on, kindStyle(kind.key).tone)}>
                {kind.label} <span style={{ opacity: 0.55 }}>{count}</span>
              </button>
            )
          })}
          <button type="button" onClick={() => setStrongOnly(previous => !previous)}
            style={chipFor(strongOnly, C.inkSoft)}
            title={strongOnly
              ? `当前只画资金关系与出现两次以上的关系，已收起 ${collapsedEdges} 条单次关系（单次也代表一次真实事件，不是证据弱）`
              : '点击只画资金关系与出现两次以上的关系，用于大图上减噪'}>
            {strongOnly ? `单次关系已收起 ${collapsedEdges}` : `全部关系 ${visibleEdges.length}`}
          </button>
          <button type="button" onClick={() => setLean(previous => !previous)}
            style={chipFor(lean, C.ink)}
            title="精简视图只保留关系较多的主体">
            {lean ? `前 ${visibleNodes.length} / ${data.nodes.length}` : `全部 ${data.nodes.length}`}
          </button>
          {isolatedCount > 0 ? (
            <button type="button" onClick={() => setShowIsolated(previous => !previous)}
              style={chipFor(showIsolated, C.mute)}>
              无关系主体 {isolatedCount}
            </button>
          ) : null}
          <span style={{ width: 1, background: C.hair, margin: '2px 3px' }} />
          <button type="button"
            disabled={data.edges.length === 0}
            onClick={() => { if (pathPick !== undefined || path !== undefined) cancelPath(); else startPath() }}
            style={{
              ...chipFor(pathPick !== undefined || path !== undefined, C.accent),
              opacity: data.edges.length === 0 ? 0.45 : 1,
              cursor: data.edges.length === 0 ? 'not-allowed' : 'pointer',
            }}
            title={data.edges.length === 0
              ? '当前没有关系可走'
              : `在两个主体之间找一条 ${PATH_MAX_HOPS} 跳以内的关系链`}>
            {pathPick !== undefined
              ? '选点中…'
              : (path === undefined ? '找路径' : `路径 ${path.hops} 跳`)}
          </button>
          <ViewBook
            open={viewsOpen}
            views={views}
            onToggle={() => setViewsOpen(previous => !previous)}
            onSave={keepView}
            onApply={applyView}
            onDelete={dropView}
          />
          <span style={{ width: 1, background: C.hair, margin: '2px 3px' }} />
          <FilterPanel
            open={filterOpen}
            filter={filter}
            counts={counts}
            clusters={clusterList}
            hasSelection={displayKey !== undefined}
            onToggle={() => setFilterOpen(previous => !previous)}
            onChange={setFilter}
            onReset={() => setFilter(emptyFilter())}
          />
        </div>
      </div>

      {/* 没有任何关系时的解释：不说清楚，用户会以为图坏了 */}
      {data.edges.length === 0 ? (
        <div style={{
          position: 'absolute', top: 66, left: 14, maxWidth: 520,
          background: C.panel, border: `1px solid ${C.hair}`, borderRadius: 10,
          padding: '7px 11px', fontSize: TYPE.caption, color: C.sub,
          boxShadow: '0 2px 10px rgba(15,23,42,0.05)',
        }}>
          这些检材的线索里还没有出现"两个人被同一条线索关联"的情况，所以只有主体、没有连线。
          换一份线索更完整的检材，或先完成线索分析，这里就会长出关系。
        </div>
      ) : null}

      {/* 搜索 */}
      <div style={{ position: 'absolute', top: data.edges.length === 0 ? 126 : 66, left: 14, pointerEvents: 'auto', transition: reducedMotion ? undefined : 'top 160ms ease' }}>
        <SearchBox
          query={query}
          results={searchResults}
          active={searchActive}
          total={data.nodes.length}
          onQuery={setQuery}
          onActive={setSearchActive}
          onPick={(index) => {
            const hit = searchResults[index]
            if (hit === undefined) return
            revealKey(hit.key)
            setFlashKey(hit.key)
            setQuery('')
          }}
          onClear={() => setQuery('')}
        />
      </div>

      {/* W6.3 路径条：只挂在搜索框下面，位置固定——选起点和选终点之间视线不能跳 */}
      {pathPick !== undefined || path !== undefined || pathNote !== undefined ? (
        <div style={{ position: 'absolute', top: 104, left: 14, pointerEvents: 'auto', maxWidth: 620 }}>
          <PathBar
            stage={pathPick === 'from' ? 'from' : 'to'}
            fromLabel={pathFrom === undefined ? '' : (nodeByKey.get(pathFrom)?.label ?? pathFrom)}
            path={path}
            names={path === undefined ? [] : path.nodes.map(nodeKey => nodeByKey.get(nodeKey)?.label ?? nodeKey)}
            note={pathNote}
            onCancel={cancelPath}
            onClear={cancelPath}
            onPickNode={(nodeKey) => { focusNode(nodeKey) }}
          />
        </div>
      ) : null}

      {/* 缩放 / 重排 */}
      <div style={{
        position: 'absolute', right: selectedNode === undefined ? 14 : drawerWidth + 24,
        bottom: 12, display: 'flex', flexDirection: 'column', gap: 4,
        transition: reducedMotion ? undefined : `right ${MOTION_MS}ms ease`,
      }}>
        {[
          { label: '+', title: '放大', act: () => setView(v => ({ ...v, k: Math.min(MAX_ZOOM, v.k * 1.3) })) },
          { label: '−', title: '缩小', act: () => setView(v => ({ ...v, k: Math.max(MIN_ZOOM, v.k / 1.3) })) },
          { label: '⊡', title: '适应画布', act: () => fitToView(cards, boxes) },
          { label: '1:1', title: '原始比例', act: () => setView({ k: 1, tx: size.w / 2, ty: size.h / 2 }) },
          {
            label: '⟳',
            title: '重新布局（按当前视图重排，清除手动摆位）',
            act: () => {
              pinRef.current.clear()
              posMemory.current.clear()
              relayoutRef.current = true
              setLayoutNonce(value => value + 1)
            },
          },
        ].map(item => (
          <button key={item.label} type="button" title={item.title} onClick={item.act}
            style={{
              width: 32, height: 30, borderRadius: 8, border: `1px solid ${C.hair}`,
              background: C.panel, color: C.inkSoft, fontSize: item.label === '1:1' ? TYPE.micro : 15,
              cursor: 'pointer', boxShadow: '0 2px 8px rgba(15,23,42,0.06)',
            }}>
            {item.label}
          </button>
        ))}
      </div>

      {/* 图例 */}
      <div style={{ position: 'absolute', bottom: 12, left: 14, maxWidth: 440 }}>
        <Legend
          counts={counts}
          edgeTotal={displayEdges.length}
          activeKinds={activeKinds}
          roles={filter.roles}
          proof={filter.proof}
          open={legendOpen}
          onToggleOpen={() => setLegendOpen(previous => !previous)}
          onKind={toggleKind}
          onRole={(role) => setFilter(previous => ({
            ...previous,
            roles: previous.roles.includes(role)
              ? previous.roles.filter(item => item !== role)
              : [...previous.roles, role],
          }))}
          onProof={(proof) => setFilter(previous => ({
            ...previous,
            proof: previous.proof.includes(proof)
              ? previous.proof.filter(item => item !== proof)
              : [...previous.proof, proof],
          }))}
        />
      </div>

      {/* 规模提示 */}
      {data.nodes.length > 200 ? (
        <div style={{ position: 'absolute', bottom: 12, left: 470, maxWidth: 460 }}>
          <ScaleNotice total={data.nodes.length}
            onContinue={() => { setLean(false); setStrongOnly(false) }} />
        </div>
      ) : null}

      {/* 浮层 */}
      {nodeTip !== undefined && nodeByKey.get(nodeTip.key) !== undefined ? (
        <NodeTipCard
          node={nodeByKey.get(nodeTip.key) as GraphNode}
          x={nodeTip.x}
          y={nodeTip.y}
          bounds={size}
          clusterLabel={(() => {
            const card = cardByKey.get(nodeTip.key)
            return card === undefined ? '' : (boxByCluster.get(card.cluster)?.label ?? '')
          })()}
        />
      ) : null}

      {edgeTip !== undefined ? (
        <EdgeTipCard
          edge={edgeTip.edge}
          from={nodeByKey.get(edgeTip.edge.a)}
          to={nodeByKey.get(edgeTip.edge.b)}
          x={edgeTip.x}
          y={edgeTip.y}
          bounds={size}
        />
      ) : null}

      {/* 抽屉 */}
      {selectedNode === undefined ? null : (
        <GraphDrawer
          node={selectedNode}
          card={selectedCard}
          data={data}
          relations={relations}
          clues={clues}
          cluesLoading={cluesLoading}
          clusterLabel={clusterLabel}
          pinned={pinnedKey === selectedNode.key}
          width={drawerWidth}
          tab={drawerTab}
          activeEdge={activeEdge}
          edgeClues={edgeClues}
          edgeCluesLoading={edgeCluesLoading}
          expanded={expanded.has(selectedNode.key)}
          onTab={(next) => setTab(previous => ({ ...previous, [selectedNode.key]: next }))}
          onClose={() => { setSelected(undefined); setPinnedKey(undefined); setActiveEdge(undefined) }}
          onPin={() => setPinnedKey(pinnedKey === selectedNode.key ? undefined : selectedNode.key)}
          onWidth={setDrawerWidth}
          onFocusNode={focusNode}
          onEdge={(edge) => setActiveEdge(`${edge.a}>${edge.b}`)}
          onExpand={() => setExpanded((previous) => {
            const next = new Set(previous)
            next.add(selectedNode.key)
            return next
          })}
        />
      )}

      {/* 缩放档提示：点模式下明说"放大才看得到名字" */}
      {zoomTierOf(view.k) === 'dot' && data.nodes.length > 0 ? (
        <div style={{
          position: 'absolute', bottom: 66, right: 16, pointerEvents: 'none',
          fontSize: TYPE.micro, color: C.mute, background: C.panel,
          border: `1px solid ${C.hair}`, borderRadius: 7, padding: '3px 7px',
        }}>
          已缩到点视图，放大显示名字
        </div>
      ) : null}
    </div>
  )
}

/** 分面 chip（维度色只做点缀，不做主编码）。 */
const KINDS = [
  { key: 'fund', label: '资金往来' },
  { key: 'crime', label: '涉案行为' },
  { key: 'social', label: '社交联络' },
  { key: 'call', label: '通联通话' },
  { key: 'place', label: '场所轨迹' },
  { key: 'asset', label: '账号设备' },
  { key: 'other', label: '其他关联' },
]

function chipFor(active: boolean, color: string): CSSProperties {
  return {
    border: active ? `1px solid ${color}` : `1px solid ${C.hair}`,
    background: active ? `${color}14` : C.paper,
    color: active ? color : C.sub,
    borderRadius: 8, padding: '4px 9px', fontSize: TYPE.caption,
    cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4,
    fontWeight: active ? 600 : 400, lineHeight: 1.45,
  }
}

/** 证据状态判定已移到 graph/theme.ts——图例、筛选、画布描边必须同源。 */
