/**
 * Relationship graph panel: one card-style atlas over the checked evidence
 * packages, identity anchors merged across packages.
 *
 * 数据通路：GET /bcp/api/graph?tasks=a,b,c（案件级读，桥接聚合），
 *           点开主体时 GET /bcp/api/clueRefs?refs=task:id,...
 *
 * 交互按「地图」做：滚轮以光标为锚缩放、拖拽平移、卡片可拖动、双击放大、
 * 右上角一键适应/复位。视图按关系维度（资金往来/涉案行为/…）分面，只看资金流
 * 时边和端点一起收窄，不再画成一团。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { ScopePicker } from './ScopePicker'
import type { ScopeTask } from './ScopePicker'

/** Graph data as the bridge returns it. */
interface GraphNode {
  key: string
  label: string
  type: string
  tasks: string[]
  clue_count: number
  anchors: string[]
  suspicion_top: string
  kinds: string[]
  aliases: string[]
  role: string
  degree: number
  clue_refs: { task: string, id: number }[]
  cross_task?: boolean
}
interface GraphEdge {
  a: string
  b: string
  type: string
  weight: number
  clue_ids: number[]
  tasks: string[]
  kinds: string[]
  suspicion: string
  sample: string
  cross_task?: boolean
}
interface GraphData {
  tasks: string[]
  nodes: GraphNode[]
  edges: GraphEdge[]
  same_name_hints: { label: string, tasks: string[] }[]
  merged_anchors: number
  kinds: { key: string, edges: number }[]
}
interface GraphClue {
  task: string
  id: number
  type: string
  narrative: string
  when: string
  who: string
  what: string
  violation: string
  with_whom: string
  suspicion: string
  grade: string
}

/** Owner share: scope tasks come from the main-view session's package binding. */
export interface GraphPanelProps {
  sessionId: string | undefined
}

/** Relation facets — keys must match the bridge's `_GRAPH_KINDS`. */
const KINDS: { key: string, label: string, color: string }[] = [
  { key: 'fund', label: '资金往来', color: '#d97706' },
  { key: 'crime', label: '涉案行为', color: '#dc2626' },
  { key: 'social', label: '社交联络', color: '#2563eb' },
  { key: 'call', label: '通联通话', color: '#0891b2' },
  { key: 'place', label: '场所轨迹', color: '#059669' },
  { key: 'asset', label: '账号设备', color: '#7c3aed' },
  { key: 'other', label: '其他关联', color: '#94a3b8' },
]
const KIND_COLOR: Record<string, string> = Object.fromEntries(
  KINDS.map(k => [k.key, k.color] as const),
)

/** Card look per subject role, following the case-report house style. */
const ROLE_STYLE: Record<string, { fill: string, ink: string, sub: string, label: string }> = {
  owner: { fill: '#c0392b', ink: '#ffffff', sub: 'rgba(255,255,255,0.78)', label: '机主' },
  person: { fill: '#ffffff', ink: '#1e293b', sub: '#64748b', label: '人员' },
  group: { fill: '#f3e8ff', ink: '#6b21a8', sub: '#7e22ce', label: '群组' },
  account: { fill: '#e0f2fe', ink: '#075985', sub: '#0369a1', label: '账号' },
}

const SUSPICION_STYLE: Record<string, { color: string, label: string }> = {
  direct: { color: '#dc2626', label: '直接涉案' },
  suspicious: { color: '#d97706', label: '关联可疑' },
  background: { color: '#94a3b8', label: '背景信息' },
  process: { color: '#cbd5e1', label: '过程记录' },
}

/** Fallbacks keep the render total under `noUncheckedIndexedAccess`. */
const FALLBACK_ROLE = { fill: '#ffffff', ink: '#1e293b', sub: '#64748b', label: '人员' }
const FALLBACK_SUSPICION = { color: '#94a3b8', label: '未分级' }

function roleStyle(role: string): { fill: string, ink: string, sub: string, label: string } {
  return ROLE_STYLE[role] ?? FALLBACK_ROLE
}
function suspicionStyle(level: string): { color: string, label: string } {
  return SUSPICION_STYLE[level] ?? FALLBACK_SUSPICION
}

/** How many subjects the first screen keeps (the rest are one click away). */
const LEAN_LIMIT = 38

const MIN_ZOOM = 0.06
const MAX_ZOOM = 3.2

interface CardNode extends GraphNode {
  x: number
  y: number
  vx: number
  vy: number
  w: number
  h: number
  hub: boolean
  pinned: boolean
}

/** Rough rendered width of a string at a given font size (CJK is ~1em). */
function textWidth(text: string, size: number): number {
  let units = 0
  for (const ch of text) units += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.56
  return units * size
}

