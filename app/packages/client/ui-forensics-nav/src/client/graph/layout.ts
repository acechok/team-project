/**
 * 布局：团伙分块 + 块内网格 + 大块居中/小块外环（W5.2 / W5.3 / W8.1）。
 *
 * 旧实现是「按 hub 分扇区的同心环」，一个人带一圈联系人时看着还行，但遇到
 * 三个以上团伙就变成三团扇形互相压着，也没有任何"这是一伙"的边界。
 * 现在改成两级：先聚团伙，再在团伙内排网格——同一伙的人必然挨着，
 * 团伙之间的空隙就是视觉上的分界。
 *
 * 确定性：所有排序都有字典序兜底；没有随机数；relax 的迭代次数只与规模有关。
 */

import { TYPE } from './theme'
import type { ScaleTier } from './copy'
import { clusterGraph } from './cluster'
import type { CardNode, ClusterBox, GraphEdge, GraphNode } from './types'

export const BASE_GAP = 18
export const CLUSTER_PAD = 20
export const CLUSTER_TITLE = 22

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 粗略渲染宽度（CJK 1em，西文 0.56em）。 */
export function textWidth(text: string, size: number): number {
  let units = 0
  for (const ch of text) units += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.56
  return units * size
}

/** 按像素预算截断并加省略号。 */
export function clipText(text: string, budget: number, size: number): string {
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

/**
 * 卡片尺寸。三档：卡片（≤80 主体）/ 胶囊（80–200）/ 小胶囊（>200，抽样前）。
 * hub 是团伙里线索最多的人，卡片多两行副标题（身份标识 / 主要关系），
 * 高度从 32 提到 64——W13.1 名称三行制：重名时靠第二行区分，靠第三行
 * 判断"这个人是因什么事进来的"。
 */
export function cardSize(label: string, hub: boolean, tier: ScaleTier): { w: number, h: number } {
  if (tier !== 'card') {
    // 规模档也要能读出人名：10.5px 在缩放后基本糊掉，统一提到 11.5，
    // 宽度上限放到 150——超过 6 个汉字的名字才截断。
    const size = TYPE.caption
    const w = clamp(textWidth(label, size) + 20, 54, 150)
    return { w, h: tier === 'pill' ? 26 : 24 }
  }
  if (hub) {
    const w = clamp(textWidth(label, TYPE.body) + 36, 136, 236)
    return { w, h: 64 }
  }
  const w = clamp(textWidth(label, TYPE.caption) + 26, 74, 172)
  return { w, h: 32 }
}

export interface LayoutOptions {
  /** 上一帧坐标：命中的主体原地钉住，分面切换不漂移（W2.1）。 */
  seed?: Map<string, { x: number, y: number }> | undefined
  tier: ScaleTier
  /** 该簇只有 1 人时不画色块框（孤点加框只会更乱）。 */
  minBoxSize?: number
}

export interface LayoutResult {
  cards: CardNode[]
  boxes: ClusterBox[]
  clusters: number
  /** 径向布局的分区标题（机主→对方 / 对方→机主 / 联络与旁支）。 */
  zones: ZoneLabel[]
}

/**
 * 分区标题。径向布局里没有"团伙色块"，改由左中右三块区域承载
 * "这些人和机主是什么方向的往来"。文案只用方向事实（谁指向谁），
 * 不写"上游/下游/供应商"这类业务定性——线索里没有这句话。
 */
export interface ZoneLabel {
  id: 'out' | 'in' | 'peer'
  label: string
  hint: string
  /** 区域中心与尺寸（画淡色圆角底框 + 标题）。 */
  x: number
  y: number
  w: number
  h: number
}

/** 径向布局上限：超过这个主体数退回网格（左右两列会排到屏幕外）。 */
const RADIAL_MAX = 80
const RADIAL_W = 244
const RADIAL_H = 68
const RADIAL_OWNER_W = 252
const RADIAL_OWNER_H = 84
const RADIAL_ROW_GAP = 18
/** 中心卡右边缘到列中心线的距离。 */
const RADIAL_COL_GAP = 132

/**
 * 以机主为中心的两列布局（对齐"一图看懂"的读图习惯）。
 *
 * 旧布局的毛病不是线画得不好，是**没有中心**：机主和其余 13 个人一起塞进
 * 4×4 网格，连线要横穿别人的卡片，一眼看不出"谁和谁有关系"。径向布局把
 * 机主钉在正中，其余人按"钱/行为往哪个方向走"分列两侧：
 *
 *   左列 = 机主付出去 / 机主对对方实施（机主 → 对方）
 *   右列 = 对方付给机主 / 对方对机主实施（对方 → 机主）
 *   下方 = 只有通话社交、或者根本没和机主直接连上的旁支
 *
 * 列内按线索数降序，同数按 key 字典序——同一份数据每次打开位置一样。
 */
function radialLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  zonesOut: ZoneLabel[],
): LayoutResult {
  const owner = pickOwner(nodes, edges)
  const others = nodes.filter(node => node.key !== owner.key)
  const linkSide = new Map<string, 'out' | 'in' | 'peer'>()

  for (const edge of edges) {
    const aIsOwner = edge.a === owner.key
    const bIsOwner = edge.b === owner.key
    if (!aIsOwner && !bIsOwner) continue
    const other = aIsOwner ? edge.b : edge.a
    if (other === owner.key) continue
    // dir_count 的 ab 含义是"字典序靠前的 a 指向 b"，先换算成"机主发出多少、收到多少"。
    const sent = aIsOwner ? edge.dir_count.ab : edge.dir_count.ba
    const got = aIsOwner ? edge.dir_count.ba : edge.dir_count.ab
    // 只有"钱/行为"有方向语义；通话社交的双向计数不能读成"谁给谁"。
    const directional = edge.type === 'transfer' || edge.kinds.includes('fund') || edge.kinds.includes('crime')
    const side: 'out' | 'in' | 'peer' = directional
      ? (got > sent ? 'in' : 'out')
      : 'peer'
    // 同一对主体可能有多条边（资金 + 通话）：有向关系优先占位。
    const previous = linkSide.get(other)
    if (previous === undefined || (previous === 'peer' && side !== 'peer')) linkSide.set(other, side)
  }

  const order = (list: GraphNode[]): GraphNode[] => list.slice().sort((left, right) => {
    if (right.clue_count !== left.clue_count) return right.clue_count - left.clue_count
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
  })
  const outSide = order(others.filter(node => linkSide.get(node.key) === 'out'))
  const inSide = order(others.filter(node => linkSide.get(node.key) === 'in'))
  const peers = order(others.filter(node => (linkSide.get(node.key) ?? 'peer') === 'peer'))

  const make = (node: GraphNode, x: number, y: number, w: number, h: number, hub: boolean): CardNode => ({
    ...node,
    x, y, vx: 0, vy: 0, w, h,
    hub,
    pinned: false,
    // 径向布局没有关联圈：-1 不会命中任何折叠集合，卡片恒定显示。
    cluster: -1,
  })

  const cards: CardNode[] = []
  const ownerCard = make(owner, 0, 0, RADIAL_OWNER_W, RADIAL_OWNER_H, true)
  cards.push(ownerCard)

  const columnX = RADIAL_OWNER_W / 2 + RADIAL_COL_GAP + RADIAL_W / 2
  const placeColumn = (list: GraphNode[], sign: number, offsetY: number): number => {
    const stride = RADIAL_H + RADIAL_ROW_GAP
    const height = list.length > 0 ? list.length * stride - RADIAL_ROW_GAP : 0
    list.forEach((node, index) => {
      cards.push(make(node, sign * columnX, offsetY - height / 2 + index * stride + RADIAL_H / 2, RADIAL_W, RADIAL_H, false))
    })
    return height
  }

  // 无关系数据时（老线索没有 with_whom）不摆左右两列：那会把所有人塞进
  // 「机主 → 对方」，读起来像有方向的指控。统一落到下方「暂无直接关系」。
  const hasDirectional = outSide.length > 0 || inSide.length > 0
  const outHeight = hasDirectional ? placeColumn(outSide, -1, 0) : 0
  const inHeight = hasDirectional ? placeColumn(inSide, 1, 0) : 0

  const peerStartY = Math.max(outHeight, inHeight, RADIAL_OWNER_H) / 2 + 96
  // 下方区按行铺，每行最多 6 张：再宽就超出左右两列的包围盒，整图被 fit 缩小。
  const PER_ROW = 6
  const peerStrideX = RADIAL_W + 18
  peers.forEach((node, index) => {
    const row = Math.floor(index / PER_ROW)
    const inRow = Math.min(PER_ROW, peers.length - row * PER_ROW)
    const col = index % PER_ROW
    const x = (col - (inRow - 1) / 2) * peerStrideX
    const y = peerStartY + row * (RADIAL_H + RADIAL_ROW_GAP) + RADIAL_H / 2
    cards.push(make(node, x, y, RADIAL_W, RADIAL_H, false))
  })
  const peerRows = Math.max(1, Math.ceil(peers.length / PER_ROW))
  const peerHeight = peerRows * (RADIAL_H + RADIAL_ROW_GAP) - RADIAL_ROW_GAP

  // 区域框：顶边留 50 给标题两行，左右各外扩 20，底边留 16。
  const zoneWidth = RADIAL_W + 40
  if (hasDirectional && outSide.length > 0) {
    const top = -outHeight / 2 - 50
    const bottom = outHeight / 2 + 16
    zonesOut.push({
      id: 'out',
      label: `机主 → 对方 · ${outSide.length} 人`,
      hint: '钱或行为由机主指向对方',
      x: -columnX,
      y: (top + bottom) / 2,
      w: zoneWidth,
      h: bottom - top,
    })
  }
  if (hasDirectional && inSide.length > 0) {
    const top = -inHeight / 2 - 50
    const bottom = inHeight / 2 + 16
    zonesOut.push({
      id: 'in',
      label: `对方 → 机主 · ${inSide.length} 人`,
      hint: '钱或行为由对方指向机主',
      x: columnX,
      y: (top + bottom) / 2,
      w: zoneWidth,
      h: bottom - top,
    })
  }
  if (peers.length > 0) {
    const top = peerStartY - 50
    const bottom = peerStartY + peerHeight + 16
    zonesOut.push({
      id: 'peer',
      label: hasDirectional ? `联络与旁支 · ${peers.length} 人` : `暂无关系的主体 · ${peers.length} 人`,
      hint: hasDirectional ? '只有通话、社交或场所关系，或未与机主直接相连' : '这些主体还没抽出与机主的关系',
      x: 0,
      y: (top + bottom) / 2,
      w: Math.min(peers.length, PER_ROW) * peerStrideX - 18 + 40,
      h: bottom - top,
    })
  }

  return { cards, boxes: [], clusters: 0, zones: zonesOut }
}

