/**
 * 图谱对外文案：术语、关系造句、数字口径、四态提示、断言分级（W13）。
 *
 * 这一层的存在理由：图上每个字都可能被抄进研判报告。所以
 *   ① 术语统一（同一件事全系统一个叫法）；
 *   ② 关系能直接读成一句话，不用读者自己把"线 + ×3 + 箭头"翻译成中文；
 *   ③ 数字必须带口径（"3 条线索"到底是什么的 3）。
 *
 * 禁用词：办案人不懂"簇""共现""节点""边"这套图论词。UI 里一律换成
 * 「团伙」「同一条线索里一起出现」「主体」「关系」。离线脚本
 * .analysis/graph_fields/scan_copy.py 会扫这个文件与 GraphPanel 的字面量。
 */

export const TERMS = {
  subject: '主体',
  relation: '关系',
  clue: '线索',
  package: '检材',
  // 刻意不叫「团伙」：色块是按关系紧密度自动分组的产物，真实数据里被害方
  // 知情人会因为一次通话被并进嫌疑人那一块。叫「团伙」就是把算法结果说成
  // 法律定性，办案人一读就要当认定用。
  cluster: '关联圈',
  isolated: '暂无关系的主体',
  corroborated: '已互证',
  single: '单一来源',
  pending: '待核',
} as const

/** 面向用户的禁用词 → 替换建议。只用于自检，不参与运行时替换。 */
export const UI_BANNED: readonly { word: string, instead: string }[] = [
  // 下面三行是禁令清单本身，不是 UI 文案（扫描器按 scan-ignore 跳过）。
  { word: '簇', instead: '团伙' }, // scan-ignore
  { word: '共现', instead: '同线索提及' }, // scan-ignore
  { word: '节点', instead: '主体' }, // scan-ignore
  { word: '图谱', instead: '关系图' },
]

export type Direction = 'ab' | 'ba' | 'both'

export interface RelationInput {
  from: string
  to: string
  type: string
  kinds: readonly string[]
  weight: number
  dir: Direction
  crossTask?: boolean | undefined
  firstLocal?: string
  lastLocal?: string
  /** 证据档：contact 有记录 / co-occur 同线索 / inference 推演。缺省按共现。 */
  tier?: 'contact' | 'co-occur' | 'inference'
  /** contact 边的会话通道（private 私聊 / group 同群）。 */
  channels?: readonly string[]
}

function dayOf(stamp: string | undefined): string {
  const text = String(stamp ?? '').trim()
  return text.length >= 10 ? text.slice(0, 10) : ''
}

/** 时间跨度：同一天只写一次；缺失写「时间未标注」，不猜。 */
export function spanText(first?: string, last?: string): string {
  const a = dayOf(first)
  const b = dayOf(last)
  if (a && b && a !== b) return `${a} 至 ${b}`
  if (a) return a
  return '时间未标注'
}

/**
 * W13.2 关系造句器：把一条边的全部要素读成一句可入报告的中文。
 * 例：`张三向李四转账 3 次（资金往来，2026-01-05 至 2026-01-07，跨 2 份检材）`
 *
 * 分档造句：有聊天记录支撑的关系不能说成"被一起提及"，推演出来的关系更不能
 * 说得像事实——这句话是要抄进报告的，措辞决定它读起来是线索还是结论。
 */
export function relationSentence(rel: RelationInput): string {
  const from = rel.from || '未命名主体'
  const to = rel.to || '未命名主体'
  const tier = rel.tier ?? 'co-occur'
  const hasPrivate = (rel.channels ?? []).includes('private')
  let base: string
  if (tier === 'inference') {
    base = rel.type === 'transfer'
      ? `${from}被推定向${to}转账 ${rel.weight} 次`
      : `${from}与${to}被推定为同案关系`
  } else if (tier === 'contact' && rel.type === 'transfer') {
    base = `${from}向${to}转账 ${rel.weight} 次`
  } else if (tier === 'contact') {
    base = hasPrivate
      ? `${from}与${to}有直接对话记录，共 ${rel.weight} 处`
      : `${from}与${to}同处一个群，共 ${rel.weight} 处`
  } else if (rel.type === 'transfer') {
    base = `${from}向${to}转账 ${rel.weight} 次`
  } else {
    base = `${from}与${to}在同一条线索中被一起提及 ${rel.weight} 次`
  }
  const tags: string[] = []
  if (tier === 'inference') tags.push('推断·未见直接记录')
  if (tier === 'contact' && rel.type === 'transfer') tags.push('有记录')
  const kind = rel.type === 'transfer' ? '资金往来' : labelOfKind(rel.kinds[0] ?? 'other')
  if (kind.length > 0) tags.push(kind)
  if (tier !== 'inference') tags.push(spanText(rel.firstLocal, rel.lastLocal))
  if (rel.dir === 'both' && rel.type === 'transfer') tags.push('双方互有转账')
  if (rel.crossTask === true) tags.push('跨检材')
  return `${base}（${tags.join('，')}）`
}

