/**
 * 主体抽屉：概览 / 线索 / 关系三个页签（W7.1–7.4）。
 *
 * 之前是一个滚动列表：主体信息、关系、线索全堆在一起，看点关系要滚过十几条
 * 线索。改成页签后，三种问题各有各的位置——"这人是谁""他干了什么"
 * "他和谁有关"——而且页签状态按主体记住。
 */

import { useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { GRAPH_STATE, TERMS, claimStyle, clipSentences, relationSentence, spanText } from './graph/copy'
import { ClaimBadge, chipStyle, tagStyle } from './GraphChrome'
import {
  C, PROOF, TYPE, kindStyle, primaryKind, roleStyle, suspicionStyle,
} from './graph/theme'
import type { CardNode, GraphClue, GraphData, GraphEdge, GraphNode } from './graph/types'

export type DrawerTab = 'overview' | 'clues' | 'relations'

export interface GraphDrawerProps {
  node: GraphNode
  card?: CardNode | undefined
  data: GraphData
  relations: GraphEdge[]
  clues: GraphClue[]
  cluesLoading: boolean
  clusterLabel: string
  pinned: boolean
  width: number
  tab: DrawerTab
  activeEdge?: string | undefined
  edgeClues: GraphClue[]
  edgeCluesLoading: boolean
  onTab: (tab: DrawerTab) => void
  onClose: () => void
  onPin: () => void
  onWidth: (width: number) => void
  onFocusNode: (key: string) => void
  onEdge: (edge: GraphEdge) => void
  onExpand: () => void
  expanded: boolean
}

const TABS: { key: DrawerTab, label: string }[] = [
  { key: 'overview', label: '概览' },
  { key: 'clues', label: '线索' },
  { key: 'relations', label: '关系' },
]

export function GraphDrawer(props: GraphDrawerProps): ReactNode {
  const { node, relations, clues } = props
  const role = roleStyle(node.role)
  const suspicion = suspicionStyle(node.suspicion_top)
  const [openClue, setOpenClue] = useState<string | undefined>(undefined)

  const facts = clues.filter(clue => (clue.claim ?? 'FACT') === 'FACT').length
  const inferences = clues.filter(clue => (clue.claim ?? '') === 'INFERENCE').length
  const times = clues.map(clue => clue.when).filter(text => text.length > 0).sort()
  const first = times[0]
  const last = times[times.length - 1]

  const startResize = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startW = props.width
    const move = (moveEvent: PointerEvent): void => {
      // 向左拖变宽：起点减去当前点。
      const next = Math.min(560, Math.max(320, startW + (startX - moveEvent.clientX)))
      props.onWidth(next)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <div data-graph-drawer style={{
      position: 'absolute', top: 12, right: 12, bottom: 12, width: props.width,
      background: 'rgba(255,255,255,0.98)',
      border: `1px solid ${C.hair}`, borderRadius: 14,
      boxShadow: '0 8px 28px rgba(15,23,42,0.14)',
      display: 'flex', flexDirection: 'column', overflow: 'hidden',
      transition: 'width 120ms ease',
    }}>
      <div
        onPointerDown={startResize}
        title="拖动调整宽度"
        style={{
          position: 'absolute', left: 0, top: 0, bottom: 0, width: 6,
          cursor: 'ew-resize', zIndex: 2,
        }}
      />
      <div style={{ padding: '12px 14px 8px', borderBottom: `1px solid ${C.hairSoft}` }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <b style={{ fontSize: TYPE.lead, color: C.ink }}>{node.label}</b>
              <span style={tagStyle('transparent', suspicion.color)}>{suspicion.label}</span>
              <span style={{ fontSize: TYPE.micro, color: C.mute }}>{role.label}</span>
              {node.cross_task === true ? (
                <span style={tagStyle('#f3e8ff', '#7e22ce')}>跨 {node.tasks.length} 包</span>
              ) : null}
              {props.pinned ? <span style={tagStyle(C.accentSoft, C.accent)}>已固定</span> : null}
            </div>
            <div style={{ fontSize: TYPE.micro, color: C.mute, marginTop: 5, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span>{node.clue_count} 条线索</span>
              <span>·</span>
              <span>{relations.length} 条关系</span>
              {props.clusterLabel.length > 0 ? <><span>·</span><span>{props.clusterLabel}</span></> : null}
            </div>
          </div>
          <button type="button" onClick={props.onPin}
            title={props.pinned ? '取消固定（点地图别处会切换主体）' : '固定此主体（点地图别处不切换）'}
            style={{
              border: `1px solid ${props.pinned ? C.accent : C.hair}`,
              background: props.pinned ? C.accentSoft : C.paper,
              color: props.pinned ? C.accent : C.mute,
              borderRadius: 7, padding: '2px 7px', fontSize: TYPE.micro, cursor: 'pointer',
            }}>
            {props.pinned ? '已固定' : '固定'}
          </button>
          <button type="button" onClick={props.onClose} aria-label="关闭详情"
            style={{ border: 'none', background: 'transparent', color: C.faint, fontSize: 17, cursor: 'pointer', lineHeight: 1, padding: 2 }}>
            ×
          </button>
        </div>
        <div style={{ display: 'flex', gap: 2, marginTop: 9 }}>
          {TABS.map((tab) => {
            const on = props.tab === tab.key
            return (
              <button key={tab.key} type="button" data-drawer-tab={tab.key} onClick={() => props.onTab(tab.key)}
                style={{
                  border: 'none', background: on ? C.accentSoft : 'transparent',
                  color: on ? C.accent : C.sub, fontWeight: on ? 600 : 400,
                  fontSize: TYPE.caption, padding: '5px 12px', borderRadius: 7, cursor: 'pointer',
                }}>
                {tab.label}
                {tab.key === 'relations' ? ` ${relations.length}` : ''}
                {tab.key === 'clues' ? ` ${node.clue_count}` : ''}
              </button>
            )
          })}
        </div>
      </div>

      <div style={{ flex: 1, overflow: 'auto', padding: '10px 14px 14px' }}>
        {props.tab === 'overview' ? (
          <Overview node={node} clues={clues} first={first} last={last}
            facts={facts} inferences={inferences} clusterLabel={props.clusterLabel}
            relations={relations} onFocusNode={props.onFocusNode}
            onExpand={props.onExpand} expanded={props.expanded}
            nameOf={(key) => props.data.nodes.find(item => item.key === key)?.label ?? key} />
        ) : null}

        {props.tab === 'clues' ? (
          <>
            <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 6 }}>
              支撑线索（共 {node.clue_count} 条，已回取 {clues.length} 条）
            </div>
            {props.cluesLoading ? <div style={{ fontSize: TYPE.caption, color: C.faint }}>加载中…</div> : null}
            {clues.map((clue) => {
              const id = `${clue.task}-${clue.id}`
              const open = openClue === id
              const clip = clipSentences(clue.narrative, open ? 4000 : 150)
              return (
                <div key={id} style={{
                  borderLeft: `3px solid ${kindStyle(clue.type === '资金异常' ? 'fund' : 'social').tone}`,
                  background: C.canvas, borderRadius: '0 8px 8px 0',
                  padding: '7px 9px', marginBottom: 6,
                }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', marginBottom: 3, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: TYPE.micro, color: C.inkSoft, fontWeight: 600 }}>{clue.type}</span>
                    <ClaimBadge claim={clue.claim} />
                    <span style={{ fontSize: TYPE.micro, color: suspicionStyle(clue.suspicion).color }}>
                      {suspicionStyle(clue.suspicion).label}
                    </span>
                    <span style={{ fontSize: TYPE.micro, color: C.faint, marginLeft: 'auto' }}>
                      {clue.grade.length > 0 ? clue.grade : '未评级'}
                    </span>
                  </div>
                  <div style={{ fontSize: TYPE.caption, color: C.inkSoft, lineHeight: 1.6 }}>
                    {clip.text}
                    {clip.cut ? (
                      <button type="button" onClick={() => setOpenClue(open ? undefined : id)}
                        style={{ border: 'none', background: 'transparent', color: C.accent, fontSize: TYPE.micro, cursor: 'pointer', padding: 0, marginLeft: 2 }}>
                        {open ? '收起' : '展开'}
                      </button>
                    ) : null}
                  </div>
                  <div style={{ fontSize: TYPE.micro, color: C.faint, marginTop: 3, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {clue.when.length > 0 ? <span>{clue.when}</span> : null}
                    {clue.source !== undefined && clue.source.length > 0 ? <span>{clue.source}</span> : null}
                  </div>
                </div>
              )
            })}
            {!props.cluesLoading && clues.length === 0 ? (
              <div style={{ fontSize: TYPE.caption, color: C.faint }}>该主体暂无可回取线索</div>
            ) : null}
          </>
        ) : null}

        {props.tab === 'relations' ? (
          <Relations node={node} relations={relations} data={props.data}
            activeEdge={props.activeEdge} edgeClues={props.edgeClues}
            edgeCluesLoading={props.edgeCluesLoading}
            onFocusNode={props.onFocusNode} onEdge={props.onEdge} />
        ) : null}
      </div>

      <div style={{ borderTop: `1px solid ${C.hairSoft}`, padding: '7px 14px', fontSize: TYPE.micro, color: C.faint }}>
        双击主体可聚焦 · 拖动卡片可手动摆位 · 拖左边框可调宽
      </div>
    </div>
  )
}

function Overview(props: {
  node: GraphNode
  clues: GraphClue[]
  first?: string | undefined
  last?: string | undefined
  facts: number
  inferences: number
  clusterLabel: string
  relations: GraphEdge[]
  expanded: boolean
  onExpand: () => void
  onFocusNode: (key: string) => void
  nameOf: (key: string) => string
}): ReactNode {
  const { node } = props
  const top = props.relations.slice(0, 4)
  return (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 10 }}>
        <Stat label="线索" value={node.clue_count} unit="条" hint="该主体关联的全部线索条数" />
        <Stat label="关系" value={props.relations.length} unit="条"
          hint="当前筛选下画出的关系条数（全量关系见「关系」页签）" />
        {/* 事实/推断只统计已回取的样本，不是全部线索——标了"已回取"才不会被
            读成"64 条线索里只有 1 条是事实"。 */}
        <Stat label="已回取·事实" value={props.facts} unit="条"
          hint={`仅统计已回取的 ${props.clues.length} 条线索中有原文支撑的`} />
        <Stat label="已回取·推断" value={props.inferences} unit="条"
          hint={`仅统计已回取的 ${props.clues.length} 条线索中属于模型推断的`} />
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 6 }}>身份</div>
      <div style={{ fontSize: TYPE.caption, color: C.sub, lineHeight: 1.7, marginBottom: 10 }}>
        {node.anchors.length > 0 ? <>编号：{node.anchors.join('、')}<br /></> : null}
        {node.aliases.length > 0 ? <>又称：{node.aliases.join('、')}<br /></> : null}
        {props.clusterLabel.length > 0 ? <>{TERMS.cluster}：{props.clusterLabel}<br /></> : null}
        {props.first !== undefined ? <>涉及时间：{spanText(props.first, props.last)}</> : <span style={{ color: C.faint }}>时间：未标注</span>}
      </div>
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 5 }}>关系维度</div>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 10 }}>
        {node.kinds.length === 0
          ? <span style={{ fontSize: TYPE.micro, color: C.faint }}>暂无</span>
          : node.kinds.map(kind => (
            <span key={kind} style={tagStyle('rgba(15,23,42,0.05)', kindStyle(kind).tone)}>
              {kindStyle(kind).label}
            </span>
          ))}
      </div>
      {top.length > 0 ? (
        <>
          <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 5 }}>主要关系</div>
          {top.map(edge => {
            const otherKey = edge.a === node.key ? edge.b : edge.a
            return (
              <button key={`${edge.a}-${edge.b}`} type="button" onClick={() => props.onFocusNode(otherKey)}
                style={{
                  width: '100%', textAlign: 'left', border: `1px solid ${C.hairSoft}`,
                  background: C.paper, borderRadius: 8, padding: '6px 9px',
                  cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4,
                }}>
                <span style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, background: kindStyle(primaryKind(edge.kinds)).tone }} />
                <span style={{ flex: 1, fontSize: TYPE.caption, color: C.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {props.nameOf(otherKey)}
                </span>
                <span style={{ fontSize: TYPE.micro, color: C.faint }}>
                  {edge.type === 'transfer'
                    ? '资金'
                    : edge.tier === 'contact'
                      ? ((edge.channels ?? []).includes('private') ? '直接对话' : '同群')
                      : edge.tier === 'inference' ? '推断' : '同线索'} ×{edge.weight}
                </span>
              </button>
            )
          })}
        </>
      ) : null}
      <button type="button" onClick={props.onExpand} disabled={props.expanded}
        style={{ ...chipStyle(false, C.accent), marginTop: 8, opacity: props.expanded ? 0.5 : 1, cursor: props.expanded ? 'default' : 'pointer' }}>
        {props.expanded ? '邻居已展开' : '把一个跳的邻居拉进图'}
      </button>
    </>
  )
}

