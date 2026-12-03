/**
 * Right column of the analysis panel: what the run found and what it rests on.
 *
 * Three blocks, none of which reason about the evidence themselves:
 * 1. 本次分析 — counts, so the investigator can see the run produced something;
 * 2. 关联印证 — the event chains the Agent filed. A chain is the Agent's own
 *    judgement that several clues are one incident, grouped by 人地事物时;
 * 3. 引用证据 — the cited records, each opening back at the original.
 *
 * An empty chain list is not an error: it means the Agent has not yet found
 * clues that belong together, which is the normal state early in a run.
 */

import type { ReactNode } from 'react'
import type { ChainView, ClueView, RecordCite, RunView } from './useAnalysisRun.ts'
import { NODE_KIND_LABEL, useAnalysisRun } from './useAnalysisRun.ts'

/** Neutral divider that reads on both light and dark shells. */
const HAIRLINE = 'rgba(128, 128, 128, 0.18)'

const GROUP: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 4,
  alignItems: 'center',
}

const PILL: React.CSSProperties = {
  fontSize: 11,
  padding: '1px 7px',
  borderRadius: 999,
  border: `1px solid ${HAIRLINE}`,
  whiteSpace: 'nowrap',
}

const NODE_PILL: React.CSSProperties = {
  ...PILL,
  border: '1px solid rgba(14, 116, 144, 0.35)',
  background: 'rgba(14, 116, 144, 0.08)',
}

const KIND: React.CSSProperties = {
  fontSize: 10.5,
  opacity: 0.5,
  marginRight: 2,
}

const CHAIN: React.CSSProperties = {
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
  padding: '8px 9px',
  display: 'flex',
  flexDirection: 'column',
  gap: 5,
}

const TITLE: React.CSSProperties = {
  fontSize: 12.5,
  fontWeight: 500,
  lineHeight: 1.45,
}

const SUMMARY: React.CSSProperties = {
  fontSize: 11.5,
  opacity: 0.7,
  lineHeight: 1.6,
}

