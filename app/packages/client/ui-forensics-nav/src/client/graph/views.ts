/**
 * W6.4 保存视图：把"我现在看到的这一屏"存下来，下次一键还原。
 *
 * 真实使用里，一个案子的看法是固定的：先按「只看跨检材 + 只看有线索」筛一遍，
 * 收起两个已经查清的团伙，把三个关键人物拖到一起——这套动作每次打开都要
 * 重做一遍，做的人会干脆不筛，直接看一团乱线。所以保存的是**整屏状态**，
 * 不只是筛选条件：分面、折叠、精简开关、缩放位置一起存。
 *
 * 存在 localStorage：这些是"我这个人在这个案子上习惯怎么看"，不该进服务端，
 * 也不该跟着交付包走。读写全部 try/catch——内嵌 WebView 里 localStorage 可能
 * 直接抛异常，存不下最多是不能保存，不能把整张图弄崩。
 */

export interface ViewFilter {
  roles: string[]
  proof: string[]
  crossOnly: boolean
  cluster: number | null
  from: string
  to: string
  neighbourOnly: boolean
  withCluesOnly: boolean
}

export interface ViewSnapshot {
  filter: ViewFilter
  activeKinds: string[]
  lean: boolean
  strongOnly: boolean
  showIsolated: boolean
  collapsed: number[]
  view: { k: number, tx: number, ty: number }
}

export interface SavedView {
  id: string
  name: string
  at: number
  snap: ViewSnapshot
}

const PREFIX = 'bcp.graph.views.v1:'
const LIMIT = 12

function storageKey(scopeKey: string): string {
  // 同一批检材共用一个抽屉；空范围（还没选检材）单独一档。
  return `${PREFIX}${scopeKey.length > 0 ? scopeKey : '(none)'}`
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function sanitizeFilter(raw: unknown): ViewFilter {
  const source = (raw ?? {}) as Partial<ViewFilter>
  const cluster = typeof source.cluster === 'number' && Number.isFinite(source.cluster) ? source.cluster : null
  return {
    roles: strList(source.roles),
    proof: strList(source.proof),
    crossOnly: source.crossOnly === true,
    cluster,
    from: typeof source.from === 'string' ? source.from : '',
    to: typeof source.to === 'string' ? source.to : '',
    neighbourOnly: source.neighbourOnly === true,
    withCluesOnly: source.withCluesOnly === true,
  }
}

function sanitize(raw: unknown, index: number): SavedView | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const item = raw as Partial<SavedView>
  const snap = (item.snap ?? {}) as Partial<ViewSnapshot>
  const view = (snap.view ?? {}) as Partial<ViewSnapshot['view']>
  const collapsed = Array.isArray(snap.collapsed)
    ? snap.collapsed.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    : []
  const k = Math.min(3.2, Math.max(0.06, num(view.k, 0.4)))
  return {
    id: typeof item.id === 'string' && item.id.length > 0 ? item.id : `view-${index}`,
    name: typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : `视图 ${index + 1}`,
    at: num(item.at, 0),
    snap: {
      filter: sanitizeFilter(snap.filter),
      activeKinds: strList(snap.activeKinds),
      lean: snap.lean !== false,
      strongOnly: snap.strongOnly === true,
      showIsolated: snap.showIsolated === true,
      collapsed,
      view: { k, tx: num(view.tx, 0), ty: num(view.ty, 0) },
    },
  }
}

export function loadViews(scopeKey: string): SavedView[] {
  try {
    const raw = window.localStorage.getItem(storageKey(scopeKey))
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((item, index) => sanitize(item, index))
      .filter((item): item is SavedView => item !== undefined)
      .slice(0, LIMIT)
  } catch {
    return []
  }
}

export function saveViews(scopeKey: string, list: readonly SavedView[]): void {
  try {
    window.localStorage.setItem(storageKey(scopeKey), JSON.stringify(list.slice(0, LIMIT)))
  } catch {
    /* 存不下就算了：内存里的列表还能用，刷新后会丢 */
  }
}

export function newViewId(): string {
  // 时间戳 + 随机后缀：只要同一毫秒内不连点两次就够区分，不需要全局唯一。
  return `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** "3 分钟前"这类相对时间；超过一天就给日期。 */
export function viewAge(at: number, now: number = Date.now()): string {
  if (at <= 0) return ''
  const diff = Math.max(0, now - at)
  const minute = 60_000
  if (diff < minute) return '刚保存'
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前`
  const date = new Date(at)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}-${day}`
}
