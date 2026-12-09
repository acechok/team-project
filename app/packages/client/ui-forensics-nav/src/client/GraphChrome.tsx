/**
 * 图外面板：头部统计、搜索、筛选、图例、浮层、四态（W3.5 / W6 / W12.5）。
 *
 * 拆出来的理由只有一个：GraphPanel 已经背着数据获取和交互状态，再把这些
 * 纯展示的块塞回去，单文件会到三千行，改一处配色要滚三屏。
 */

import { useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { GRAPH_STATE, TERMS, claimStyle, metric, spanText } from './graph/copy'
import { PATH_MAX_HOPS } from './graph/path'
import type { GraphPath } from './graph/path'
import { viewAge } from './graph/views'
import type { SavedView } from './graph/views'
import { LineSample, ShapeSample } from './GraphCanvas'
import {
  C, DASH, KIND, KIND_KEYS, PROOF, PROOF_KEYS, ROLE_KEYS, TYPE,
  kindStyle, roleStyle, suspicionStyle, primaryKind,
} from './graph/theme'
import type { GraphEdge, GraphNode } from './graph/types'

export function chipStyle(active: boolean, color: string): CSSProperties {
  return {
    border: active ? `1px solid ${color}` : `1px solid ${C.hair}`,
    background: active ? `${color}14` : C.paper,
    color: active ? color : C.sub,
    borderRadius: 8,
    padding: '4px 9px',
    fontSize: TYPE.caption,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    fontWeight: active ? 600 : 400,
    lineHeight: 1.45,
  }
}

export function tagStyle(background: string, color: string): CSSProperties {
  return {
    background,
    color,
    border: `1px solid ${color}33`,
    borderRadius: 6,
    padding: '1px 5px',
    fontSize: TYPE.micro,
    lineHeight: 1.5,
    whiteSpace: 'nowrap',
  }
}

function panelStyle(): CSSProperties {
  return {
    background: C.panel,
    border: `1px solid ${C.hair}`,
    borderRadius: 12,
    boxShadow: '0 2px 10px rgba(15,23,42,0.06)',
  }
}

export interface HeaderStats {
  shown: number
  total: number
  shownEdges: number
  totalEdges: number
  collapsedEdges: number
  clues: number
  tasks: number
  merged: number
  clusters: number
  folded: number
}

/** 头部一行：显示量、关系量、线索口径、检材数。每一段都带 title 说明口径。 */
export function GraphHeader(props: {
  stats: HeaderStats
  children?: ReactNode
  onShowAll: () => void
  canShowAll: boolean
}): ReactNode {
  const { stats } = props
  const subjects = metric(stats.shown, '主体', `当前图中 ${stats.shown} 个，全量 ${stats.total} 个（含没有关系的）`)
  const edges = metric(stats.shownEdges, '条关系', `当前画出 ${stats.shownEdges} 条，所选口径下共 ${stats.totalEdges} 条`)
  return (
    <div data-graph-header style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', ...panelStyle(), padding: '7px 12px' }}>
      <b style={{ fontSize: TYPE.title, color: C.ink }}>关系图谱</b>
      <span style={{ fontSize: TYPE.caption, color: C.mute, display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
        <span title={subjects.title}>已显示 <b style={{ color: C.ink }}>{stats.shown}</b> / {stats.total} 主体</span>
        <span title={edges.title}><b style={{ color: C.ink }}>{stats.shownEdges}</b> / {stats.totalEdges} 条关系</span>
        {stats.collapsedEdges > 0 ? <span>（已折叠 {stats.collapsedEdges} 条弱关系）</span> : null}
        {stats.clusters > 1 ? <span>{stats.clusters} 个{TERMS.cluster}</span> : null}
        {stats.folded > 0 ? <span>（收起 {stats.folded} 个）</span> : null}
        <span title={`图谱实际收录 ${stats.clues} 条线索，已按条目去重——同一线索涉及多个主体时只算一次`}>
          {stats.clues} 条线索
        </span>
        <span>{stats.tasks} 份检材</span>
        {stats.merged > 0 ? <span title="不同检材里同一手机号/wxid 被合并为一个主体">{TERMS.package}内归并 {stats.merged}</span> : null}
      </span>
      {props.children}
      <span style={{ flex: 1 }} />
      {props.canShowAll ? (
        <button type="button" onClick={props.onShowAll} style={chipStyle(false, C.accent)}>
          显示全部
        </button>
      ) : null}
    </div>
  )
}

export interface SearchResult {
  key: string
  label: string
  role: string
  clueCount: number
  clusterLabel: string
  inView: boolean
}

/** W6.1 搜索：结果列表 + ↑↓ 选择 + Enter 定位 + Esc 关闭。 */
export function SearchBox(props: {
  query: string
  results: SearchResult[]
  active: number
  total: number
  onQuery: (value: string) => void
  onActive: (index: number) => void
  onPick: (index: number) => void
  onClear: () => void
}): ReactNode {
  const open = props.query.trim().length > 0
  return (
    <div style={{ position: 'relative' }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 6,
        ...panelStyle(), borderRadius: 10, padding: '5px 9px',
      }}>
        <span style={{ fontSize: TYPE.caption, color: C.mute }}>找主体</span>
        <input
          value={props.query}
          onChange={(event) => props.onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              props.onActive(Math.min(props.results.length - 1, props.active + 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              props.onActive(Math.max(0, props.active - 1))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              if (props.results.length > 0) props.onPick(Math.max(0, props.active))
            } else if (event.key === 'Escape') {
              props.onClear()
            }
          }}
          placeholder="姓名 / 又称 / wxid / 手机号"
          aria-label="搜索主体"
          style={{
            border: 'none', outline: 'none', background: 'transparent',
            fontSize: TYPE.body, width: 168, color: C.ink,
          }}
        />
        {open ? (
          <button type="button" onClick={props.onClear}
            style={{ border: 'none', background: 'transparent', color: C.faint, cursor: 'pointer', fontSize: 14, lineHeight: 1 }}>
            ×
          </button>
        ) : null}
      </div>
      {open ? (
        <div data-graph-search-results style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, width: 276,
          ...panelStyle(), padding: 4, zIndex: 8,
        }}>
          {props.results.length === 0 ? (
            <div style={{ padding: '7px 9px', fontSize: TYPE.caption, color: C.danger }}>
              在全部 {props.total} 个主体中没有找到
            </div>
          ) : props.results.map((item, index) => (
            <button
              key={item.key}
              type="button"
              onMouseEnter={() => props.onActive(index)}
              onClick={() => props.onPick(index)}
              style={{
                width: '100%', textAlign: 'left', border: 'none', cursor: 'pointer',
                background: index === props.active ? C.accentSoft : 'transparent',
                borderRadius: 7, padding: '6px 8px', display: 'flex', alignItems: 'center', gap: 6,
              }}
            >
              <span style={{
                width: 6, height: 6, borderRadius: 3, flexShrink: 0,
                background: suspicionStyle('background').color,
              }} />
              <span style={{ flex: 1, minWidth: 0, fontSize: TYPE.caption, color: C.ink,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {item.label}
              </span>
              <span style={{ fontSize: TYPE.micro, color: C.mute }}>{roleStyle(item.role).label}</span>
              <span style={{ fontSize: TYPE.micro, color: C.faint }}>{item.clueCount} 条</span>
              {!item.inView ? (
                <span style={{ fontSize: TYPE.micro, color: C.accent }}>不在图中</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export interface FilterState {
  roles: string[]
  proof: string[]
  crossOnly: boolean
  cluster: number | null
  from: string
  to: string
  neighbourOnly: boolean
  withCluesOnly: boolean
}

export function emptyFilter(): FilterState {
  return { roles: [], proof: [], crossOnly: false, cluster: null, from: '', to: '', neighbourOnly: false, withCluesOnly: false }
}

export function filterActive(filter: FilterState): boolean {
  return filter.roles.length > 0 || filter.proof.length > 0 || filter.crossOnly
    || filter.cluster !== null || filter.from.length > 0 || filter.to.length > 0
    || filter.neighbourOnly || filter.withCluesOnly
}

/**
 * W6.2 筛选面板。筛选只是"淡出"（透明度 0.15），不移除、不重排——
 * 用户正在看的构图不能被一次筛选打散，否则又回到"越看越乱"。
 */
export function FilterPanel(props: {
  open: boolean
  filter: FilterState
  counts: { roles: Record<string, number>, proof: Record<string, number> }
  clusters: { id: number, label: string, size: number }[]
  hasSelection: boolean
  onToggle: () => void
  onChange: (filter: FilterState) => void
  onReset: () => void
}): ReactNode {
  const { filter } = props
  const patch = (next: Partial<FilterState>): void => props.onChange({ ...filter, ...next })
  const toggleIn = (list: string[], value: string): string[] => list.includes(value)
    ? list.filter(item => item !== value)
    : [...list, value]
  return (
    <div style={{ position: 'relative' }}>
      <button type="button" onClick={props.onToggle}
        style={chipStyle(props.open || filterActive(filter), C.inkSoft)}
        aria-expanded={props.open}>
        筛选{filterActive(filter) ? ' ·' : ''}
      </button>
      {props.open ? (
        <div data-graph-filter style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, width: 288,
          ...panelStyle(), padding: 10, zIndex: 9, display: 'flex', flexDirection: 'column', gap: 9,
        }}>
          <FilterGroup title="主体类型">
            {ROLE_KEYS.map((key) => {
              const count = props.counts.roles[key] ?? 0
              if (count === 0) return null
              const on = filter.roles.includes(key)
              return (
                <button key={key} type="button" style={chipStyle(on, C.inkSoft)}
                  onClick={() => patch({ roles: toggleIn(filter.roles, key) })}>
                  {roleStyle(key).label} <span style={{ opacity: 0.55 }}>{count}</span>
                </button>
              )
            })}
          </FilterGroup>
          <FilterGroup title="证据状态">
            {PROOF_KEYS.map((key) => {
              const count = props.counts.proof[key] ?? 0
              const on = filter.proof.includes(key)
              return (
                <button key={key} type="button" style={chipStyle(on, C.inkSoft)}
                  title={PROOF[key].hint}
                  onClick={() => patch({ proof: toggleIn(filter.proof, key) })}>
                  {PROOF[key].label} <span style={{ opacity: 0.55 }}>{count}</span>
                </button>
              )
            })}
          </FilterGroup>
          {/* 径向布局（机主居中、左右分列）没有关联圈，此时不出现这一组：
              下拉里只有「全部」、标题还写着"双击色块"，属于凭空多出来的控件。 */}
          {props.clusters.length > 0 ? (
            <FilterGroup title={`${TERMS.cluster}（双击图中色块也可收起）`}>
              <select
                value={filter.cluster === null ? '' : String(filter.cluster)}
                onChange={(event) => patch({ cluster: event.target.value === '' ? null : Number(event.target.value) })}
                style={{ fontSize: TYPE.caption, padding: '3px 6px', borderRadius: 7, border: `1px solid ${C.hair}`, color: C.sub, maxWidth: 200 }}
              >
                <option value="">全部</option>
                {props.clusters.map(item => (
                  <option key={item.id} value={item.id}>{item.label} 周边（{item.size} 人）</option>
                ))}
              </select>
            </FilterGroup>
          ) : null}
          <FilterGroup title="关系时间">
            <input type="date" value={filter.from} onChange={(event) => patch({ from: event.target.value })}
              style={{ fontSize: TYPE.micro, border: `1px solid ${C.hair}`, borderRadius: 6, padding: '2px 4px', color: C.sub, width: 104 }} />
            <span style={{ fontSize: TYPE.micro, color: C.faint }}>至</span>
            <input type="date" value={filter.to} onChange={(event) => patch({ to: event.target.value })}
              style={{ fontSize: TYPE.micro, border: `1px solid ${C.hair}`, borderRadius: 6, padding: '2px 4px', color: C.sub, width: 104 }} />
          </FilterGroup>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" style={chipStyle(filter.crossOnly, '#7e22ce')}
              onClick={() => patch({ crossOnly: !filter.crossOnly })}>
              只看跨检材
            </button>
            <button type="button" style={chipStyle(filter.withCluesOnly, C.inkSoft)}
              onClick={() => patch({ withCluesOnly: !filter.withCluesOnly })}>
              只看有线索
            </button>
            <button type="button" style={chipStyle(filter.neighbourOnly, C.accent)}
              title={props.hasSelection ? '只看与当前选中主体直接相连的人' : '先点选一个主体'}
              onClick={() => patch({ neighbourOnly: !filter.neighbourOnly })}>
              只看邻居
            </button>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: `1px solid ${C.hairSoft}`, paddingTop: 7 }}>
            <span style={{ fontSize: TYPE.micro, color: C.faint }}>筛选只淡化，不改动构图</span>
            <button type="button" onClick={props.onReset} style={chipStyle(false, C.mute)}>清空</button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function FilterGroup({ title, children }: { title: string, children: ReactNode }): ReactNode {
  return (
    <div>
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 4 }}>{title}</div>
      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>{children}</div>
    </div>
  )
}

/**
 * W3.5 图例：三组（主体/关系/证据），每组带计数并可点击开关。
 * 图例不再是"说明文字"，而是筛选器——看到 12 条资金边，点一下就能只看它。
 */
export function Legend(props: {
  counts: { roles: Record<string, number>, kinds: Record<string, number>, proof: Record<string, number> }
  /** 屏上实际画出的关系条数。维度分项会把同一条边计入它的每个维度，
   *  求和必然大于它——标题必须报边数，否则图例「24 条」与顶栏「22 条」打架。 */
  edgeTotal: number
  activeKinds: readonly string[]
  roles: readonly string[]
  proof: readonly string[]
  open: boolean
  onToggleOpen: () => void
  onKind: (key: string) => void
  onRole: (key: string) => void
  onProof: (key: string) => void
}): ReactNode {
  const { counts } = props
  const totalKinds = KIND_KEYS.reduce((sum, key) => sum + (counts.kinds[key] ?? 0), 0)
  return (
    <div data-graph-legend style={{ ...panelStyle(), borderRadius: 10, overflow: 'hidden', maxWidth: 420 }}>
      <button
        type="button"
        onClick={props.onToggleOpen}
        title={`屏上 ${props.edgeTotal} 条关系；按维度分项合计 ${totalKinds} 项（一条关系可同时属于多个维度）`}
        style={{
          width: '100%', display: 'flex', alignItems: 'center', gap: 6,
          border: 'none', background: 'transparent', cursor: 'pointer',
          padding: '7px 10px', color: C.sub, fontSize: TYPE.caption,
        }}
      >
        <b style={{ color: C.ink }}>图例</b>
        <span style={{ color: C.mute }}>{props.edgeTotal} 条关系</span>
        <span style={{ marginLeft: 'auto', color: C.faint }}>{props.open ? '收起' : '展开'}</span>
      </button>
      {props.open ? (
        <div style={{ padding: '0 10px 9px', display: 'flex', flexDirection: 'column', gap: 7 }}>
          <div>
            <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 3 }}>主体（形状＝类型）</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {ROLE_KEYS.map((key) => {
                const style = roleStyle(key)
                const on = props.roles.includes(key)
                return (
                  <button key={key} type="button"
                    onClick={() => props.onRole(key)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 4,
                      border: 'none', background: on ? C.accentSoft : 'transparent',
                      borderRadius: 6, padding: '2px 5px', cursor: 'pointer',
                      fontSize: TYPE.micro, color: on ? C.accent : C.sub,
                    }}>
                    <ShapeSample shape={style.shape} fill={style.fill} ink={style.ink} />
                    {style.label}
                    <span style={{ color: C.faint }}>{counts.roles[key] ?? 0}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <div>
            <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 3 }}>关系（颜色＝种类，粗细＝次数）</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 10px' }}>
              {KIND_KEYS.map((key) => {
                const count = counts.kinds[key] ?? 0
                if (count === 0) return null
                const style = kindStyle(key)
                const on = props.activeKinds.includes(key)
                return (
                  <button key={key} type="button"
                    onClick={() => props.onKind(key)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 5,
                      border: 'none', background: on ? C.accentSoft : 'transparent',
                      borderRadius: 6, padding: '2px 4px', cursor: 'pointer',
                      fontSize: TYPE.micro, color: on ? C.accent : C.sub, textAlign: 'left',
                    }}>
                    <LineSample dash={style.dash} tone={style.tone} />
                    {style.label}
                    <span style={{ color: C.faint }}>{count}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <div>
            <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 3 }}>关系线型（证据档优先）</div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: TYPE.micro, color: C.sub }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <LineSample dash={undefined} tone={C.mute} />
                有记录
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <LineSample dash={DASH.dot} tone={C.mute} />
                推断
              </span>
              <span style={{ color: C.faint, lineHeight: '16px' }}>其余按关系种类的线型</span>
            </div>
          </div>
          <div>
            <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 3 }}>主体描边（虚实＝证据状态）</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {PROOF_KEYS.map((key) => {
                const on = props.proof.includes(key)
                return (
                  <button key={key} type="button" title={PROOF[key].hint}
                    onClick={() => props.onProof(key)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 4,
                      border: 'none', background: on ? C.accentSoft : 'transparent',
                      borderRadius: 6, padding: '2px 5px', cursor: 'pointer',
                      fontSize: TYPE.micro, color: on ? C.accent : C.sub,
                    }}>
                    <svg width={20} height={10}>
                      <rect x={1} y={1} width={18} height={8} rx={3} fill="none"
                        stroke={C.mute} strokeWidth={1.5} strokeDasharray={PROOF[key].dash} />
                    </svg>
                    {PROOF[key].label}
                    <span style={{ color: C.faint }}>{counts.proof[key] ?? 0}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <div style={{ fontSize: TYPE.micro, color: C.faint, lineHeight: 1.5 }}>
            滚轮缩放 · 拖拽平移 · 双击主体放大 · 拖动卡片手动摆位 · Tab 遍历主体 · 「找路径」点两个人看怎么连上的
          </div>        </div>
      ) : null}
    </div>
  )
}

/** W8.1 规模提示：超过 200 个主体时明说"现在是抽样/胶囊"，别让人以为图就这么多。 */
export function ScaleNotice({ total, onContinue }: { total: number, onContinue?: () => void }): ReactNode {
  if (total <= 200) return null
  return (
    <div style={{
      ...panelStyle(), padding: '7px 11px', fontSize: TYPE.caption, color: C.sub,
      display: 'flex', alignItems: 'center', gap: 8, maxWidth: 560,
    }}>
      <b style={{ color: C.warn }}>共 {total} 个主体</b>
      <span>已自动切成胶囊标签，避免文字互相压住。</span>
      {onContinue !== undefined ? (
        <button type="button" onClick={onContinue} style={chipStyle(false, C.accent)}>
          仍要显示全部
        </button>
      ) : null}
    </div>
  )
}

/** W2.4 节点浮卡。 */
export function NodeTipCard(props: {
  node: GraphNode
  x: number
  y: number
  bounds: { w: number, h: number }
  clusterLabel: string
}): ReactNode {
  const { node, bounds } = props
  const suspicion = suspicionStyle(node.suspicion_top)
  const role = roleStyle(node.role)
  const width = 276
  return (
    <div data-graph-node-tip style={{
      position: 'absolute',
      left: Math.max(8, Math.min(props.x + 16, bounds.w - width - 8)),
      top: Math.max(8, Math.min(props.y + 16, bounds.h - 172)),
      width,
      pointerEvents: 'none',
      ...panelStyle(),
      background: 'rgba(255,255,255,0.98)',
      padding: '9px 11px', zIndex: 6,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <b style={{ fontSize: TYPE.body, color: C.ink }}>{node.label}</b>
        <span style={tagStyle('transparent', suspicion.color)}>{suspicion.label}</span>
        <span style={{ fontSize: TYPE.micro, color: C.faint }}>{role.label}</span>
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginTop: 5 }}>
        {node.clue_count} 条线索 · {node.degree} 条关系
        {props.clusterLabel.length > 0 ? ` · ${props.clusterLabel}` : ''}
      </div>
      {node.anchors.length > 0 ? (
        <div style={{ fontSize: TYPE.micro, color: C.sub, marginTop: 2 }}>{node.anchors.join('、')}</div>
      ) : null}
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginTop: 2 }}>
        {node.kinds.map(kind => kindStyle(kind).label).join(' · ')}
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.accent, marginTop: 6 }}>点击查看关系与支撑线索</div>
    </div>
  )
}

/** W2.4 / W7.3 边浮卡：说清"这条线是什么"，时间缺失就写缺失。 */
export function EdgeTipCard(props: {
  edge: GraphEdge
  from?: GraphNode | undefined
  to?: GraphNode | undefined
  x: number
  y: number
  bounds: { w: number, h: number }
}): ReactNode {
  const { edge, from, to, bounds } = props
  if (from === undefined || to === undefined) return null
  const kind = kindStyle(primaryKind(edge.kinds))
  const width = 312
  return (
    <div data-graph-edge-tip style={{
      position: 'absolute',
      left: Math.max(8, Math.min(props.x + 16, bounds.w - width - 8)),
      top: Math.max(8, Math.min(props.y + 16, bounds.h - 196)),
      width,
      pointerEvents: 'none',
      ...panelStyle(),
      background: 'rgba(255,255,255,0.98)',
      padding: '9px 11px', zIndex: 6,
    }}>
      <div style={{ fontSize: TYPE.body, color: C.ink, display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'baseline' }}>
        <b>{from.label}</b>
        <span style={{ color: kind.tone }}>
          {edge.type === 'transfer' ? '→' : edge.tier === 'inference' ? '⋯' : edge.tier === 'contact' ? '═' : '—'}
        </span>
        <b>{to.label}</b>
        {edge.dir === 'both' ? <span style={{ fontSize: TYPE.micro, color: C.mute }}>双向</span> : null}
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginTop: 5 }}>
        {edge.type === 'transfer'
          ? '资金往来（按行为词判定，方向取自叙述顺序）'
          : edge.tier === 'contact'
            ? ((edge.channels ?? []).includes('private')
                ? '私聊直接对话记录（可回查原文）'
                : '同处一个群（按群号匹配）')
            : edge.tier === 'inference'
              ? '推断关系：由同案特征推演，未见直接记录'
              : '同一条线索中被一起提及'}
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.sub, marginTop: 3 }}>
        {edge.tier === 'contact'
          ? `${edge.weight} 处会话记录`
          : edge.tier === 'inference' ? `${edge.weight} 条推断` : `${edge.weight} 条线索支撑`} · {kind.label}
        {edge.sources > 0 ? ` · ${edge.sources} 个来源` : ''}
        {edge.cross_task === true ? ' · 跨检材' : ''}
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.sub, marginTop: 2 }}>
        时间：{edge.first_local.length > 0 ? spanText(edge.first_local, edge.last_local) : '未标注'}
        {edge.grade.length > 0 ? ` · 证据 ${edge.grade}` : ''}
      </div>
      {edge.sample.length > 0 ? (
        <div style={{ fontSize: TYPE.micro, color: C.inkSoft, lineHeight: 1.55, marginTop: 6,
          display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {edge.sample}
        </div>
      ) : null}
      <div style={{ fontSize: TYPE.micro, color: C.faint, marginTop: 5 }}>
        点击查看这条关系的全部线索
      </div>
    </div>
  )
}

/** W12.5 四态：空 / 载入 / 失败 / 无结果。 */
export function GraphStateView(props: {
  kind: 'empty' | 'loading' | 'error'
  detail?: string
}): ReactNode {
  const state = GRAPH_STATE[props.kind]
  if (props.kind === 'loading') {
    return (
      <div style={{ padding: 32, display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 420 }}>
        <div style={{ fontSize: TYPE.body, color: C.inkSoft, fontWeight: 600 }}>{state.title}</div>
        <div style={{ fontSize: TYPE.caption, color: C.mute, lineHeight: 1.6 }}>{state.body}</div>
        {[0, 1, 2].map(index => (
          <div key={index} style={{
            height: index === 0 ? 18 : 12, borderRadius: 6,
            width: ['72%', '54%', '63%'][index],
            background: 'linear-gradient(90deg, rgba(148,163,184,0.14), rgba(148,163,184,0.28), rgba(148,163,184,0.14))',
          }} />
        ))}
      </div>
    )
  }
  return (
    <div style={{ padding: 32, maxWidth: 460 }}>
      <div style={{ fontSize: TYPE.title, color: props.kind === 'error' ? C.danger : C.inkSoft, fontWeight: 600 }}>
        {state.title}
      </div>
      <div style={{ fontSize: TYPE.caption, color: C.mute, marginTop: 6, lineHeight: 1.65 }}>{state.body}</div>
      {props.detail !== undefined && props.detail.length > 0 ? (
        <div style={{ fontSize: TYPE.micro, color: C.faint, marginTop: 6 }}>{props.detail}</div>
      ) : null}
    </div>
  )
}

/** 断言分级徽标（W13.5）。 */
export function ClaimBadge({ claim }: { claim?: string | undefined }): ReactNode {
  const style = claimStyle(claim ?? 'PENDING')
  return <span style={tagStyle('transparent', style.color)} title={style.hint}>{style.label}</span>
}

/**
 * W6.3 路径模式的操作条。
 *
 * 三种状态共用一个位置：正在选起点、正在选终点、已经算出来了。位置固定是
 * 有意的——选起点和选终点之间视线不能跳，否则人会忘了自己在干什么。
 */
export function PathBar(props: {
  stage: 'from' | 'to'
  fromLabel: string
  path?: GraphPath | undefined
  names: string[]
  note?: string | undefined
  maxHops?: number
  onCancel: () => void
  onClear: () => void
  onPickNode: (key: string) => void
}): ReactNode {
  const { path } = props
  const maxHops = props.maxHops ?? PATH_MAX_HOPS
  if (path === undefined) {
    return (
      <div data-graph-path-bar style={{
        ...panelStyle(), padding: '7px 11px', display: 'flex', alignItems: 'center',
        gap: 8, fontSize: TYPE.caption, color: C.sub, maxWidth: 560, flexWrap: 'wrap',
      }}>
        <b style={{ color: C.accent }}>找路径</b>
        <span>
          {props.stage === 'from'
            ? '先点一个主体作为起点'
            : `已选「${props.fromLabel}」，再点一个主体作为终点（最多 ${maxHops} 跳）`}
        </span>
        {props.note !== undefined && props.note.length > 0 ? (
          <span style={{ color: C.warn }}>{props.note}</span>
        ) : null}
        <button type="button" onClick={props.onCancel} style={chipStyle(false, C.mute)}>取消</button>
      </div>
    )
  }
  if (path.hops === 0) {
    return (
      <div data-graph-path-bar style={{
        ...panelStyle(), padding: '7px 11px', display: 'flex', alignItems: 'center',
        gap: 8, fontSize: TYPE.caption, color: C.sub, maxWidth: 560,
      }}>
        <span>同一个主体，无法与自己找路径。</span>
        <button type="button" onClick={props.onClear} style={chipStyle(false, C.mute)}>知道了</button>
      </div>
    )
  }
  return (
    <div data-graph-path-bar data-hops={path.hops} style={{
      ...panelStyle(), padding: '7px 11px', display: 'flex', alignItems: 'center',
      gap: 6, flexWrap: 'wrap', fontSize: TYPE.caption, color: C.sub, maxWidth: 620,
    }}>
      <b style={{ color: C.accent }}>{path.hops} 跳</b>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
        {path.nodes.map((key, index) => (
          <span key={`${key}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            {index > 0 ? <span style={{ color: C.faint }}>→</span> : null}
            <button
              type="button"
              onClick={() => props.onPickNode(key)}
              style={{
                border: 'none', background: C.accentSoft, color: C.ink,
                borderRadius: 6, padding: '1px 6px', cursor: 'pointer',
                fontSize: TYPE.caption, fontWeight: index === 0 || index === path.nodes.length - 1 ? 600 : 400,
              }}
            >
              {props.names[index] ?? key}
            </button>
          </span>
        ))}
      </span>
      <span style={{ color: C.faint }}>依次相连</span>
      <button type="button" onClick={props.onClear} style={chipStyle(false, C.mute)}>清空</button>
    </div>
  )
}

/**
 * W6.4 保存视图。
 *
 * 只存"我怎么看"，不存数据。列表按当前检材范围分档——换一批检材，
 * 上一批的筛法没有意义，硬套上去只会得到一张空图。
 */
export function ViewBook(props: {
  open: boolean
  views: readonly SavedView[]
  onToggle: () => void
  onSave: (name: string) => void
  onApply: (id: string) => void
  onDelete: (id: string) => void
}): ReactNode {
  const [draft, setDraft] = useState('')
  const commit = (): void => {
    props.onSave(draft.trim())
    setDraft('')
  }
  return (
    <div style={{ position: 'relative' }}>
      <button type="button" onClick={props.onToggle} aria-expanded={props.open}
        style={chipStyle(props.open || props.views.length > 0, C.accent)}
        title="把这屏的筛选、折叠和缩放存下来，下次一键还原">
        视图{props.views.length > 0 ? ` ${props.views.length}` : ''}
      </button>
      {props.open ? (
        <div data-graph-views style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, width: 296,
          ...panelStyle(), padding: 9, zIndex: 9, display: 'flex', flexDirection: 'column', gap: 7,
        }}>
          <div style={{ display: 'flex', gap: 5 }}>
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); commit() }
                if (event.key === 'Escape') { event.stopPropagation(); props.onToggle() }
              }}
              placeholder="给这屏起个名，如「主犯圈」"
              aria-label="视图名称"
              style={{
                flex: 1, minWidth: 0, fontSize: TYPE.caption, color: C.ink,
                border: `1px solid ${C.hair}`, borderRadius: 7, padding: '4px 7px', outline: 'none',
              }}
            />
            <button type="button" onClick={commit} style={chipStyle(true, C.accent)}>保存</button>
          </div>
          {props.views.length === 0 ? (
            <div style={{ fontSize: TYPE.micro, color: C.mute, lineHeight: 1.6 }}>
              还没有保存过视图。筛好、收好关联圈、摆好位置之后点「保存」，
              下次打开这个案子直接还原。
            </div>
          ) : props.views.map((item) => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                onClick={() => props.onApply(item.id)}
                style={{
                  flex: 1, minWidth: 0, textAlign: 'left', border: 'none', cursor: 'pointer',
                  background: 'transparent', borderRadius: 7, padding: '4px 6px',
                  display: 'flex', alignItems: 'baseline', gap: 6,
                }}
              >
                <span style={{
                  flex: 1, minWidth: 0, fontSize: TYPE.caption, color: C.ink,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {item.name}
                </span>
                <span style={{ fontSize: TYPE.micro, color: C.faint, flexShrink: 0 }}>
                  {viewAge(item.at)}
                </span>
              </button>
              <button
                type="button"
                onClick={() => props.onDelete(item.id)}
                title="删除这个视图"
                aria-label={`删除视图 ${item.name}`}
                style={{
                  border: 'none', background: 'transparent', color: C.faint,
                  cursor: 'pointer', fontSize: 13, lineHeight: 1, padding: '2px 4px',
                }}
              >
                ×
              </button>
            </div>
          ))}
          <div style={{ borderTop: `1px solid ${C.hairSoft}`, paddingTop: 6, fontSize: TYPE.micro, color: C.faint, lineHeight: 1.5 }}>
            视图保存在本机浏览器，不随交付包分发。
          </div>
        </div>
      ) : null}
    </div>
  )
}

export const CHROME_KINDS = KIND