/** Truncate to a pixel budget with an ellipsis. */
function clipText(text: string, budget: number, size: number): string {
  if (textWidth(text, size) <= budget) return text
  let out = ''
  let width = 0
  for (const ch of text) {
    const w = textWidth(ch, size)
    if (width + w > budget - size * 0.7) break
    width += w
    out += ch
  }
  return `${out}…`
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Card size: hubs get a two-line card, leaves a single-line pill. */
function cardSize(label: string, hub: boolean): { w: number, h: number } {
  if (hub) {
    const w = clamp(textWidth(label, 13) + 34, 132, 232)
    return { w, h: 52 }
  }
  const w = clamp(textWidth(label, 11.5) + 26, 74, 168)
  return { w, h: 30 }
}

/**
 * Atlas layout: hubs (busiest subjects) take a sector each, their members fill
 * concentric rings outward. Deterministic, so the picture does not jitter
 * between visits.
 *
 * 力导向在 200+ 卡片时必然糊成一团（旧实现把所有点钳在 960×640 框里，全贴在
 * 边界上）。这里改成「同心环扇区」：每个 hub 分到一片扇区，成员按环向外排，
 * 环容量按扇区弧长算，卡片不会挤在一起；同伙的人自然聚成一片扇形。
 */
function buildLayout(nodes: GraphNode[], edges: GraphEdge[]): CardNode[] {
  if (nodes.length === 0) return []
  const byKey = new Map<string, CardNode>()
  const degree = new Map<string, number>()
  const adjacency = new Map<string, { key: string, weight: number }[]>()
  for (const edge of edges) {
    degree.set(edge.a, (degree.get(edge.a) ?? 0) + 1)
    degree.set(edge.b, (degree.get(edge.b) ?? 0) + 1)
    if (!adjacency.has(edge.a)) adjacency.set(edge.a, [])
    if (!adjacency.has(edge.b)) adjacency.set(edge.b, [])
    adjacency.get(edge.a)?.push({ key: edge.b, weight: edge.weight })
    adjacency.get(edge.b)?.push({ key: edge.a, weight: edge.weight })
  }
  for (const node of nodes) {
    const hubCandidate = (degree.get(node.key) ?? 0) >= 3
    const size = cardSize(node.label, hubCandidate)
    byKey.set(node.key, {
      ...node, x: 0, y: 0, vx: 0, vy: 0, w: size.w, h: size.h, hub: false, pinned: false,
    })
  }

  // Connected components: the biggest one gets the star treatment, the small
  // isolated clusters wait in a ring outside (putting them far away shrank the
  // whole atlas to a dot in the corner).
  const component = new Map<string, number>()
  const groups: string[][] = []
  for (const node of nodes) {
    if (component.has(node.key)) continue
    const index = groups.length
    const bucket: string[] = []
    const stack = [node.key]
    component.set(node.key, index)
    while (stack.length > 0) {
      const current = stack.pop() as string
      bucket.push(current)
      for (const neighbour of adjacency.get(current) ?? []) {
        if (component.has(neighbour.key)) continue
        component.set(neighbour.key, index)
        stack.push(neighbour.key)
      }
    }
    groups.push(bucket)
  }
  groups.sort((left, right) => right.length - left.length)
  const main = new Set(groups[0] ?? [])

  const hubCeiling = clamp(Math.round(Math.sqrt(nodes.length) * 0.5), 2, 8)
  const ranked = [...main]
    .map(key => byKey.get(key))
    .filter((card): card is CardNode => card !== undefined)
    .sort((left, right) => (degree.get(right.key) ?? 0) - (degree.get(left.key) ?? 0))
  const hubCards: CardNode[] = []
  for (const card of ranked) {
    if (hubCards.length >= hubCeiling) break
    if ((degree.get(card.key) ?? 0) >= 3) hubCards.push(card)
  }
  if (hubCards.length === 0 && ranked[0] !== undefined) hubCards.push(ranked[0])
  const hubKeys = new Set(hubCards.map(card => card.key))
  for (const card of hubCards) {
    const size = cardSize(card.label, true)
    card.hub = true
    card.w = size.w
    card.h = size.h
  }

  // Weighted BFS: every subject lands in the sector of the hub it is nearest to.
  const owner = new Map<string, string>()
  const frontier: string[] = []
  for (const card of hubCards) { owner.set(card.key, card.key); frontier.push(card.key) }
  while (frontier.length > 0) {
    const current = frontier.shift() as string
    const neighbours = (adjacency.get(current) ?? []).slice().sort((left, right) => right.weight - left.weight)
    for (const neighbour of neighbours) {
      if (owner.has(neighbour.key) || hubKeys.has(neighbour.key) || !main.has(neighbour.key)) continue
      owner.set(neighbour.key, owner.get(current) as string)
      frontier.push(neighbour.key)
    }
  }

  const sectors: { hub: CardNode, members: CardNode[] }[] = hubCards.map((hub) => {
    const members: CardNode[] = []
    for (const [key, host] of owner) {
      if (host !== hub.key || key === hub.key) continue
      const card = byKey.get(key)
      if (card !== undefined) members.push(card)
    }
    members.sort((left, right) => (degree.get(right.key) ?? 0) - (degree.get(left.key) ?? 0))
    return { hub, members }
  })
  sectors.sort((left, right) => right.members.length - left.members.length)

  // Each sector gets an angle span proportional to its member count.
  const weights = sectors.map(sector => sector.members.length + 1)
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
  let cursor = -Math.PI / 2
  let maxRadius = BASE_RADIUS
  const singleHub = sectors.length === 1
  sectors.forEach((sector, index) => {
    const weight = weights[index] ?? 1
    const span = (weight / totalWeight) * Math.PI * 2
    const start = singleHub ? -Math.PI / 2 : cursor
    if (sector.hub !== undefined) {
      if (singleHub) {
        sector.hub.x = 0
        sector.hub.y = 0
      }
    }
    if (!singleHub) {
      // hub 单独站在内环上（扇区中线），成员从它外面一圈开始，卡片不叠字。
      const mid = start + span / 2
      sector.hub.x = Math.cos(mid) * 230
      sector.hub.y = Math.sin(mid) * 230
    }
    const placed = placeRing(sector.members, start, singleHub ? Math.PI * 2 : span,
      singleHub ? BASE_RADIUS : 300)
    maxRadius = Math.max(maxRadius, placed)
    cursor += span
  })

  // Small detached clusters live outside the main star, not at 2000px away.
  const detached: CardNode[] = []
  for (const group of groups.slice(1)) {
    for (const key of group) {
      const card = byKey.get(key)
      if (card !== undefined) detached.push(card)
    }
  }
  if (detached.length > 0) {
    detached.sort((left, right) => (degree.get(right.key) ?? 0) - (degree.get(left.key) ?? 0))
    placeRing(detached, 0, Math.PI * 2, maxRadius + 170)
  }

  relax(byKey)
  return [...byKey.values()]
}

const BASE_RADIUS = 240
const RING_GAP = 54

/**
 * Fill one sector with concentric rings. Ring capacity follows the arc length
 * available, so a card never lands on top of a neighbour in the same ring.
 * @returns the outermost radius it used.
 */
function placeRing(cards: CardNode[], startAngle: number, span: number, baseRadius = BASE_RADIUS): number {
  let index = 0
  let ring = 0
  let outermost = baseRadius
  const full = span >= Math.PI * 2 - 0.01
  while (index < cards.length) {
    const radius = baseRadius + ring * RING_GAP
    const arc = full ? Math.PI * 2 * radius : span * radius
    const capacity = Math.max(full ? 6 : 1, Math.floor(arc / 138))
    const count = Math.min(capacity, cards.length - index)
    for (let slot = 0; slot < count; slot += 1) {
      const card = cards[index + slot]
      if (card === undefined) continue
      const ratio = count === 1 ? 0.5 : (slot + 0.5) / count
      const angle = full
        ? startAngle + Math.PI * 2 * ratio
        : startAngle + span * (0.12 + 0.76 * ratio)
      card.x = Math.cos(angle) * radius
      card.y = Math.sin(angle) * radius
    }
    outermost = radius
    index += count
    ring += 1
  }
  return outermost
}

function relax(cards: Map<string, CardNode>): void {
  const list = [...cards.values()]
  const steps = list.length > 320 ? 34 : 56
  for (let step = 0; step < steps; step += 1) {
    const damp = 1 - step / steps
    // Rectangle separation: push along the shallower axis only.
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]
      if (a === undefined) continue
      for (let j = i + 1; j < list.length; j += 1) {
        const b = list[j]
        if (b === undefined) continue
        const dx = b.x - a.x
        const dy = b.y - a.y
        const overlapX = (a.w + b.w) / 2 + 14 - Math.abs(dx)
        const overlapY = (a.h + b.h) / 2 + 14 - Math.abs(dy)
        if (overlapX <= 0 || overlapY <= 0) continue
        const signX = dx >= 0 ? 1 : -1
        const signY = dy >= 0 ? 1 : -1
        const push = 0.46 * damp
        if (overlapX < overlapY) {
          const shift = overlapX * push * signX
          a.x -= shift; b.x += shift
        } else {
          const shift = overlapY * push * signY
          a.y -= shift; b.y += shift
        }
      }
    }
  }
}