/** 中心主体：role=owner 优先，其次线索最多，再次 key 字典序（保证确定性）。 */
function pickOwner(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): GraphNode {
  const degree = new Map<string, number>()
  for (const edge of edges) {
    degree.set(edge.a, (degree.get(edge.a) ?? 0) + 1)
    degree.set(edge.b, (degree.get(edge.b) ?? 0) + 1)
  }
  const ranked = nodes.slice().sort((left, right) => {
    const leftOwner = left.role === 'owner' ? 1 : 0
    const rightOwner = right.role === 'owner' ? 1 : 0
    if (rightOwner !== leftOwner) return rightOwner - leftOwner
    const leftDegree = degree.get(left.key) ?? 0
    const rightDegree = degree.get(right.key) ?? 0
    if (rightDegree !== leftDegree) return rightDegree - leftDegree
    if (right.clue_count !== left.clue_count) return right.clue_count - left.clue_count
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
  })
  return ranked[0] as GraphNode
}

interface Box {
  id: number
  keys: string[]
  label: string
  hubKey: string
  cols: number
  rows: number
  w: number
  h: number
  x: number
  y: number
  /** 每个成员的卡片尺寸，与 keys 同序（避免摆放时重算、也避免两处口径不一致）。 */
  sizes: { w: number, h: number }[]
  /** 每个成员落在网格的第几格，与 keys 同序（主力在正中）。 */
  cellOf: number[]
  /** 每列 / 每行的实际占位：按列内最宽的卡算，而不是全团统一宽度。 */
  colW: number[]
  rowH: number[]
  /** 单人会不画团框，也不该留团框的边距和标题带（否则面积翻三倍）。 */
  pad: number
  title: number
}