const CITE: React.CSSProperties = {
  width: '100%',
  textAlign: 'left',
  font: 'inherit',
  fontSize: 11,
  padding: '3px 6px',
  borderRadius: 6,
  border: `1px solid ${HAIRLINE}`,
  background: 'transparent',
  cursor: 'pointer',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const EMPTY: React.CSSProperties = {
  fontSize: 11.5,
  opacity: 0.5,
  lineHeight: 1.6,
}

/** One clue row: type, credibility, evidence text, and its cross-app footprint. */
function ClueRow({ clue, apps }: { clue: ClueView; apps: string[] | undefined }): ReactNode {
  const list = apps ?? []
  // 跨应用印证：引用记录出现在两个及以上聊天应用，正是「抖音 + 微信互证」。
  const cross = list.length >= 2
  return (
    <div style={CHAIN}>
      <div style={GROUP}>
        <span style={NODE_PILL}>{clue.type || '未分类'}</span>
        <span style={PILL}>{clue.evidence_grade || '未评级'}</span>
        {(clue.direction ?? []).length > 0 ? <span style={PILL}>{clue.direction}</span> : null}
        {cross ? (
          <span style={{
            ...PILL,
            border: '1px solid rgba(59, 130, 246, 0.5)',
            background: 'rgba(59, 130, 246, 0.12)',
            fontWeight: 500,
          }}>
            跨应用印证：{list.join(' · ')}
          </span>
        ) : list.length === 1 ? (
          <span style={PILL}>{list[0]}</span>
        ) : null}
      </div>
      <div style={SUMMARY}>{clue.evidence}</div>
      <div style={{ ...EMPTY, opacity: 0.4 }}>引用 {(clue.record_ids ?? []).length} 条记录</div>
    </div>
  )
}

/** One chain: its 人地事物时 nodes and why they belong together. */
function ChainCard({ chain }: { chain: ChainView }): ReactNode {
  const nodes = chain.nodes ?? []
  // slim 投影（/bcp/api/chains 默认）不带 corroborating_sources；summary 理论上
  // 恒在，但老桥/异常载荷下一并防住——这里崩一次整个面板就被 slot 渲染器
  // 罢黜（不再渲染），表现是「AI 分析」高亮但全屏空白。
  const summary = chain.summary ?? ''
  const sources = chain.corroborating_sources ?? []
  return (
    <div style={CHAIN}>
      <div style={TITLE}>{chain.title || '未命名事件'}</div>
      {summary.length > 0 ? <div style={SUMMARY}>{summary}</div> : null}
      {nodes.length > 0 ? (
        <div style={GROUP}>
          {nodes.map((node, index) => (
            <span
              key={`${node.kind}-${index}`}
              style={node.pending_anchors === true
                ? { ...NODE_PILL, opacity: 0.45, border: '1px dashed rgba(128,128,128,0.4)' }
                : NODE_PILL}
              title={node.pending_anchors === true
                ? `${node.label}（待补证据：无线索锚定，Agent 需查询原文后重建链）`
                : node.label}
            >
              <span style={KIND}>{NODE_KIND_LABEL[node.kind] ?? node.kind}</span>
              {node.label}
              {node.pending_anchors === true ? ' ⚠' : null}
            </span>
          ))}
        </div>
      ) : null}
      {sources.length > 0 ? (
        <div style={GROUP}>
          {sources.map(source => (
            <span key={source} style={PILL}>{source}</span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/**
 * @param props - `taskIds` of the current scope, the `sessionId` that separates
 *                this run's clues from the library's, and `onOpenRecord` which
 *                opens one cited record in the data browser.
 * @returns the evidence column.
 */
export function EvidencePanel({ taskIds, sessionId, onOpenRecord }: {
  taskIds: readonly string[]
  sessionId: string | undefined
  onOpenRecord?: ((cite: RecordCite) => void) | undefined
}): ReactNode {
  const run = useAnalysisRun(taskIds, sessionId)

  if (run === undefined) {
    return <div style={EMPTY}>读取本次分析的线索与事件链…</div>
  }

  const { chains, mine, prior, cites }: RunView = run
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-fa-evidence>
      <div style={{ ...EMPTY, borderBottom: `1px solid ${HAIRLINE}`, paddingBottom: 8 }}>
        本次分析：{chains.length} 条事件链 · 本轮 {mine.length} 条线索 · 库内 {prior.length} 条 · {cites.length} 条引用记录
      </div>

      <div>
        <div style={{ ...EMPTY, marginBottom: 5 }}>本轮发现（{mine.length}）</div>
        {mine.length === 0
          ? <div style={EMPTY}>Agent 还没有提交本轮线索：线索一入库就会列在这里。</div>
          : <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {mine.slice(0, 10).map(clue => (
              <ClueRow key={clue.id} clue={clue} apps={run.apps.get(Number(clue.id))} />
            ))}
          </div>}
      </div>

      {prior.length > 0 ? (
        <div>
          <div style={{ ...EMPTY, marginBottom: 5 }}>库内可印证（{prior.length}）</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {prior.slice(0, 5).map(clue => (
              <ClueRow key={`${clue.task_id ?? ''}-${clue.id}`} clue={clue} apps={run.apps.get(Number(clue.id))} />
            ))}
          </div>
          {prior.length > 5
            ? <div style={EMPTY}>其余 {prior.length - 5} 条在线索库里，可让 Agent 用 bcp_query_clues 对照。</div>
            : null}
        </div>
      ) : null}

      <div>
        <div style={{ ...EMPTY, marginBottom: 5 }}>关联印证</div>
        {chains.length === 0
          ? <div style={EMPTY}>还没有跨线索的事件还原：Agent 认定几条线索属于同一事件后，会落成事件链显示在这里。</div>
          : <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {chains.map(chain => <ChainCard key={chain.chain_id} chain={chain} />)}
          </div>}
      </div>

      {cites.length > 0 ? (
        <div>
          <div style={{ ...EMPTY, marginBottom: 5 }}>引用证据（点开回原文）</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {cites.slice(0, 24).map(cite => (
              <button
                key={`${cite.taskId}/${cite.recordId}`}
                type="button"
                style={{ ...CITE, whiteSpace: 'normal', textAlign: 'left', lineHeight: 1.5 }}
                title={cite.recordId}
                onClick={() => { onOpenRecord?.(cite) }}
              >
                <span style={{ opacity: 0.55 }}>
                  {cite.time ?? ''} · {cite.moduleLabel ?? ''}
                </span>
                <br />
                {cite.excerpt ?? cite.recordId}
              </button>
            ))}
          </div>
          {cites.length > 24 ? <div style={EMPTY}>其余 {cites.length - 24} 条引用从线索详情查看。</div> : null}
        </div>
      ) : null}
    </div>
  )
}