function labelOfKind(key: string): string {
  const map: Record<string, string> = {
    fund: '资金往来', crime: '涉案行为', social: '社交联络',
    call: '通联通话', place: '场所轨迹', asset: '账号设备', other: '其他关联',
  }
  return map[key] ?? ''
}

/**
 * W13.3 数字带口径。`basis` 会进 title（鼠标悬停可见），也用于导出时的脚注。
 * 不用裸数字：图上「38」到底是 38 个人还是 38 条线索，只有写的人知道。
 */
export function metric(value: number, unit: string, basis: string): { text: string, title: string } {
  return { text: `${value} ${unit}`, title: basis }
}

/** 规模降级档位（W8.1）。 */
export type ScaleTier = 'card' | 'pill' | 'sample'

export function scaleTierOf(count: number): ScaleTier {
  if (count <= 80) return 'card'
  if (count <= 200) return 'pill'
  return 'sample'
}

/** W12.5 四态反馈：空 / 载入 / 无结果 / 截断，各有各的说法。 */
export const GRAPH_STATE = {
  empty: {
    title: '还没有可以画的关系',
    body: '勾选检材、完成线索提取后，这里会出现主体之间的关系。',
  },
  loading: {
    title: '正在聚合关系',
    body: '正在读取所选检材的线索并归并同一主体，首次通常需要几秒。',
  },
  error: {
    title: '关系图没能加载',
    body: '请稍后重试；若反复失败，检查所选检材是否已完成分析。',
  },
  detailEmpty: '这条关系没有可回取的线索原文。',
  noNeighbour: '当前筛选下没有其他主体与它相连。',
} as const

/** W13.5 断言分级：报告里必须能一眼看出哪句有原文、哪句是模型推断。 */
export type ClaimKey = 'FACT' | 'INFERENCE' | 'PENDING'

export interface ClaimStyle {
  label: string
  hint: string
  color: string
}

export const CLAIM: Record<ClaimKey, ClaimStyle> = {
  FACT: { label: '事实', hint: '有原始记录或证据原文支撑', color: '#0f766e' },
  INFERENCE: { label: '推断', hint: '模型推断，未落到原文，需人工核', color: '#b45309' },
  PENDING: { label: '待核', hint: '身份或事实尚未核实', color: '#64748b' },
}

export function claimStyle(key: string): ClaimStyle {
  return CLAIM[key as ClaimKey] ?? CLAIM.PENDING
}

/**
 * W13.4 按句截断：不用固定字符数硬切（常在句中切断，抄进报告读不通），
 * 优先在句末标点处断开；没有标点再退到逗号；都没有才硬切。
 */
export function clipSentences(text: string, budget: number): { text: string, cut: boolean } {
  const raw = String(text ?? '')
  if (raw.length <= budget) return { text: raw, cut: false }
  const head = raw.slice(0, budget)
  const stops = ['。', '！', '？', '；', '. ', '! ', '? ', '; ']
  let best = -1
  for (const stop of stops) {
    const at = head.lastIndexOf(stop)
    if (at > best) best = at + stop.length
  }
  if (best < budget * 0.45) {
    const commas = ['，', ',', '、']
    for (const comma of commas) {
      const at = head.lastIndexOf(comma)
      if (at > best) best = at + comma.length
    }
  }
  if (best <= 0) best = budget
  return { text: `${raw.slice(0, best).trimEnd()}…`, cut: true }
}
