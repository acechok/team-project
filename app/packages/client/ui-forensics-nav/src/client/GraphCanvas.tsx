/**
 * 画布层：把布局结果画成 SVG（W3 / W4 / W12.3 / W12.4）。
 *
 * 三条编码通道各管一件事，互不抢占：
 *   形状 → 这是什么（人/群/账号/设备）
 *   描边色 + 虚实 → 多可疑、多可靠
 *   线的线型 + 粗细 → 什么关系、多少次
 * 之前所有信息都往颜色上堆（六种关系六种色相），红绿色盲下 fund/crime 分不开，
 * 现在色相只留三档，维度交给线型。
 */

import type { ReactNode } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { ScaleTier } from './graph/copy'
import { clipText } from './graph/layout'
import type { ZoneLabel } from './graph/layout'
import {
  C, DASH, TYPE,
  kindStyle, primaryKind, proofOf, roleStyle, shapeGeometry, suspicionStyle, PROOF,
} from './graph/theme'
import type { ShapeKey } from './graph/theme'
import type { CardNode, ClusterBox, GraphEdge } from './graph/types'

export type ZoomTier = 'dot' | 'pill' | 'card'

/** 边标签上的关系短名：'资金 3 次' 比 '资金往来 3 次' 短一半，也不占线。 */
const KIND_SHORT: Record<string, string> = {
  fund: '资金',
  crime: '涉案',
  social: '社交',
  call: '通话',
  place: '场所',
  asset: '账号',
  other: '关联',
}

export interface Viewport {
  k: number
  tx: number
  ty: number
}

export interface GraphCanvasProps {
  cards: CardNode[]
  boxes: ClusterBox[]
  /** 径向布局的分区标题；网格布局下为空数组。 */
  zones?: readonly ZoneLabel[]
  edges: GraphEdge[]
  view: Viewport
  tier: ScaleTier
  focus?: string | undefined
  selected?: string | undefined
  flashKey?: string | undefined
  neighbours?: Set<string> | undefined
  /** 筛选命中的主体（淡出，不移除）。 */
  dimmedNodes?: Set<string>
  /** 时间范围外的关系（淡出）。 */
  dimmedEdges?: Set<string>
  /** W6.3 路径上的主体：一旦给定，路径外的一切淡出。 */
  pathNodes?: Set<string> | undefined
  /** W6.3 路径上的关系 key（`a>b`）。 */
  pathEdges?: Set<string> | undefined
  /** 折叠的团伙：只画主力，其余留白，双击展开。 */
  collapsed: Set<number>
  reducedMotion: boolean
  onCardDown: (key: string, event: ReactPointerEvent<SVGGElement>) => void
  onCardMove: (event: ReactPointerEvent<SVGGElement>) => void
  onCardUp: (key: string, event: ReactPointerEvent<SVGGElement>) => void
  onCardEnter: (key: string, event: { clientX: number, clientY: number }) => void
  onCardLeave: () => void
  onCardFocus: (key: string) => void
  onCardBlur: () => void
  onEdgeEnter: (edge: GraphEdge, event: { clientX: number, clientY: number }) => void
  onEdgeMove: (edge: GraphEdge, event: { clientX: number, clientY: number }) => void
  onEdgeLeave: () => void
  onEdgeClick: (edge: GraphEdge) => void
  onBoxToggle: (cluster: number) => void
}

/** 缩放档：小于 0.35 退成点，0.35–0.7 胶囊，再往上按规模档。 */
export function zoomTierOf(k: number): ZoomTier {
  if (k < 0.35) return 'dot'
  if (k < 0.7) return 'pill'
  return 'card'
}

function tierRank(tier: ScaleTier): number {
  return tier === 'card' ? 2 : 1
}

function zoomRank(tier: ZoomTier): number {
  return tier === 'card' ? 2 : tier === 'pill' ? 1 : 0
}

/** 卡片描边：证据状态定虚实，可疑度定颜色。 */
function borderPoint(
  from: { x: number, y: number },
  to: { x: number, y: number },
  card: { w: number, h: number },
): { x: number, y: number } {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (dx === 0 && dy === 0) return from
  // W12.4：端点内缩 8px，箭头不再插进卡片边缘。
  const halfWidth = card.w / 2 + 8
  const halfHeight = card.h / 2 + 8
  const scale = 1 / Math.max(Math.abs(dx) / halfWidth, Math.abs(dy) / halfHeight)
  return { x: from.x + dx * scale, y: from.y + dy * scale }
}