export function buildLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  options: LayoutOptions,
): LayoutResult {
  if (nodes.length === 0) return { cards: [], boxes: [], clusters: 0, zones: [] }
  // 小规模（卡片档）一律走"机主居中、左右分列"：这才是办案人读关系图的方式。
  // 规模大到胶囊档时左右两列会排到屏幕外，仍用团伙网格 + 抽样。
  if (options.tier === 'card' && nodes.length > 1 && nodes.length <= RADIAL_MAX) {
    return radialLayout(nodes, edges, [])
  }
  const tier = options.tier
  const minBox = options.minBoxSize ?? 2

  // 度数只用来排"谁在团伙里更靠前"，不决定团伙归属。
  const degree = new Map<string, number>()
  for (const edge of edges) {
    degree.set(edge.a, (degree.get(edge.a) ?? 0) + 1)
    degree.set(edge.b, (degree.get(edge.b) ?? 0) + 1)
  }
  const nodeByKey = new Map(nodes.map(node => [node.key, node] as const))

  const clustered = clusterGraph(nodes.map(node => node.key), edges)
  const byId = new Map<number, string[]>()
  for (const info of clustered.list) byId.set(info.id, info.keys)

  // ── 团伙盒子的行列与尺寸 ──────────────────────────────────────────────
  const boxes: Box[] = []
  for (const info of clustered.list) {
    const members = (byId.get(info.id) ?? [])
      .map(key => nodeByKey.get(key))
      .filter((node): node is GraphNode => node !== undefined)
    if (members.length === 0) continue
    // 团伙里线索最多的是「主力」，卡片按 hub 尺寸；其余叶子卡。
    const ranked = members.slice().sort((left, right) => {
      if (right.clue_count !== left.clue_count) return right.clue_count - left.clue_count
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    })
    const hub = ranked[0] as GraphNode
    // 尺寸按"这一张是不是主力"逐张算：旧实现取全团统一宽高，同一行里
    // 短名字的卡片两边会空一大截，16 个人排下来团块宽了近一倍。
    const sizes = ranked.map((node, index) => cardSize(node.label, index === 0, tier))
    const count = ranked.length
    // 横向略宽：屏幕是横的，宽一点比高一点更省滚动。
    const cols = Math.max(1, Math.ceil(Math.sqrt(count * 1.55)))
    const rows = Math.ceil(count / cols)
    // 主力放格子正中，不是第一格。放第一格时它是左上角，到每个叶子的连线
    // 都要横穿同行同列的别人（21 条线压过 8 张卡，一眼看不出谁连谁）；
    // 居中之后线是放射状的，只有对角线方向的线还会擦到格子。
    const cellOf: number[] = new Array(count).fill(0)
    {
      const centerRow = (rows - 1) / 2
      const centerCol = (cols - 1) / 2
      // 先找最靠中心的格子给主力。距离相同时取序号小的，结果不随机器变。
      let hubCell = 0
      let best = Infinity
      for (let cell = 0; cell < count; cell += 1) {
        const d = Math.hypot((cell % cols) - centerCol, Math.floor(cell / cols) - centerRow)
        if (d < best - 1e-9) { best = d; hubCell = cell }
      }
      cellOf[0] = hubCell
      // 其余按行优先填剩余格：不按"离中心远近"螺旋填，是因为末行会参差
      // 成锯齿，看起来像排错了；整齐的网格更容易被信任。
      let cursor = 0
      for (let index = 1; index < count; index += 1) {
        while (cursor === hubCell) cursor += 1
        cellOf[index] = cursor
        cursor += 1
      }
    }
    const colW: number[] = new Array(cols).fill(0)
    const rowH: number[] = new Array(rows).fill(0)
    sizes.forEach((size, index) => {
      const cell = cellOf[index] ?? index
      const col = cell % cols
      const row = Math.floor(cell / cols)
      colW[col] = Math.max(colW[col] ?? 0, size.w)
      rowH[row] = Math.max(rowH[row] ?? 0, size.h)
    })
    const solo = count === 1
    const pad = solo ? 6 : CLUSTER_PAD
    const title = solo ? 0 : CLUSTER_TITLE
    const width = colW.reduce((sum, value) => sum + value, 0) + BASE_GAP * (cols - 1) + pad * 2
    const height = rowH.reduce((sum, value) => sum + value, 0) + BASE_GAP * (rows - 1) + pad * 2 + title
    boxes.push({
      id: info.id,
      keys: ranked.map(node => node.key),
      label: hub.label,
      hubKey: hub.key,
      cols,
      rows,
      w: width,
      h: height,
      x: 0,
      y: 0,
      sizes,
      cellOf,
      colW,
      rowH,
      pad,
      title,
    })
  }
  if (boxes.length === 0) return { cards: [], boxes: [], clusters: 0, zones: [] }

  boxes.sort((left, right) => right.keys.length - left.keys.length || left.id - right.id)

  // ── 团伙摆位：最大的占中心，其余上环 ──────────────────────────────────
  const first = boxes[0] as Box
  first.x = 0
  first.y = 0
  // ── 团伙摆位：按行打包，整体居中 ──────────────────────────────────────
  // 曾经试过"最大团居中 + 其余上环"，但团伙块是横长的（20 人就是 600×200），
  // 同一水平线上左右各放一个就需要 1400 的宽度，整体被撑到两倍、fit 之后
  // 缩成一小块。行式打包牺牲了"居中"的象征意义，换来一张能看清字的图。
  {
    const gap = 26
    const totalArea = boxes.reduce((sum, box) => sum + box.w * box.h, 0)
    // 行宽上限：按总面积估形状再放宽一倍。系数 1.5 在 300 主体、四五个小团时
    // 只能一行放一个，整图竖着堆成一条；2.0 才接近屏幕的横宽比。
    const maxRowWidth = Math.max(boxes[0]?.w ?? 320, Math.sqrt(totalArea) * 2.0)
    let cursorX = 0
    let cursorY = 0
    let rowHeight = 0
    for (const box of boxes) {
      if (cursorX > 0 && cursorX + box.w > maxRowWidth) {
        cursorX = 0
        cursorY += rowHeight + gap
        rowHeight = 0
      }
      box.x = cursorX + box.w / 2
      box.y = cursorY + box.h / 2
      cursorX += box.w + gap
      rowHeight = Math.max(rowHeight, box.h)
    }
    let maxX = -Infinity
    let maxY = -Infinity
    for (const box of boxes) {
      if (box.x + box.w / 2 > maxX) maxX = box.x + box.w / 2
      if (box.y + box.h / 2 > maxY) maxY = box.y + box.h / 2
    }
    const cx = maxX / 2
    const cy = maxY / 2
    for (const box of boxes) {
      box.x -= cx
      box.y -= cy
    }
  }

  // ── 团伙内网格 ────────────────────────────────────────────────────────
  const cards: CardNode[] = []
  const cardByKey = new Map<string, CardNode>()
  for (const box of boxes) {
    const members = box.keys
      .map(key => nodeByKey.get(key))
      .filter((node): node is GraphNode => node !== undefined)
    // 逐列累加：每列宽度 = 该列最宽的卡，卡片在自己格子里居中。
    const offsetX: number[] = []
    let cursorX = 0
    for (let col = 0; col < box.cols; col += 1) {
      offsetX.push(cursorX)
      cursorX += (box.colW[col] ?? 0) + BASE_GAP
    }
    const offsetY: number[] = []
    let cursorY = 0
    for (let row = 0; row < box.rows; row += 1) {
      offsetY.push(cursorY)
      cursorY += (box.rowH[row] ?? 0) + BASE_GAP
    }
    const left = box.x - box.w / 2 + box.pad
    const top = box.y - box.h / 2 + box.title + box.pad
    members.forEach((node, index) => {
      const isHub = node.key === box.hubKey
      const size = box.sizes[index] ?? cardSize(node.label, isHub, tier)
      const cell = box.cellOf[index] ?? index
      const col = cell % box.cols
      const row = Math.floor(cell / box.cols)
      const x = left + (offsetX[col] ?? 0) + (box.colW[col] ?? size.w) / 2
      const y = top + (offsetY[row] ?? 0) + (box.rowH[row] ?? size.h) / 2
      const card: CardNode = {
        ...node,
        x,
        y,
        vx: 0,
        vy: 0,
        w: size.w,
        h: size.h,
        hub: isHub,
        pinned: false,
        cluster: box.id,
      }
      cards.push(card)
      cardByKey.set(card.key, card)
    })
  }

  // ── 坐标记忆（W2.1）──────────────────────────────────────────────────
  if (options.seed !== undefined) {
    for (const card of cards) {
      const kept = options.seed.get(card.key)
      if (kept === undefined) continue
      card.x = kept.x
      card.y = kept.y
      card.pinned = true
    }
  }

  relax(cards)

  // ── 色块框：用成员最终坐标收紧，避免钳在网格上的空边 ─────────────────
  const outBoxes: ClusterBox[] = []
  for (const box of boxes) {
    const members = cards.filter(card => card.cluster === box.id)
    if (members.length < minBox) continue
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity
    for (const card of members) {
      minX = Math.min(minX, card.x - card.w / 2)
      maxX = Math.max(maxX, card.x + card.w / 2)
      minY = Math.min(minY, card.y - card.h / 2)
      maxY = Math.max(maxY, card.y + card.h / 2)
    }
    outBoxes.push({
      id: box.id,
      label: box.label,
      size: members.length,
      x: (minX + maxX) / 2,
      y: (minY + maxY) / 2,
      w: maxX - minX + box.pad * 2,
      h: maxY - minY + box.pad * 2 + box.title,
      hubKey: box.hubKey,
    })
  }

  return { cards, boxes: outBoxes, clusters: boxes.length, zones: [] }
}

