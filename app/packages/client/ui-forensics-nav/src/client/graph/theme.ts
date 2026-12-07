/**
 * 图谱视觉令牌：字阶、语义色、形状、线型（W12.1 / W12.2 / W12.3 / W3.1-3.3）。
 *
 * 为什么要有这个文件：改版前字号散着 8.5 / 9.5 / 10 / 10.5 / 11 / 11.5 / 12 /
 * 12.5 / 13 / 13.5 / 14.5 共 11 档，颜色三十多个字面量，想调"字大一点"得全文
 * 搜替换，还总会漏掉两处。这里收成 5 档字阶 + 一组带语义的名字，改一次到位。
 *
 * 对比度（白底，WCAG 2.1 相对亮度比）：
 *   ink       #0f172a  16.9:1   正文
 *   inkSoft   #334155   9.9:1   正文
 *   sub       #475569   7.5:1   次要正文
 *   mute      #64748b   5.6:1   次要正文（最小可用）
 *   faint     #94a3b8   2.6:1   只做分隔线/装饰，不承载信息
 * 线/描边要求 ≥3:1：hair 系列按 12% 透明度叠白底约 1.2:1，只用于卡片轮廓
 * （非信息性），真正的信息编码（可疑度、证据状态）用 saturation 达标的前景色。
 */

/** 字阶：图内 SVG 用数据单位（随缩放变化），浮层用 CSS px。 */
export const TYPE = {
  micro: 10.5,
  caption: 11.5,
  body: 12.5,
  title: 14,
  lead: 16,
} as const

/** 语义色。名字按用途，不按色相——换主题时改值不改调用点。 */
export const C = {
  ink: '#0f172a',
  inkSoft: '#334155',
  sub: '#475569',
  mute: '#64748b',
  faint: '#94a3b8',
  hair: 'rgba(15,23,42,0.10)',
  hairSoft: 'rgba(15,23,42,0.06)',
  paper: '#ffffff',
  panel: 'rgba(255,255,255,0.96)',
  canvas: '#f4f7fb',
  accent: '#2563eb',
  accentSoft: 'rgba(37,99,235,0.10)',
  danger: '#b91c1c',
  ok: '#0f766e',
  warn: '#b45309',
} as const

export type RoleKey = 'owner' | 'person' | 'group' | 'account' | 'device'
export type ShapeKey = 'card' | 'round' | 'stack' | 'pill' | 'notch'

export interface RoleStyle {
  label: string
  shape: ShapeKey
  fill: string
  ink: string
  sub: string
}

/**
 * W3.1 主体四形状 + 机主：人=圆角矩形、群=叠层、账号=胶囊、设备=切角。
 * 形状本身承载"这是什么"——在一张全是小字的图上，轮廓比颜色更快被认出来，
 * 也对色觉障碍友好（不依赖色相区分）。
 */
export const ROLE: Record<RoleKey, RoleStyle> = {
  owner: { label: '机主', shape: 'card', fill: '#c0392b', ink: '#ffffff', sub: 'rgba(255,255,255,0.84)' },
  person: { label: '人员', shape: 'round', fill: '#ffffff', ink: C.ink, sub: C.mute },
  group: { label: '群组', shape: 'stack', fill: '#f3e8ff', ink: '#6b21a8', sub: '#7e22ce' },
  account: { label: '账号', shape: 'pill', fill: '#e0f2fe', ink: '#075985', sub: '#0369a1' },
  device: { label: '设备', shape: 'notch', fill: '#f1f5f9', ink: C.inkSoft, sub: C.sub },
}

export const ROLE_KEYS: readonly RoleKey[] = ['owner', 'person', 'group', 'account', 'device']

export function roleStyle(role: string): RoleStyle {
  return ROLE[role as RoleKey] ?? ROLE.person
}

export type SuspicionKey = 'direct' | 'suspicious' | 'background' | 'process'

export interface SuspicionStyle {
  label: string
  color: string
  rank: number
  /** 报告里可直接引用的说法（W13.5 术语表）。 */
  report: string
}

export const SUSPICION: Record<SuspicionKey, SuspicionStyle> = {
  direct: { label: '直接涉案', color: '#dc2626', rank: 3, report: '直接涉案' },
  suspicious: { label: '关联可疑', color: '#d97706', rank: 2, report: '关联可疑' },
  background: { label: '背景信息', color: C.mute, rank: 1, report: '背景信息' },
  process: { label: '过程记录', color: C.faint, rank: 0, report: '过程记录' },
}

export function suspicionStyle(level: string): SuspicionStyle {
  return SUSPICION[level as SuspicionKey] ?? {
    label: '未分级', color: C.faint, rank: 0, report: '未分级',
  }
}

/**
 * W3.2 证据状态 → 描边三通道。可疑度管"多可疑"，证据状态管"多可靠"，
 * 两件事分开编码：一个主体可以既可疑又只有单一来源（红虚线），
 * 这正是办案要看的"值得查但还不能定"。
 */
export type ProofKey = 'corroborated' | 'single' | 'pending'