function Relations(props: {
  node: GraphNode
  relations: GraphEdge[]
  data: GraphData
  activeEdge?: string | undefined
  edgeClues: GraphClue[]
  edgeCluesLoading: boolean
  onFocusNode: (key: string) => void
  onEdge: (edge: GraphEdge) => void
}): ReactNode {
  const { node, relations } = props
  if (relations.length === 0) {
    return <div style={{ fontSize: TYPE.caption, color: C.faint }}>{GRAPH_STATE.noNeighbour}</div>
  }
  const nameOf = (key: string): string => props.data.nodes.find(item => item.key === key)?.label ?? key
  return (
    <>
      <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 6 }}>
        点一条关系看它的原文依据；下面的句子可以直接抄进报告
      </div>
      {relations.map((edge) => {
        const otherKey = edge.a === node.key ? edge.b : edge.a
        const from = edge.a === node.key ? node.label : nameOf(edge.a)
        const to = edge.a === node.key ? nameOf(edge.b) : node.label
        const sentence = relationSentence({
          from: edge.a === node.key ? node.label : nameOf(edge.a),
          to: edge.a === node.key ? nameOf(edge.b) : node.label,
          type: edge.type,
          kinds: edge.kinds,
          weight: edge.weight,
          dir: edge.dir,
          crossTask: edge.cross_task,
          firstLocal: edge.first_local,
          lastLocal: edge.last_local,
        })
        void from
        void to
        const id = `${edge.a}>${edge.b}`
        const active = props.activeEdge === id
        return (
          <div key={id} style={{ marginBottom: 6 }}>
            <button type="button" onClick={() => props.onEdge(edge)}
              style={{
                width: '100%', textAlign: 'left', cursor: 'pointer',
                border: `1px solid ${active ? C.accent : C.hairSoft}`,
                background: active ? C.accentSoft : C.paper,
                borderRadius: 8, padding: '7px 9px',
              }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                <span style={{ fontSize: TYPE.micro, color: kindStyle(primaryKind(edge.kinds)).tone, fontWeight: 600 }}>
                  {kindStyle(primaryKind(edge.kinds)).label}
                </span>
                <span style={{ fontSize: TYPE.micro, color: C.faint, marginLeft: 'auto' }}>
                  {edge.grade.length > 0 ? edge.grade : '未评级'}
                  {edge.cross_task === true ? ' · 跨检材' : ''}
                </span>
              </div>
              <div style={{ fontSize: TYPE.caption, color: C.inkSoft, lineHeight: 1.6 }}>{sentence}</div>
              <div style={{ fontSize: TYPE.micro, color: C.mute, marginTop: 3 }}>
                {PROOF[edge.weight >= 2 ? 'corroborated' : 'single'].label}
                {edge.sources > 0 ? ` · ${edge.sources} 个来源` : ''}
              </div>
            </button>
            {active ? (
              <div style={{ marginTop: 5, paddingLeft: 2 }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 4 }}>
                  <button type="button" onClick={() => props.onFocusNode(otherKey)} style={chipStyle(false, C.accent)}>
                    定位这个主体
                  </button>
                  <button type="button"
                    onClick={() => { void navigator.clipboard?.writeText(sentence).catch(() => undefined) }}
                    style={chipStyle(false, C.mute)}>
                    复制这句话
                  </button>
                </div>
                <div style={{ fontSize: TYPE.micro, color: C.mute, marginBottom: 4 }}>
                  支撑线索（{edge.clue_ids.length} 条）
                </div>
                {props.edgeCluesLoading ? <div style={{ fontSize: TYPE.micro, color: C.faint }}>加载中…</div> : null}
                {props.edgeClues.map(clue => (
                  <div key={`${clue.task}-${clue.id}`} style={{
                    background: C.canvas, borderRadius: 7, padding: '6px 8px', marginBottom: 4,
                  }}>
                    <div style={{ display: 'flex', gap: 5, alignItems: 'baseline', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: TYPE.micro, color: C.inkSoft, fontWeight: 600 }}>{clue.type}</span>
                      <ClaimBadge claim={clue.claim} />
                      <span style={{ fontSize: TYPE.micro, color: C.faint }}>{clue.when}</span>
                    </div>
                    <div style={{ fontSize: TYPE.micro, color: C.inkSoft, lineHeight: 1.55, marginTop: 2 }}>
                      {clipSentences(clue.narrative, 160).text}
                    </div>
                  </div>
                ))}
                {!props.edgeCluesLoading && props.edgeClues.length === 0 ? (
                  <div style={{ fontSize: TYPE.micro, color: C.faint }}>{GRAPH_STATE.detailEmpty}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

function Stat(props: { label: string, value: number, unit: string, hint?: string }): ReactNode {
  const style: CSSProperties = {
    border: `1px solid ${C.hairSoft}`, borderRadius: 8, padding: '6px 8px',
    background: C.paper,
  }
  return (
    <div style={style} title={props.hint}>
      <div style={{ fontSize: TYPE.micro, color: C.mute }}>{props.label}</div>
      <div style={{ fontSize: TYPE.title, color: C.ink, fontWeight: 700, lineHeight: 1.3 }}>
        {props.value}
        <span style={{ fontSize: TYPE.micro, color: C.faint, fontWeight: 400, marginLeft: 3 }}>{props.unit}</span>
      </div>
    </div>
  )
}

export const DRAWER_CLAIM = claimStyle