/**
 * 矩形分离：只推同团伙内、以及相邻团伙之间真的重叠的卡片。
 * 钉住的卡片不动，让另一张全额让开——分面切换后整片漂移正是"越看越乱"的来源。
 */
function relax(cards: CardNode[]): void {
  if (cards.length < 2) return
  const steps = cards.length > 320 ? 28 : cards.length > 120 ? 40 : 52
  for (let step = 0; step < steps; step += 1) {
    const damp = 1 - step / steps
    for (let i = 0; i < cards.length; i += 1) {
      const a = cards[i]
      if (a === undefined) continue
      for (let j = i + 1; j < cards.length; j += 1) {
        const b = cards[j]
        if (b === undefined) continue
        const dx = b.x - a.x
        const dy = b.y - a.y
        const overlapX = (a.w + b.w) / 2 + 12 - Math.abs(dx)
        const overlapY = (a.h + b.h) / 2 + 12 - Math.abs(dy)
        if (overlapX <= 0 || overlapY <= 0) continue
        if (a.pinned && b.pinned) continue
        const signX = dx >= 0 ? 1 : -1
        const signY = dy >= 0 ? 1 : -1
        const share = a.pinned || b.pinned ? 1 : 0.46
        if (overlapX < overlapY) {
          const shift = overlapX * share * damp * signX
          if (a.pinned) { b.x += shift } else if (b.pinned) { a.x -= shift } else { a.x -= shift; b.x += shift }
        } else {
          const shift = overlapY * share * damp * signY
          if (a.pinned) { b.y += shift } else if (b.pinned) { a.y -= shift } else { a.y -= shift; b.y += shift }
        }
      }
    }
  }
}