export const PROOF: Record<ProofKey, { label: string; dash: string | undefined; hint: string }> = {
  corroborated: { label: '已互证', dash: undefined, hint: '两条以上线索，或来自两份检材' },
  single: { label: '单一来源', dash: '7 3', hint: '只有一条线索支撑，尚未互证' },
  pending: { label: '待核', dash: '2 3', hint: '身份未落地或仅一条推断，需人工核' },
}

export const PROOF_KEYS: readonly ProofKey[] = ['corroborated', 'single', 'pending']

/**
 * 证据状态判定。图例、筛选、画布描边必须同源，否则会出现"图例说有 8 个已互证，
 * 画出来只有 6 条实线"这种自相矛盾。
 * 口径（可解释、只用已有字段）：
 *   · 待核：没有身份锚且只有一条线索——连"是谁"都没落地；
 *   · 已互证：跨两份检材，或三条以上线索指向同一主体；
 *   · 单一来源：其余（有锚或有两条线索，但还不够互证）。
 */
export function proofOf(node: { anchors: string[], clue_count: number, tasks: string[] }): ProofKey {
  if (node.anchors.length === 0 && node.clue_count <= 1) return 'pending'
  if (node.tasks.length >= 2 || node.clue_count >= 3) return 'corroborated'
  return 'single'
}

/** W12.3 线型通道：四个 dash pattern 分配给关系维度，色相只留三档。 */
export const DASH = {
  solid: undefined as string | undefined,
  long: '10 4',
  dot: '2 4',
  dashDot: '8 3 2 3',
  denseDot: '1 3',
} as const

export interface KindStyle {
  label: string
  /** 报告文案里的关系动词（W13.2 造句器用）。 */
  verb: string
  dash: string | undefined
  tone: string
}

/**
 * 关系维度。方案 §15 修正：原来 6 个维度 6 种色相，红绿色盲下 fund/crime
 * 直接糊成一片。现在色相退到三档（涉案红 / 资金琥珀 / 中性灰蓝），
 * 维度交给线型——这是形状与纹理通道，不受色觉影响。
 */
export const KIND: Record<string, KindStyle> = {
  fund: { label: '资金往来', verb: '与…有资金往来', dash: DASH.solid, tone: '#b45309' },
  crime: { label: '涉案行为', verb: '共同涉案', dash: DASH.long, tone: '#b91c1c' },
  social: { label: '社交联络', verb: '有社交联络', dash: DASH.dot, tone: C.sub },
  call: { label: '通联通话', verb: '有通话往来', dash: DASH.dashDot, tone: C.sub },
  place: { label: '场所轨迹', verb: '在同一场所出现', dash: '12 3 2 3 2 3', tone: C.sub },
  asset: { label: '账号设备', verb: '共用账号或设备', dash: '6 2', tone: C.sub },
  other: { label: '其他关联', verb: '有关联', dash: '3 5', tone: C.faint },
}

export const KIND_KEYS: readonly string[] = ['fund', 'crime', 'social', 'call', 'place', 'asset', 'other']

export function kindStyle(key: string): KindStyle {
  return KIND[key] ?? KIND.other ?? {
    label: '其他关联', verb: '有关联', dash: '3 5', tone: C.faint,
  }
}

/** 边的主维度：资金优先（一次转账即使同句提到别的，也首先是资金关系）。 */
export function primaryKind(kinds: readonly string[]): string {
  if (kinds.includes('fund')) return 'fund'
  return kinds[0] ?? 'other'
}

/**
 * 节点形状路径。card/round/stack/pill 用 rect 的 rx 表达，notch 需要手写路径
 * （右上角切一刀，像一张"设备"标签）。返回 rx=-1 表示用 d 路径。
 */
export function shapeGeometry(
  shape: ShapeKey,
  w: number,
  h: number,
): { rx: number, d?: string } {
  if (shape === 'pill') return { rx: h / 2 }
  if (shape === 'round') return { rx: 12 }
  if (shape === 'stack') return { rx: 8 }
  if (shape === 'card') return { rx: 9 }
  // notch：右上 45° 切角 11px，其余三角 6px 圆角。
  const cut = Math.min(11, h * 0.34)
  const r = Math.min(6, h * 0.2)
  const x0 = -w / 2
  const y0 = -h / 2
  const d = [
    `M ${x0 + r} ${y0}`,
    `H ${w / 2 - cut}`,
    `L ${w / 2} ${y0 + cut}`,
    `V ${h / 2 - r}`,
    `Q ${w / 2} ${h / 2} ${w / 2 - r} ${h / 2}`,
    `H ${x0 + r}`,
    `Q ${x0} ${h / 2} ${x0} ${h / 2 - r}`,
    `V ${y0 + r}`,
    `Q ${x0} ${y0} ${x0 + r} ${y0}`,
    'Z',
  ].join(' ')
  return { rx: -1, d }
}

/** 统一过渡时长（W12.6）；`prefers-reduced-motion` 下由调用方置 0。 */
export const MOTION_MS = 160

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