function arrowPath(
  from: { x: number, y: number },
  to: { x: number, y: number },
  size: number,
): string {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < size * 1.4) return ''
  const ux = dx / length
  const uy = dy / length
  const baseX = to.x - ux * size
  const baseY = to.y - uy * size
  const half = size * 0.42
  return `M ${to.x} ${to.y} L ${baseX - uy * half} ${baseY + ux * half} L ${baseX + uy * half} ${baseY - ux * half} Z`
}

/** 线宽三档（屏幕像素，除以 k 抵消缩放）。 */
function strokeWidthOf(weight: number): number {
  if (weight >= 5) return 2.6
  if (weight >= 2) return 1.8
  return 1.2
}

type Point = { x: number, y: number }

/** 二次贝塞尔上 t 处的点。 */
function pointAt(start: Point, end: Point, bend: number, t: number): Point {
  const mx = (start.x + end.x) / 2 - (end.y - start.y) * bend
  const my = (start.y + end.y) / 2 + (end.x - start.x) * bend
  const mt = 1 - t
  return {
    x: mt * mt * start.x + 2 * mt * t * mx + t * t * end.x,
    y: mt * mt * start.y + 2 * mt * t * my + t * t * end.y,
  }
}

/**
 * W12.4 这条弧会不会从别人的卡片上压过去。
 * 只看中段三个采样点：端点附近必然贴着两端的卡片，看了没有意义。
 */
function clearsCards(
  start: Point,
  end: Point,
  bend: number,
  obstacles: readonly CardNode[],
  aKey: string,
  bKey: string,
): boolean {
  for (const t of [0.34, 0.5, 0.66]) {
    const at = pointAt(start, end, bend, t)
    for (const card of obstacles) {
      if (card.key === aKey || card.key === bKey) continue
      if (Math.abs(at.x - card.x) < card.w / 2 + 5 && Math.abs(at.y - card.y) < card.h / 2 + 5) {
        return false
      }
    }
  }
  return true
}

/**
 * 在几个候选弧度里挑一条不压卡片的。默认弧度压到人就翻向另一侧、再不行
 * 就加大弧度；都不行就退回默认——宁可线穿一张卡，也不要扭成看不懂的S形。
 */
function pickBend(
  start: Point,
  end: Point,
  bend: number,
  obstacles: readonly CardNode[],
  aKey: string,
  bKey: string,
): number {
  if (obstacles.length === 0) return bend
  // 两端本来就挨着时，弧再怎么绕都会擦到邻座，白算。
  if (Math.hypot(end.x - start.x, end.y - start.y) < 130) return bend
  if (clearsCards(start, end, bend, obstacles, aKey, bKey)) return bend
  for (const factor of [-2.1, 2.7, -3.4]) {
    const candidate = bend * factor
    if (clearsCards(start, end, candidate, obstacles, aKey, bKey)) return candidate
  }
  return bend
}