/** Where a straight line leaves a card's rectangle (so arrows stop at the border). */
function borderPoint(from: { x: number, y: number }, to: { x: number, y: number },
  card: { w: number, h: number }): { x: number, y: number } {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (dx === 0 && dy === 0) return from
  const halfWidth = card.w / 2 + 3
  const halfHeight = card.h / 2 + 3
  const scale = 1 / Math.max(Math.abs(dx) / halfWidth, Math.abs(dy) / halfHeight)
  return { x: from.x + dx * scale, y: from.y + dy * scale }
}

/** Small triangle at the card border; size in data units so it stays ~7px on screen. */
function arrowPath(from: { x: number, y: number }, to: { x: number, y: number }, size: number): string {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < size * 1.2) return ''
  const ux = dx / length
  const uy = dy / length
  const baseX = to.x - ux * size
  const baseY = to.y - uy * size
  const half = size * 0.42
  return `M ${to.x} ${to.y} L ${baseX - uy * half} ${baseY + ux * half} L ${baseX + uy * half} ${baseY - ux * half} Z`
}

export function GraphPanel({ sessionId }: GraphPanelProps): ReactNode {
  // 勾选范围三级来源：① 当前打开的案件——打开案件后一切数据跟随该案件，
  // 不得串其他案件（会话绑定可能还挂在旧案件上）；② 与打开案件一致的
  // 主视图会话绑定（保留 AI 分析左栏的勾选）；③ 没有打开案件时维持原回退。
  const [scopeTasks, setScopeTasks] = useState<readonly string[]>([])
  /** 本案全部检材（id + 名字），供范围选择器列出来。 */
  const [allTasks, setAllTasks] = useState<readonly ScopeTask[]>([])
  /**
   * 用户手选的范围。undefined = 跟随默认作用域（会话勾选 / 整案）；
   * 一旦在「检材」下拉里勾过，就以用户的选择为准，换案件时再回落到默认。
   * 初始值从地址栏读：刷新、收藏、把链接发给同事都能复现同一张图。
   */
  const [picked, setPicked] = useState<readonly string[] | undefined>(() => {
    const raw = new URLSearchParams(window.location.search).get('bcpTasks') ?? ''
    const ids = raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
    return ids.length > 0 ? ids : undefined
  })
  // 选择器展开态放在这里：骨架屏会重建头部子树，放在子组件里会被重置。
  const [scopeOpen, setScopeOpen] = useState(false)
  // 面板挂载期间打开/切换案件 → 立即重新解析作用域。
  const [caseTick, setCaseTick] = useState(0)
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string } | null
      // P2-02：bcp:open-cases（返回案件列表）也要清范围——与
      // ForensicsAnalysisPanel 的 caseTick 同款：open-cases 时 openCase 链
      // 已被摘除，caseTick 重拉后走「无打开案件」分支，勾选范围不再残留。
      if (data !== null && typeof data === 'object'
        && (data.type === 'bcp:open-case' || data.type === 'bcp:open-cases')) {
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
      // 先拿本案的全部检材：既是范围选择器的候选集，也是 scope 拉不到时的兜底。
      // 换案件时必须重置手选范围，否则会拿上一个案件的 task id 去查本案件。
      let caseTaskIds: string[] = []
      try {
        const res = await fetch(`/bcp/api/cases`)
        if (res.ok) {
          const data = await res.json() as {
            cases?: { case?: { case_id?: string }, tasks?: { task_id?: string, archive_name?: string }[] }[]
          }
          const found = (data.cases ?? []).find(c => c.case?.case_id === openCase)
          const rows = found?.tasks ?? []
          caseTaskIds = rows.map(t => t.task_id ?? '').filter(id => id.length > 0)
          setAllTasks(rows
            .filter(t => (t.task_id ?? '').length > 0)
            .map(t => ({ id: t.task_id ?? '', name: t.archive_name || (t.task_id ?? '') })))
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
              // 会话与当前打开案件一致（或没有打开案件）才采用会话勾选。
              setScopeTasks(value.task_ids ?? [])
              return
            }
          }
        } catch { /* fall through to the case-level fallback */ }
      }
      // 案件级回退：当前打开的案件优先于会话绑定。
      if (openCase.length === 0) { setScopeTasks([]); return }
      setScopeTasks(caseTaskIds)
    }
    void pull()
  }, [sessionId, caseTick])
  // 手选优先；但换案件后地址栏/上一次的 id 可能已经不属于本案，先与全量求交。
  const taskIds = useMemo(() => {
    if (picked === undefined) return scopeTasks
    if (allTasks.length === 0) return picked
    const keep = picked.filter(id => allTasks.some(task => task.id === id))
    return keep.length > 0 ? keep : scopeTasks
  }, [picked, scopeTasks, allTasks])

  // 范围写回地址栏（replaceState，不新增历史条目）。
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

  const [data, setData] = useState<GraphData | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [activeKinds, setActiveKinds] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [hovered, setHovered] = useState<string | undefined>(undefined)
  const [showIsolated, setShowIsolated] = useState(false)
  const [lean, setLean] = useState(true)
  const [query, setQuery] = useState('')
  const [clues, setClues] = useState<GraphClue[]>([])
  const [cluesLoading, setCluesLoading] = useState(false)
  const [view, setView] = useState({ k: 0.4, tx: 0, ty: 0 })
  const [cards, setCards] = useState<CardNode[]>([])
  const [size, setSize] = useState({ w: 960, h: 640 })
  const runId = useRef(0)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<{ key?: string, sx: number, sy: number, tx: number, ty: number, moved: boolean } | undefined>(undefined)
  const pinRef = useRef<Set<string>>(new Set())
  const cardsRef = useRef<CardNode[]>([])

  const key = useMemo(() => taskIds.join(','), [taskIds])

  useEffect(() => {
    if (key.length === 0) { setData(undefined); return }
    const id = runId.current + 1
    runId.current = id
    setLoading(true)
    setError(undefined)
    setSelected(undefined)
    setClues([])
    setActiveKinds([])
    fetch(`/bcp/api/graph?tasks=${encodeURIComponent(key)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<GraphData>
      })
      .then((payload) => { if (runId.current === id) setData(payload) })
      .catch((err: unknown) => { if (runId.current === id) setError(String(err)) })
      .finally(() => { if (runId.current === id) setLoading(false) })
  }, [key])

  // Canvas size drives the fit-to-view maths. Measured through a ref callback:
  // the panel's first render is the empty state (no canvas at all), so an
  // effect with `[]` would measure nothing and never run again.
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

  /** Edges kept by the current facet selection. */
  const visibleEdges = useMemo(() => {
    if (data === undefined) return []
    if (activeKinds.length === 0) return data.edges
    return data.edges.filter(edge => edge.kinds.some(kind => activeKinds.includes(kind)))
  }, [data, activeKinds])

  /**
   * Subjects to draw. A phone dump is one owner plus hundreds of one-off
   * contacts — drawing all of them is a spider web no matter the layout, so the
   * first screen keeps the N heaviest subjects as cards and the rest wait
   * behind「全部」.
   */
  const visibleNodes = useMemo(() => {
    if (data === undefined) return []
    const touched = new Set<string>()
    for (const edge of visibleEdges) { touched.add(edge.a); touched.add(edge.b) }
    const candidates = data.nodes.filter(node => touched.has(node.key))
    const ranked = candidates.slice().sort((left, right) => {
      if (right.clue_count !== left.clue_count) return right.clue_count - left.clue_count
      return right.degree - left.degree
    })
    const kept = lean ? ranked.slice(0, LEAN_LIMIT) : ranked
    const isolated = showIsolated && activeKinds.length === 0
      ? data.nodes.filter(node => !touched.has(node.key))
      : []
    return [...kept, ...isolated]
  }, [data, visibleEdges, showIsolated, activeKinds.length, lean])

  const isolatedCount = useMemo(() => {
    if (data === undefined) return 0
    const touched = new Set<string>()
    for (const edge of visibleEdges) { touched.add(edge.a); touched.add(edge.b) }
    return data.nodes.filter(node => !touched.has(node.key)).length
  }, [data, visibleEdges])

  const layoutKey = useMemo(
    () => `${visibleNodes.map(n => n.key).join('|')}#${visibleEdges.length}`,
    [visibleNodes, visibleEdges],
  )

  const fitToView = useCallback((list: CardNode[]) => {
    if (list.length === 0 || size.w === 0 || size.h === 0) return
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity
    for (const card of list) {
      minX = Math.min(minX, card.x - card.w / 2)
      maxX = Math.max(maxX, card.x + card.w / 2)
      minY = Math.min(minY, card.y - card.h / 2)
      maxY = Math.max(maxY, card.y + card.h / 2)
    }
    const width = Math.max(1, maxX - minX)
    const height = Math.max(1, maxY - minY)
    const k = clamp(Math.min((size.w - 56) / width, (size.h - 76) / height), MIN_ZOOM, 1.1)
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    setView({ k, tx: size.w / 2 - cx * k, ty: size.h / 2 - cy * k })
  }, [size.w, size.h])

  // Layout runs once per visible sub-graph; pinned cards keep their manual spot.
  useEffect(() => {
    const built = buildLayout(visibleNodes, visibleEdges)
    const pinned = pinRef.current
    const previous = cardsRef.current
    const merged = built.map((card) => {
      if (!pinned.has(card.key)) return card
      const kept = previous.find(item => item.key === card.key)
      return kept === undefined ? card : { ...card, x: kept.x, y: kept.y, pinned: true }
    })
    cardsRef.current = merged
    setCards(merged)
    fitToView(merged)
  }, [layoutKey])

  // Keep the atlas in frame when the panel is resized.
  useEffect(() => {
    if (cardsRef.current.length > 0) fitToView(cardsRef.current)
  }, [size.w, size.h])

  // Node drill-down: pull exactly the clues behind this subject, across packages.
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

  const cardByKey = useMemo(() => new Map(cards.map(card => [card.key, card] as const)), [cards])

  /** Only the busiest few get a floating label when the atlas is zoomed out. */
  const namedHubs = useMemo(() => {
    const ranked = cards.filter(card => card.hub)
      .sort((left, right) => right.clue_count - left.clue_count)
      .slice(0, 3)
    return new Set(ranked.map(card => card.key))
  }, [cards])

  /** Nodes adjacent to the active subject, for the dim-the-rest highlight. */
  const neighbours = useMemo(() => {
    const focus = hovered ?? selected
    if (focus === undefined) return undefined
    const set = new Set<string>([focus])
    for (const edge of visibleEdges) {
      if (edge.a === focus) set.add(edge.b)
      if (edge.b === focus) set.add(edge.a)
    }
    return set
  }, [hovered, selected, visibleEdges])

  const focusNode = useCallback((nodeKey: string): void => {
    const card = cardByKey.get(nodeKey)
    if (card === undefined) return
    const k = clamp(Math.max(view.k, 0.75), MIN_ZOOM, MAX_ZOOM)
    setView({ k, tx: size.w / 2 - card.x * k, ty: size.h / 2 - card.y * k })
    setSelected(nodeKey)
  }, [cardByKey, view.k, size.w, size.h])

  const searchHit = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle.length === 0) return undefined
    return visibleNodes.find(node => node.label.toLowerCase().includes(needle)
      || node.anchors.some(anchor => anchor.toLowerCase().includes(needle)))
  }, [query, visibleNodes])

  // Wheel zoom anchored at the pointer. A ref callback, not an effect: the
  // canvas only exists after the data arrives, so an effect with `[]` would
  // run against a null ref and never bind. Native listener because React's
  // wheel handler is passive and cannot preventDefault the page scroll.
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
        const k = clamp(previous.k * factor, MIN_ZOOM, MAX_ZOOM)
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
  const beginCardDrag = (event: ReactPointerEvent<SVGGElement>, nodeKey: string): void => {
    event.stopPropagation()
    const card = cardByKey.get(nodeKey)
    if (card === undefined) return
    dragRef.current = { key: nodeKey, sx: event.clientX, sy: event.clientY, tx: card.x, ty: card.y, moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  // Structural type: the same handler serves the canvas (pan) and one card (move).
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

  const toggleKind = (kind: string): void => {
    setActiveKinds((previous) => previous.includes(kind)
      ? previous.filter(item => item !== kind)
      : [...previous, kind])
    setSelected(undefined)
  }

  if (key.length === 0) {
    return (
      <div style={{ padding: 32, fontSize: 13, opacity: 0.7 }}>
        打开一个案件并勾选检材后，这里会显示主体关系图谱。
      </div>
    )
  }
  if (loading) {
    return <div style={{ padding: 32, fontSize: 13, opacity: 0.7 }}>正在聚合关系图…</div>
  }
  if (error !== undefined) {
    return <div style={{ padding: 32, fontSize: 13, color: '#b91c1c' }}>图谱加载失败：{error}</div>
  }
  if (data === undefined) return null

  const focus = hovered ?? selected
  // 缩到看不清字时退成星点：地图式的分层渲染，比一堆糊在一起的小字有用。
  const dotMode = view.k < 0.6
  const selectedNode = selected === undefined ? undefined : data.nodes.find(node => node.key === selected)
  const selectedCard = selected === undefined ? undefined : cardByKey.get(selected)
  const relations = selected === undefined ? [] : visibleEdges
    .filter(edge => edge.a === selected || edge.b === selected)
    .sort((left, right) => right.weight - left.weight)

  return (
    <div
      ref={attachCanvas}
      style={{
        position: 'relative',
        height: '100%',
        minHeight: 420,
        overflow: 'hidden',
        background: 'radial-gradient(circle at 50% 42%, #ffffff 0%, #f4f7fb 55%, #eef2f7 100%)',
      }}
    >
      <svg
        ref={attachSvg}
        width="100%"
        height="100%"
        style={{ display: 'block', cursor: dragRef.current === undefined ? 'grab' : 'grabbing' }}
        onPointerDown={beginDrag}
        onPointerMove={onDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          const mx = event.clientX - rect.left
          const my = event.clientY - rect.top
          setView((previous) => {
            const k = clamp(previous.k * 1.55, MIN_ZOOM, MAX_ZOOM)
            const ratio = k / previous.k
            return { k, tx: mx - (mx - previous.tx) * ratio, ty: my - (my - previous.ty) * ratio }
          })
        }}
      >
        <defs>
          <filter id="card-shadow" x="-20%" y="-30%" width="140%" height="180%">
            <feDropShadow dx="0" dy="2" stdDeviation="2.4" floodColor="#0f172a" floodOpacity="0.14" />
          </filter>
        </defs>
        <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`}>
          {visibleEdges.map((edge, index) => {
            const from = cardByKey.get(edge.a)
            const to = cardByKey.get(edge.b)
            if (from === undefined || to === undefined) return null
            const primary = edge.kinds[0] ?? 'other'
            const color = edge.type === 'transfer' ? (KIND_COLOR.fund ?? '#d97706') : (KIND_COLOR[primary] ?? '#94a3b8')
            const related = focus === undefined || edge.a === focus || edge.b === focus
            const start = borderPoint(from, to, from)
            const end = borderPoint(to, from, to)
            const mx = (start.x + end.x) / 2 - (end.y - start.y) * 0.07
            const my = (start.y + end.y) / 2 + (end.x - start.x) * 0.07
            const width = Math.min(3.6, 0.9 + Math.log2(1 + edge.weight) * 0.55) / Math.max(0.5, view.k)
            const showLabel = focus !== undefined && related && edge.weight >= 2
            return (
              <g key={`${edge.a}-${edge.b}-${index}`} opacity={related ? 1 : 0.08}>
                <path
                  d={`M ${start.x} ${start.y} Q ${mx} ${my} ${end.x} ${end.y}`}
                  fill="none"
                  stroke={color}
                  strokeOpacity={related ? (focus === undefined ? Math.min(0.55, 0.16 + Math.log2(1 + edge.weight) * 0.12) : 0.9) : 0.1}
                  strokeWidth={width}
                  strokeDasharray={edge.cross_task === true ? '7 4' : undefined}
                />
                {view.k >= 0.85 && related ? (
                  <path d={arrowPath(start, end, 7 / view.k)} fill={color} opacity={0.9} />
                ) : null}
                {showLabel ? (
                  <text
                    x={(start.x + end.x) / 2}
                    y={(start.y + end.y) / 2 - 4}
                    textAnchor="middle"
                    fontSize={9.5}
                    fill={color}
                    style={{ pointerEvents: 'none', userSelect: 'none' }}
                  >
                    {edge.type === 'transfer' ? `资金 ×${edge.weight}` : `×${edge.weight}`}
                  </text>
                ) : null}
              </g>
            )
          })}
          {cards.map((card) => {
            const role = roleStyle(card.role)
            const suspicion = suspicionStyle(card.suspicion_top)
            const active = selected === card.key
            const dimmed = neighbours !== undefined && !neighbours.has(card.key)
            const accent = card.role === 'owner' ? '#ffffff' : suspicion.color
            const titleBudget = card.w - (card.hub ? 34 : 20)
            const subtitleParts = [
              card.aliases[0] ?? (card.anchors[0] ?? ''),
              card.hub ? `${card.clue_count} 线索` : '',
              card.cross_task === true ? `${card.tasks.length} 包` : '',
            ].filter(part => part.length > 0)
            return (
              <g
                key={card.key}
                transform={`translate(${card.x},${card.y})`}
                style={{ cursor: 'pointer', opacity: dimmed ? 0.22 : 1 }}
                onPointerDown={(event) => beginCardDrag(event, card.key)}
                onPointerMove={onDrag}
                onPointerUp={(event) => {
                  const drag = dragRef.current
                  endDrag()
                  event.stopPropagation()
                  if (drag?.key === card.key && drag.moved) return
                  setSelected(previous => (previous === card.key ? undefined : card.key))
                }}
                onPointerEnter={() => setHovered(card.key)}
                onPointerLeave={() => setHovered(undefined)}
                onDoubleClick={(event) => { event.stopPropagation(); focusNode(card.key) }}
              >
                {dotMode ? (
                  <>
                    <circle
                      r={(card.hub ? 6.5 : Math.min(4.6, 2.2 + Math.log2(1 + card.degree) * 1.0)) / Math.max(0.45, view.k)}
                      fill={card.role === 'owner' ? '#c0392b' : (card.role === 'person' ? (suspicion.color === '#cbd5e1' ? '#64748b' : suspicion.color) : role.fill)}
                      stroke="#ffffff"
                      strokeWidth={1.1 / view.k}
                      fillOpacity={card.role === 'person' ? 0.85 : 1}
                    />
                    {card.hub && namedHubs.has(card.key) ? (
                      <text
                        textAnchor="middle"
                        y={-12 / view.k}
                        fontSize={11.5 / view.k}
                        fontWeight={600}
                        fill="#0f172a"
                        style={{ pointerEvents: 'none', userSelect: 'none', paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 / view.k }}
                      >
                        {card.label}
                      </text>
                    ) : null}
                  </>
                ) : (
                  <>
                <rect
                  x={-card.w / 2}
                  y={-card.h / 2}
                  width={card.w}
                  height={card.h}
                  rx={card.hub ? 9 : 15}
                  fill={role.fill}
                  stroke={active ? '#2563eb' : (card.cross_task === true ? '#9333ea' : 'rgba(15,23,42,0.12)')}
                  strokeWidth={active ? 2.4 : (card.cross_task === true ? 1.8 : 1)}
                  strokeDasharray={card.cross_task === true && !active ? '5 3' : undefined}
                  filter="url(#card-shadow)"
                />
                <rect
                  x={-card.w / 2 + 1}
                  y={-card.h / 2 + 6}
                  width={3}
                  height={card.h - 12}
                  rx={1.5}
                  fill={accent}
                  opacity={card.role === 'owner' ? 0 : 0.9}
                />
                <text
                  x={-card.w / 2 + 11}
                  y={card.hub ? -4 : 4}
                  fontSize={card.hub ? 12.5 : 11.5}
                  fontWeight={card.hub ? 700 : 500}
                  fill={role.ink}
                  style={{ pointerEvents: 'none', userSelect: 'none' }}
                >
                  {clipText(card.label.length > 0 ? card.label : '未命名主体', titleBudget, card.hub ? 12.5 : 11.5)}
                </text>
                {card.hub ? (
                  <text
                    x={-card.w / 2 + 11}
                    y={14}
                    fontSize={9.5}
                    fill={role.sub}
                    style={{ pointerEvents: 'none', userSelect: 'none' }}
                  >
                    {clipText(subtitleParts.join(' · '), titleBudget, 9.5)}
                  </text>
                ) : null}
                {card.hub && card.clue_count > 0 ? (
                  <g transform={`translate(${card.w / 2 - 12},${-card.h / 2 + 11})`}>
                    <circle r={8.5} fill={card.role === 'owner' ? 'rgba(255,255,255,0.24)' : 'rgba(15,23,42,0.06)'} />
                    <text
                      textAnchor="middle"
                      y={3}
                      fontSize={8.5}
                      fill={role.ink}
                      style={{ pointerEvents: 'none', userSelect: 'none' }}
                    >
                      {card.clue_count > 99 ? '99+' : card.clue_count}
                    </text>
                  </g>
                ) : null}
                  </>
                )}
              </g>
            )
          })}
        </g>
      </svg>

      {/* Header + facet chips */}
      <div style={{
        position: 'absolute',
        top: 12,
        left: 14,
        right: 14,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
        pointerEvents: 'none',
      }}>
        <div style={{
          pointerEvents: 'auto',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          background: 'rgba(255,255,255,0.92)',
          border: '1px solid rgba(15,23,42,0.08)',
          borderRadius: 12,
          padding: '7px 12px',
          boxShadow: '0 2px 10px rgba(15,23,42,0.06)',
        }}>
          <b style={{ fontSize: 13.5 }}>关系图谱</b>
          <span style={{ fontSize: 11.5, color: '#64748b' }}>
            {visibleNodes.length}/{data.nodes.length} 主体 · {visibleEdges.length} 关系 · {data.tasks.length} 份检材
            {data.merged_anchors > 0 ? ` · 跨包归并 ${data.merged_anchors}` : ''}
          </span>
        </div>
        <div style={{ pointerEvents: 'auto' }}>
          <ScopePicker all={allTasks} value={taskIds} onChange={setPicked} floating
            open={scopeOpen} onOpenChange={setScopeOpen} />
        </div>
        <div style={{
          pointerEvents: 'auto',
          display: 'flex',
          gap: 6,
          flexWrap: 'wrap',
          background: 'rgba(255,255,255,0.92)',
          border: '1px solid rgba(15,23,42,0.08)',
          borderRadius: 12,
          padding: 5,
          boxShadow: '0 2px 10px rgba(15,23,42,0.06)',
        }}>
          <button
            type="button"
            onClick={() => { setActiveKinds([]); setSelected(undefined) }}
            style={chipStyle(activeKinds.length === 0, '#0f172a')}
          >
            全部
          </button>
          {KINDS.map((kind) => {
            const count = data.kinds.find(item => item.key === kind.key)?.edges ?? 0
            if (count === 0) return null
            const on = activeKinds.includes(kind.key)
            return (
              <button
                key={kind.key}
                type="button"
                onClick={() => toggleKind(kind.key)}
                style={chipStyle(on, kind.color)}
              >
                <span style={{
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  background: kind.color,
                  display: 'inline-block',
                  marginRight: 5,
                }}
                />
                {kind.label}
                <span style={{ opacity: 0.6, marginLeft: 4 }}>{count}</span>
              </button>
            )
          })}
          <button
            type="button"
            onClick={() => setLean(previous => !previous)}
            style={chipStyle(lean, '#0f172a')}
            title="精简视图只保留有两条以上关系的主体，可切到全部"
          >
            {lean ? `前 ${visibleNodes.length} / ${data.nodes.length}` : `全部 ${data.nodes.length}`}
          </button>
          {isolatedCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowIsolated(previous => !previous)}
              style={chipStyle(showIsolated, '#64748b')}
            >
              孤立主体 {isolatedCount}
            </button>
          ) : null}
        </div>
      </div>

      {/* Search */}
      <div style={{ position: 'absolute', top: 62, left: 14, pointerEvents: 'auto' }}>
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          background: 'rgba(255,255,255,0.94)',
          border: '1px solid rgba(15,23,42,0.1)',
          borderRadius: 10,
          padding: '5px 9px',
          boxShadow: '0 2px 10px rgba(15,23,42,0.05)',
        }}>
          <span style={{ fontSize: 11.5, color: '#94a3b8' }}>定位主体</span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && searchHit !== undefined) focusNode(searchHit.key)
              if (event.key === 'Escape') setQuery('')
            }}
            placeholder="姓名 / wxid / 手机号"
            style={{
              border: 'none',
              outline: 'none',
              background: 'transparent',
              fontSize: 12,
              width: 150,
              color: '#0f172a',
            }}
          />
          {query.trim().length > 0 ? (
            <span style={{ fontSize: 11, color: searchHit === undefined ? '#b91c1c' : '#0f766e' }}>
              {searchHit === undefined ? '无匹配' : '回车跳转'}
            </span>
          ) : null}
        </div>
      </div>

      {/* Legend */}
      <div style={{
        position: 'absolute',
        bottom: 12,
        left: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        background: 'rgba(255,255,255,0.92)',
        border: '1px solid rgba(15,23,42,0.08)',
        borderRadius: 10,
        padding: '8px 10px',
        fontSize: 10.5,
        color: '#475569',
        boxShadow: '0 2px 10px rgba(15,23,42,0.05)',
      }}>
        <div style={{ display: 'flex', gap: 10 }}>
          {(['owner', 'person', 'group', 'account'] as const).map(roleKey => (
            <span key={roleKey} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{
                width: 10,
                height: 10,
                borderRadius: 3,
                background: roleStyle(roleKey).fill,
                border: '1px solid rgba(15,23,42,0.18)',
                display: 'inline-block',
              }}
              />
              {roleStyle(roleKey).label}
            </span>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <span>实线=同现关系</span>
          <span style={{ color: KIND_COLOR.fund }}>资金箭头=转出方向</span>
          <span style={{ color: '#9333ea' }}>虚线=跨包</span>
        </div>
        <div style={{ color: '#94a3b8' }}>滚轮缩放 · 拖拽平移 · 双击放大 · 拖动卡片可手动摆位</div>
      </div>

      {/* Zoom controls */}
      <div style={{
        position: 'absolute',
        right: selected === undefined ? 14 : 372,
        bottom: 12,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        transition: 'right 160ms ease',
      }}>
        {[
          { label: '+', title: '放大', act: () => setView(v => ({ ...v, k: clamp(v.k * 1.3, MIN_ZOOM, MAX_ZOOM) })) },
          { label: '−', title: '缩小', act: () => setView(v => ({ ...v, k: clamp(v.k / 1.3, MIN_ZOOM, MAX_ZOOM) })) },
          { label: '⊡', title: '适应画布', act: () => fitToView(cards) },
          { label: '1:1', title: '原始比例', act: () => setView({ k: 1, tx: size.w / 2, ty: size.h / 2 }) },
        ].map(item => (
          <button
            key={item.label}
            type="button"
            title={item.title}
            onClick={item.act}
            style={{
              width: 32,
              height: 30,
              borderRadius: 8,
              border: '1px solid rgba(15,23,42,0.1)',
              background: 'rgba(255,255,255,0.94)',
              color: '#334155',
              fontSize: item.label === '1:1' ? 10 : 15,
              cursor: 'pointer',
              boxShadow: '0 2px 8px rgba(15,23,42,0.06)',
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Detail drawer over the canvas (never squeezes it) */}
      {selectedNode === undefined ? null : (
        <div style={{
          position: 'absolute',
          top: 12,
          right: 12,
          bottom: 12,
          width: 348,
          background: 'rgba(255,255,255,0.97)',
          border: '1px solid rgba(15,23,42,0.1)',
          borderRadius: 14,
          boxShadow: '0 8px 28px rgba(15,23,42,0.14)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}>
          <div style={{
            padding: '12px 14px 10px',
            borderBottom: '1px solid rgba(15,23,42,0.07)',
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <b style={{ fontSize: 14.5, color: '#0f172a' }}>{selectedNode.label}</b>
                <span style={tagStyle(roleStyle(selectedNode.role).fill, roleStyle(selectedNode.role).ink)}>
                  {roleStyle(selectedNode.role).label}
                </span>
                <span style={tagStyle('transparent', suspicionStyle(selectedNode.suspicion_top).color)}>
                  {suspicionStyle(selectedNode.suspicion_top).label}
                </span>
                {selectedNode.cross_task === true ? (
                  <span style={tagStyle('#f3e8ff', '#7e22ce')}>跨 {selectedNode.tasks.length} 包</span>
                ) : null}
              </div>
              <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 5, lineHeight: 1.55 }}>
                {selectedNode.clue_count} 条线索 · {relations.length} 条关系
                {selectedNode.anchors.length > 0 ? ` · ${selectedNode.anchors.join('、')}` : ''}
                {selectedNode.aliases.length > 0 ? ` · 又称 ${selectedNode.aliases.join('、')}` : ''}
              </div>
              <div style={{ display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
                {selectedNode.kinds.map((kind) => (
                  <span key={kind} style={tagStyle('rgba(15,23,42,0.05)', KIND_COLOR[kind] ?? '#475569')}>
                    {KINDS.find(item => item.key === kind)?.label ?? kind}
                  </span>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelected(undefined)}
              style={{
                border: 'none',
                background: 'transparent',
                color: '#94a3b8',
                fontSize: 16,
                cursor: 'pointer',
                lineHeight: 1,
                padding: 2,
              }}
            >
              ×
            </button>
          </div>
          <div style={{ flex: 1, overflow: 'auto', padding: '10px 14px 14px' }}>
            <div style={{ fontSize: 11.5, color: '#94a3b8', marginBottom: 6 }}>关联主体</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 12 }}>
              {relations.slice(0, 12).map((edge) => {
                const otherKey = edge.a === selected ? edge.b : edge.a
                const other = data.nodes.find(node => node.key === otherKey)
                if (other === undefined) return null
                const primary = edge.kinds[0] ?? 'other'
                return (
                  <button
                    key={`${edge.a}-${edge.b}`}
                    type="button"
                    onClick={() => focusNode(otherKey)}
                    style={{
                      textAlign: 'left',
                      border: '1px solid rgba(15,23,42,0.07)',
                      background: '#fff',
                      borderRadius: 8,
                      padding: '6px 9px',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <span style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      background: KIND_COLOR[primary] ?? '#94a3b8',
                      flexShrink: 0,
                    }}
                    />
                    <span style={{ flex: 1, fontSize: 12, color: '#1e293b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {other.label}
                    </span>
                    <span style={{ fontSize: 10.5, color: '#94a3b8' }}>
                      {edge.type === 'transfer' ? '资金' : '同现'} ×{edge.weight}
                    </span>
                  </button>
                )
              })}
              {relations.length === 0 ? (
                <div style={{ fontSize: 11.5, color: '#94a3b8' }}>当前维度下没有关系</div>
              ) : null}
            </div>
            <div style={{ fontSize: 11.5, color: '#94a3b8', marginBottom: 6 }}>
              支撑线索（{selectedNode.clue_count} 条中最近 {selectedNode.clue_refs.length} 条）
            </div>
            {cluesLoading ? <div style={{ fontSize: 11.5, color: '#94a3b8' }}>加载中…</div> : null}
            {clues.map((clue) => (
              <div
                key={`${clue.task}-${clue.id}`}
                style={{
                  borderLeft: `3px solid ${KIND_COLOR[clue.type === '资金异常' ? 'fund' : 'social'] ?? '#cbd5e1'}`,
                  background: '#f8fafc',
                  borderRadius: '0 8px 8px 0',
                  padding: '7px 9px',
                  marginBottom: 6,
                }}
              >
                <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', marginBottom: 3 }}>
                  <span style={{ fontSize: 10.5, color: '#0369a1' }}>{clue.type}</span>
                  <span style={{ fontSize: 10, color: suspicionStyle(clue.suspicion).color }}>
                    {suspicionStyle(clue.suspicion).label}
                  </span>
                  <span style={{ fontSize: 10, color: '#94a3b8', marginLeft: 'auto' }}>
                    {clue.grade}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: '#334155', lineHeight: 1.6 }}>
                  {clue.narrative.length > 190 ? `${clue.narrative.slice(0, 190)}…` : clue.narrative}
                </div>
              </div>
            ))}
            {!cluesLoading && clues.length === 0 ? (
              <div style={{ fontSize: 11.5, color: '#94a3b8' }}>该主体暂无可回取线索</div>
            ) : null}
          </div>
          {selectedCard === undefined ? null : (
            <div style={{
              borderTop: '1px solid rgba(15,23,42,0.07)',
              padding: '8px 14px',
              fontSize: 10.5,
              color: '#94a3b8',
            }}>
              双击卡片可聚焦到该主体 · 拖动卡片可手动摆位
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function chipStyle(active: boolean, color: string): CSSProperties {
  return {
    border: active ? `1px solid ${color}` : '1px solid rgba(15,23,42,0.1)',
    background: active ? `${color}14` : '#fff',
    color: active ? color : '#475569',
    borderRadius: 8,
    padding: '4px 9px',
    fontSize: 11.5,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    fontWeight: active ? 600 : 400,
    lineHeight: 1.4,
  }
}

function tagStyle(background: string, color: string): CSSProperties {
  return {
    background,
    color,
    border: `1px solid ${color}33`,
    borderRadius: 6,
    padding: '1px 5px',
    fontSize: 10,
    lineHeight: 1.5,
    whiteSpace: 'nowrap',
  }
}