export function GraphCanvas(props: GraphCanvasProps): ReactNode {
  const {
    cards, boxes, zones, edges, view, tier, focus, selected, flashKey,
    neighbours, dimmedNodes, dimmedEdges, pathNodes, pathEdges, collapsed, reducedMotion,
  } = props
  const zoomTier = zoomTierOf(view.k)
  const cardByKey = new Map(cards.map(card => [card.key, card] as const))
  const hidden = new Set<string>()
  for (const card of cards) {
    if (!collapsed.has(card.cluster)) continue
    const box = boxes.find(item => item.id === card.cluster)
    if (box !== undefined && box.hubKey !== card.key) hidden.add(card.key)
  }
  const transition = reducedMotion ? undefined : `opacity 160ms ease, fill 160ms ease`
  // 障碍只在小规模（卡片档）时参与计算：300 个主体时每条线都去试避让，
  // 一帧要几十万次矩形比较，而且那时卡片已经缩成胶囊，避让的收益也很小。
  const obstacles = cards.length <= 120 ? cards.filter(card => !hidden.has(card.key)) : []

  return (
    <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`}>
        {/* 径向布局的分区：淡色底框 + 标题。把"这一列的人和机主是什么方向的
            往来"写在框顶。只写方向事实（谁指向谁），不写"上游/供应商"这类
            线索里没有的定性。 */}
        {(zones ?? []).map((zone) => {
          const tone = zone.id === 'out' ? C.warn : zone.id === 'in' ? C.accent : C.mute
          return (
            <g key={`zone-${zone.id}`} data-zone={zone.id} style={{ pointerEvents: 'none' }}>
              <rect
                x={zone.x - zone.w / 2}
                y={zone.y - zone.h / 2}
                width={zone.w}
                height={zone.h}
                rx={18}
                fill={`${tone}0a`}
                stroke={`${tone}33`}
                strokeWidth={1 / Math.max(0.5, view.k)}
                strokeDasharray={`${6 / Math.max(0.5, view.k)} ${5 / Math.max(0.5, view.k)}`}
              />
              <text
                x={zone.x - zone.w / 2 + 16}
                y={zone.y - zone.h / 2 + 22}
                fontSize={TYPE.caption}
                fontWeight={600}
                fill={tone}
                style={{ userSelect: 'none' }}
              >
                {zone.label}
              </text>
              <text
                x={zone.x - zone.w / 2 + 16}
                y={zone.y - zone.h / 2 + 38}
                fontSize={TYPE.micro}
                fill={C.mute}
                opacity={0.9}
                style={{ userSelect: 'none' }}
              >
                {zone.hint}
              </text>
            </g>
          )
        })}

        {/* W5.3 团伙色块：画在卡片下面，先给"这一片是一伙的"一个边界。
            措辞刻意写「周边」而不是「团伙」：色块只是按关系紧密度自动分组，
            真实数据里被害方知情人会因为"与机主有一次通话"被并进来，写成
            「机主团伙 · 14 人」就是把一次通话读成了同伙认定。 */}
        {boxes.map((box) => {
          const folded = collapsed.has(box.id)
          return (
            <g key={`box-${box.id}`} data-cluster={box.id}>
              <rect
                x={box.x - box.w / 2}
                y={box.y - box.h / 2}
                width={box.w}
                height={box.h}
                rx={16}
                fill={folded ? 'rgba(148,163,184,0.06)' : 'rgba(100,116,139,0.055)'}
                stroke="rgba(100,116,139,0.18)"
                strokeWidth={1 / Math.max(0.5, view.k)}
                strokeDasharray={`${5 / Math.max(0.5, view.k)} ${4 / Math.max(0.5, view.k)}`}
                style={{ cursor: 'pointer' }}
                onDoubleClick={(event) => { event.stopPropagation(); props.onBoxToggle(box.id) }}
              />
            </g>
          )
        })}

        {edges.map((edge, index) => {
          if (hidden.has(edge.a) || hidden.has(edge.b)) return null
          const from = cardByKey.get(edge.a)
          const to = cardByKey.get(edge.b)
          if (from === undefined || to === undefined) return null
          const primary = primaryKind(edge.kinds)
          const kind = kindStyle(primary)
          const edgeKey = `${edge.a}>${edge.b}`
          const onPath = pathEdges?.has(edgeKey) === true
          const related = focus === undefined || edge.a === focus || edge.b === focus
          const filtered = dimmedEdges?.has(edgeKey) === true
          // 路径模式下淡出规则整体接管：不走这条路径的一切都退到背景，
          // 否则"路径高亮"会被原本的筛选淡出一层层叠加成看不见。
          const dim = pathEdges !== undefined
            ? !onPath
            : (filtered || (focus !== undefined && !related))
          const start = borderPoint(from, to, from)
          const end = borderPoint(to, from, to)
          // 粗线拉直一点：线宽越大，弧线越容易看着抖。
          const bend = pickBend(
            start, end,
            0.07 - Math.min(0.035, edge.weight * 0.004),
            obstacles, edge.a, edge.b,
          )
          const mx = (start.x + end.x) / 2 - (end.y - start.y) * bend
          const my = (start.y + end.y) / 2 + (end.x - start.x) * bend
          // 线型先表达证据档，再退回关系维度：推断边一律点线（且压暗），接触边
          // 一律实线，其余仍按维度。颜色只表达维度，档位靠线型——灰度打印和
          // 红绿色盲场景下颜色本来就靠不住。
          const dash = edge.tier === 'inference'
            ? DASH.dot
            : (edge.tier === 'contact' || edge.type === 'transfer' ? DASH.solid : kind.dash)
          const baseWidth = strokeWidthOf(edge.weight)
          const width = (onPath ? Math.max(baseWidth, 2.4) : baseWidth) / Math.max(0.5, view.k)
          const path = `M ${start.x} ${start.y} Q ${mx} ${my} ${end.x} ${end.y}`
          const showArrow = edge.type === 'transfer' && (onPath || view.k >= 0.45)
          const arrowSize = 7.5 / Math.max(0.5, view.k)
          // 未聚焦时只给"粗线"标次数：首屏每条线都挂字会盖住关系本身，
          // 聚焦某人时才把他身上的每条关系都标出来。路径上的线例外——那是正在
          // 被追问的那几句话，次数必须看得见。
          const labelFloor = focus === undefined ? 2 : 1
          const showLabel = onPath
            ? view.k >= 0.4
            : (related && edge.weight >= labelFloor && view.k >= 0.5)
          // 标签贴在线上的真实位置（二次曲线的 t=0.5），不是控制点——用控制点
          // 会让字飘在线外侧，读者分不清它属于哪条线。
          const at = pointAt(start, end, bend, 0.5)
          return (
            <g
              key={`${edge.a}|${edge.b}|${index}`}
              data-edge={edgeKey}
              data-edge-kind={primary}
              data-path={onPath ? '1' : undefined}
              style={{ opacity: dim ? 0.1 : (edge.tier === 'inference' ? 0.55 : 1), transition }}
            >
              {/* 透明命中带：线太细点不中，靠 14px 宽的透明路径接管指针 */}
              <path
                d={path}
                fill="none"
                stroke="transparent"
                strokeWidth={14 / Math.max(0.5, view.k)}
                style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                onPointerEnter={(event) => props.onEdgeEnter(edge, event)}
                onPointerMove={(event) => props.onEdgeMove(edge, event)}
                onPointerLeave={props.onEdgeLeave}
                onClick={(event) => { event.stopPropagation(); props.onEdgeClick(edge) }}
              />
              {/* 路径高亮：同色加宽垫底，比换一种颜色更不容易被误读成"另一类关系" */}
              {onPath ? (
                <path
                  d={path}
                  fill="none"
                  stroke={kind.tone}
                  strokeOpacity={0.24}
                  strokeWidth={width + 7 / Math.max(0.5, view.k)}
                  strokeLinecap="round"
                />
              ) : null}
              <path
                d={path}
                fill="none"
                stroke={kind.tone}
                strokeOpacity={onPath
                  ? 1
                  : (focus === undefined
                    ? Math.min(0.62, 0.18 + Math.log2(1 + edge.weight) * 0.12)
                    : 0.92)}
                strokeWidth={width}
                strokeDasharray={dash}
                strokeLinecap="round"
              />
              {showArrow ? (
                <>
                  {(edge.dir === 'ab' || edge.dir === 'both') ? (
                    <path d={arrowPath(start, end, arrowSize)} fill={kind.tone} opacity={0.92} />
                  ) : null}
                  {(edge.dir === 'ba' || edge.dir === 'both') ? (
                    <path d={arrowPath(end, start, arrowSize)} fill={kind.tone} opacity={0.92} />
                  ) : null}
                </>
              ) : null}
              {/* 跨检材：中点一枚"桥"标记，不占用虚实通道 */}
              {edge.cross_task === true && view.k >= 0.4 ? (
                <g transform={`translate(${(start.x + end.x) / 2},${(start.y + end.y) / 2})`}>
                  <circle r={4.4 / Math.max(0.55, view.k)} fill="#ffffff" stroke={kind.tone}
                    strokeWidth={1.2 / Math.max(0.55, view.k)} />
                  <circle r={1.5 / Math.max(0.55, view.k)} fill={kind.tone} />
                </g>
              ) : null}
              {showLabel ? (
                <text
                  x={at.x}
                  y={at.y - 5}
                  textAnchor="middle"
                  fontSize={TYPE.micro}
                  fill={kind.tone}
                  style={{ pointerEvents: 'none', userSelect: 'none', paintOrder: 'stroke', stroke: '#fff', strokeWidth: 3 / Math.max(0.5, view.k), strokeLinejoin: 'round' }}
                >
                  {`${KIND_SHORT[primary] ?? '关联'} ${edge.weight} 次`}
                </text>
              ) : null}
            </g>
          )
        })}

        {cards.map((card) => {
          if (hidden.has(card.key)) return null
          const role = roleStyle(card.role)
          const suspicion = suspicionStyle(card.suspicion_top)
          const proof = PROOF[proofOf(card)]
          const onPath = pathNodes?.has(card.key) === true
          const active = selected === card.key || flashKey === card.key
          const isFocus = focus === card.key
          const filtered = dimmedNodes?.has(card.key) === true
          // 路径模式下"不在路径上"就淡出，不再叠加其他淡出条件。
          const dimmed = pathNodes !== undefined
            ? !onPath
            : (filtered || (neighbours !== undefined && !neighbours.has(card.key)))
          // W4.1：焦点及其一跳邻域在任何缩放下都保留卡片。
          // 其余取"规模档"和"缩放档"里更保守的那个——300 个主体放大后如果
          // 全画成卡片，会立刻挤成一团，规模档必须压得住缩放档。
          // 路径上的主体同理：正在被追问的那几个人必须能读出名字。
          const inFocusGroup = onPath || (focus !== undefined
            && (card.key === focus || (neighbours?.has(card.key) === true)))
          const scaleTierZoom: ZoomTier = tier === 'card' ? 'card' : 'pill'
          const localTier: ZoomTier = inFocusGroup
            ? 'card'
            : (zoomRank(zoomTier) < zoomRank(scaleTierZoom) ? zoomTier : scaleTierZoom)
          const shape = shapeGeometry(role.shape, card.w, card.h)
          const titleSize = tierRank(tier) >= 2 ? TYPE.body : TYPE.caption
          // 右上角有线索数徽标，标题预算要给它让出位置，否则长名字会压到圆圈上。
          const titleBudget = card.w - (card.hub ? 34 : 20)
          return (
            <g
              key={card.key}
              data-card-key={card.key}
              data-shape={role.shape}
              transform={`translate(${card.x},${card.y})`}
              tabIndex={0}
              role="button"
              aria-label={`${card.label}，${role.label}，${suspicion.label}，${card.clue_count} 条线索`}
              style={{ cursor: 'pointer', opacity: dimmed ? 0.34 : 1, transition, outline: 'none' }}
              onPointerDown={(event) => props.onCardDown(card.key, event)}
              onPointerMove={props.onCardMove}
              onPointerUp={(event) => props.onCardUp(card.key, event)}
              onPointerEnter={(event) => props.onCardEnter(card.key, event)}
              onPointerLeave={props.onCardLeave}
              onFocus={() => props.onCardFocus(card.key)}
              onBlur={props.onCardBlur}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  props.onCardFocus(card.key)
                }
              }}
            >
              {localTier === 'dot' ? (
                <>
                  <circle
                    r={(card.hub ? 7 : Math.min(4.8, 2.2 + Math.log2(1 + card.degree))) / Math.max(0.45, view.k)}
                    fill={role.fill}
                    stroke={active ? C.accent : '#ffffff'}
                    strokeWidth={(active ? 2.4 : 1.2) / Math.max(0.45, view.k)}
                    fillOpacity={card.role === 'owner' ? 1 : 0.9}
                  />
                  {(isFocus || card.hub) && view.k >= 0.22 ? (
                    <text
                      textAnchor="middle"
                      y={-13 / view.k}
                      fontSize={TYPE.caption / view.k}
                      fontWeight={600}
                      fill={C.ink}
                      style={{ pointerEvents: 'none', userSelect: 'none', paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 / view.k }}
                    >
                      {card.label}
                    </text>
                  ) : null}
                </>
              ) : localTier === 'pill' ? (
                <>
                  <ShapeBody shape={role.shape} geometry={shape} w={card.w} h={card.h}
                    fill={role.fill} stroke={active ? C.accent : suspicion.color}
                    dash={active ? undefined : proof.dash} width={active ? 2.4 : 1.5} />
                  <text
                    x={0}
                    y={3.4}
                    textAnchor="middle"
                    fontSize={TYPE.caption}
                    fontWeight={isFocus ? 700 : 500}
                    fill={role.ink}
                    style={{ pointerEvents: 'none', userSelect: 'none' }}
                  >
                    {clipText(card.label.length > 0 ? card.label : '未命名主体', card.w - 14, TYPE.caption)}
                  </text>
                </>
              ) : (
                <>
                  {/* 群组叠层：后面先垫一张淡卡，视觉上"一叠" */}
                  {role.shape === 'stack' ? (
                    <rect
                      x={-card.w / 2 + 4}
                      y={-card.h / 2 + 4}
                      width={card.w}
                      height={card.h}
                      rx={8}
                      fill={role.fill}
                      opacity={0.55}
                    />
                  ) : null}
                  <ShapeBody shape={role.shape} geometry={shape} w={card.w} h={card.h}
                    fill={role.fill}
                    stroke={active ? C.accent : suspicion.color}
                    dash={proof.dash}
                    width={active ? 2.6 : (card.hub ? 1.9 : 1.5)}
                    glow={active}
                    shadow />
                  {card.role !== 'owner' ? (
                    <rect
                      x={-card.w / 2 + 1}
                      y={-card.h / 2 + 8}
                      width={3}
                      height={card.h - 16}
                      rx={1.5}
                      fill={suspicion.color}
                      opacity={0.85}
                    />
                  ) : null}
                  <text
                    x={-card.w / 2 + 11}
                    y={card.h >= 56 ? -card.h / 2 + card.h * 0.30 : 4.4}
                    fontSize={card.h >= 56 ? titleSize : TYPE.caption}
                    fontWeight={card.hub ? 700 : 600}
                    fill={role.ink}
                    style={{ pointerEvents: 'none', userSelect: 'none' }}
                  >
                    {clipText(card.label.length > 0 ? card.label : '未命名主体', titleBudget, card.h >= 56 ? titleSize : TYPE.caption)}
                  </text>
                  {/* 第二行：身份标识。锚点（手机号/wxid）比"人员"两个字有用得多，
                      重名的人靠这一行才能分开。 */}
                  {card.h >= 56 ? (
                    <text
                      x={-card.w / 2 + 11}
                      y={-card.h / 2 + card.h * 0.55}
                      fontSize={TYPE.micro}
                      fill={role.sub}
                      style={{ pointerEvents: 'none', userSelect: 'none' }}
                    >
                      {clipText(identityOf(card), titleBudget - 6, TYPE.micro)}
                    </text>
                  ) : null}
                  {/* 第三行：这个人因什么事进来。有研判出的一句话就用它（比"社交联络"
                      这种分类名有用得多），没有才退到关系类型。 */}
                  {card.h >= 56 ? (
                    <text
                      x={-card.w / 2 + 11}
                      y={-card.h / 2 + card.h * 0.78}
                      fontSize={TYPE.micro}
                      fill={role.sub}
                      opacity={0.86}
                      style={{ pointerEvents: 'none', userSelect: 'none' }}
                    >
                      {clipText(noteOf(card), titleBudget - 6, TYPE.micro)}
                    </text>
                  ) : null}
                  {card.hub && card.clue_count > 0 ? (
                    <g transform={`translate(${card.w / 2 - 13},${-card.h / 2 + 12})`}>
                      <circle r={9} fill={card.role === 'owner' ? 'rgba(255,255,255,0.24)' : 'rgba(15,23,42,0.06)'} />
                      <text textAnchor="middle" y={3} fontSize={TYPE.micro} fill={role.ink}
                        style={{ pointerEvents: 'none', userSelect: 'none' }}>
                        {card.clue_count > 99 ? '99+' : card.clue_count}
                      </text>
                    </g>
                  ) : null}
                  {card.cross_task === true ? (
                    <g transform={`translate(${card.w / 2 - 10},${card.h / 2 - 9})`}>
                      <circle r={6.5} fill="#f3e8ff" stroke="#9333ea" strokeWidth={1} />
                      <text textAnchor="middle" y={2.6} fontSize={7.5} fill="#7e22ce"
                        style={{ pointerEvents: 'none', userSelect: 'none' }}>
                        {card.tasks.length}
                      </text>
                    </g>
                  ) : null}
                </>
              )}
            </g>
          )
        })}

        {/* 色块标题单独一层、画在卡片之后：标题是折叠开关，必须永远在最上层，
            否则被卡片盖住时点不到（实测密度高时几乎点不中）。 */}
        {boxes.map((box) => {
          const folded = collapsed.has(box.id)
          const label = folded
            ? `${box.label}周边 · 已折叠 ${box.size - 1} 人（点击展开）`
            : `${box.label}周边 · ${box.size} 人`
          return (
            <text
              key={`box-title-${box.id}`}
              data-cluster-title={box.id}
              x={box.x - box.w / 2 + 12}
              y={box.y - box.h / 2 + 16}
              fontSize={TYPE.micro}
              fill={folded ? C.accent : C.sub}
              fontWeight={600}
              style={{ pointerEvents: 'auto', cursor: 'pointer', userSelect: 'none' }}
              // 必须用 pointerdown：画布在 pointerdown 上抓拖拽并 setPointerCapture，
              // 走 click 的真实鼠标点会落到 svg 上，onClick 永不触发（DOM dispatch
              // 却能触发，所以自动化测试看不出这个差别）。
              onPointerDown={(event) => {
                event.stopPropagation()
                event.preventDefault()
                props.onBoxToggle(box.id)
              }}
            >
              {folded ? '▸ ' : '▾ '}
              {label}
            </text>
          )
        })}
    </g>
  )
}

/** 第二行身份：锚点优先（手机号/wxid 比"人员"两个字有用），没有才退角色。 */
function identityOf(card: CardNode): string {
  if (card.anchors.length > 0) return card.anchors[0] as string
  if (card.aliases.length > 0) return `又称 ${card.aliases[0]}`
  return roleStyle(card.role).label
}

/** 第三行一句话：研判写的 what 优先，没有才退关系类型。 */
function noteOf(card: CardNode): string {
  const note = String(card.note ?? '').trim()
  return note.length > 0 ? note : kindsOf(card)
}

/** 第三行：主要关系类型，最多两个——再多就成标签墙，读不进去。 */
function kindsOf(card: CardNode): string {
  const keys = card.kinds.slice(0, 2)
  if (keys.length === 0) return '暂无可归类的关系'
  return keys.map(key => kindStyle(key).label).join('·')
}

interface ShapeBodyProps {
  shape: string
  geometry: { rx: number, d?: string }
  w: number
  h: number
  fill: string
  stroke: string
  dash?: string | undefined
  width: number
  glow?: boolean | undefined
  shadow?: boolean | undefined
}

function ShapeBody(props: ShapeBodyProps): ReactNode {
  const { geometry, w, h, fill, stroke, dash, width, glow, shadow } = props
  const common = {
    fill,
    stroke,
    strokeWidth: width,
    strokeDasharray: dash,
    filter: glow ? 'url(#gp-glow)' : (shadow ? 'url(#gp-shadow)' : undefined),
  }
  if (geometry.rx < 0 && geometry.d !== undefined) {
    return <path d={geometry.d} {...common} strokeLinejoin="round" />
  }
  return <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={geometry.rx} {...common} />
}

/** 图例里的形状样例（小尺寸，与画布同源）。 */
export function ShapeSample({ shape, fill, ink }: { shape: string, fill: string, ink: string }): ReactNode {
  const w = 16
  const h = 11
  const geometry = shapeGeometry(shape as ShapeKey, w, h)
  return (
    <svg width={18} height={14} style={{ display: 'block', overflow: 'visible' }}>
      {geometry.rx < 0 && geometry.d !== undefined ? (
        <path d={geometry.d} fill={fill} stroke={ink} strokeOpacity={0.35} strokeWidth={1} />
      ) : (
        <rect x={-w / 2 + 1} y={-h / 2} width={w} height={h} rx={geometry.rx}
          fill={fill} stroke={ink} strokeOpacity={0.35} strokeWidth={1} />
      )}
    </svg>
  )
}

/** 图例里的线型样例。 */
export function LineSample({ dash, tone, width = 1.8 }: { dash?: string | undefined, tone: string, width?: number }): ReactNode {
  return (
    <svg width={24} height={8} style={{ display: 'block' }}>
      <line x1={0} y1={4} x2={24} y2={4} stroke={tone} strokeWidth={width} strokeDasharray={dash} />
    </svg>
  )
}
