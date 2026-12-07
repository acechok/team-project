/**
 * P0 渲染沙箱：把真实的 GraphPanel 挂起来，用合成数据驱动 5 项改动。
 * 不是为了替代真机验证，而是因为本机 BCP 账号未登录、拿不到案件与图谱数据。
 */
import React from 'react'
import { createRoot } from 'react-dom/client'
import { GraphPanel } from 'D:/ds111/bcp-deploy/bcp-forensics-suite/app/packages/client/ui-forensics-nav/src/client/GraphPanel'

type N = {
  key: string, label: string, type: string, tasks: string[], clue_count: number,
  anchors: string[], suspicion_top: string, kinds: string[], aliases: string[],
  role: string, degree: number, clue_refs: { task: string, id: number }[], cross_task?: boolean,
}
type E = {
  a: string, b: string, type: string, weight: number, clue_ids: number[],
  tasks: string[], kinds: string[], suspicion: string, sample: string, cross_task?: boolean,
  dir: 'ab' | 'ba' | 'both', dir_count: { ab: number, ba: number },
  first_ts: number | null, first_local: string, last_ts: number | null, last_local: string,
  sources: number, grade: string,
}

const nodes: N[] = []
const edges: E[] = []
/** 真实样本模式（real-data.js / norm-data.js）会把它改成真实 task id。 */
let TASK = 'mocktask'

function addNode(key: string, label: string, role: string, clueCount: number, anchor = ''): void {
  nodes.push({
    key, label, type: 'person', tasks: clueCount > 40 ? [TASK, 'mocktask2'] : [TASK], clue_count: clueCount,
    anchors: anchor.length > 0 ? [anchor] : [], suspicion_top: clueCount > 30 ? 'direct' : (clueCount > 5 ? 'suspicious' : 'background'),
    kinds: ['social'], aliases: clueCount % 7 === 0 ? [`绰号${key.slice(1)}`] : [], role, degree: 0,
    clue_refs: Array.from({ length: Math.min(3, clueCount) }, (_, i) => ({ task: TASK, id: i + 1 })),
    cross_task: clueCount > 40 ? true : undefined,
  })
}

function dayOf(offset: number): string {
  const day = String((offset % 27) + 1).padStart(2, '0')
  const month = String(((offset / 27) | 0) + 3).padStart(2, '0')
  return `2026-${month}-${day} 10:${String(offset % 60).padStart(2, '0')}:00`
}

function addEdge(a: string, b: string, weight: number, transfer = false,
  opts: { dir?: 'ab' | 'ba' | 'both', time?: boolean, cross?: boolean } = {}): void {
  const dir = opts.dir ?? 'ab'
  const first = opts.time === false ? '' : dayOf(weight * 3)
  const last = opts.time === false ? '' : dayOf(weight * 3 + weight)
  edges.push({
    a, b, type: transfer ? 'transfer' : 'co-occur', weight,
    clue_ids: Array.from({ length: Math.min(8, weight) }, (_, i) => i + 1),
    tasks: opts.cross === true ? [TASK, 'mocktask2'] : [TASK],
    kinds: [transfer ? 'fund' : 'social'],
    suspicion: weight > 2 ? 'direct' : 'suspicious',
    sample: `${a} 与 ${b} 在一条线索中被一起提到：对方要求先垫资完成任务，随后以“操作错误”为由要求继续转账。这笔钱分三笔转出，最后一笔在深夜，收款账户开户地在境外。`,
    dir,
    dir_count: dir === 'both' ? { ab: weight - 1, ba: 1 } : dir === 'ab' ? { ab: weight, ba: 0 } : { ab: 0, ba: weight },
    first_ts: first.length > 0 ? 1770000000 + weight * 3600 : null,
    first_local: first,
    last_ts: last.length > 0 ? 1770000000 + weight * 7200 : null,
    last_local: last,
    sources: weight >= 2 ? 2 : 1,
    grade: weight >= 5 ? '高可信' : weight >= 2 ? '较高可信' : '间接可疑',
    cross_task: opts.cross === true ? true : undefined,
  })
}

// 1 机主 + 3 个枢纽 + 56 个叶子
addNode('n0', '韦石涛', 'owner', 131, '138****6688')
addNode('n1', '刷单客服·小雅', 'account', 64, 'wxid_9f3a2b')
addNode('n2', '派单群（128人）', 'group', 48)
addNode('n3', '收款码·李某', 'account', 27, 'wxid_k7d1c9')
addNode('n4', '作案手机 iPhone 13', 'device', 9, 'IMEI 8612')
for (let i = 5; i < 60; i += 1) {
  addNode(`n${i}`, `联系人${i}`, 'person', (i % 9) + 1, i % 4 === 0 ? `wxid_leaf${i}` : '')
}
// 强关系：资金 + 重复共现
for (let i = 5; i < 24; i += 1) addEdge('n1', `n${i}`, 2 + (i % 3), i % 5 === 0, { dir: i % 6 === 0 ? 'both' : 'ab' })
for (let i = 24; i < 40; i += 1) addEdge('n2', `n${i}`, 2 + (i % 2))
for (let i = 40; i < 60; i += 1) addEdge('n0', `n${i}`, 1, false, { time: false })   // 无时间锚
addEdge('n1', 'n3', 6, true, { dir: 'both' })
addEdge('n0', 'n1', 1, false, { cross: true })   // 弱连接
addEdge('n3', 'n2', 1)   // 弱连接：默认折叠后三团分离
addEdge('n0', 'n4', 2, false, { dir: 'ba' })

// degree
for (const e of edges) {
  const a = nodes.find(n => n.key === e.a); const b = nodes.find(n => n.key === e.b)
  if (a) a.degree += 1
  if (b) b.degree += 1
}

const flags = new URLSearchParams(window.location.search)
if (flags.get('big') === '1') {
  for (let i = 60; i < 300; i += 1) addNode(`b${i}`, `样本主体${i}`, i % 20 === 0 ? 'group' : 'person', (i % 7) + 1)
  for (let i = 60; i < 300; i += 1) addEdge(`b${60 + ((i - 60) % 8)}`, `b${i}`, 2)
}
if (flags.get('noedges') === '1') edges.length = 0

// 真实样本模式：real-data.js / norm-data.js 先注入 window.__GRAPH_DATA__，
// 此时完全跳过合成数据，直接渲染给定响应——用来对照「同一批线索在不同
// 数据规范度下图长什么样」。
type Injected = {
  tasks: string[], nodes: N[], edges: E[],
  same_name_hints: { label: string, tasks: string[] }[], merged_anchors: number,
  total_clues: number, kinds: { key: string, edges: number }[],
}
const INJECTED = (window as unknown as { __GRAPH_DATA__?: Injected }).__GRAPH_DATA__
if (INJECTED !== undefined) {
  TASK = INJECTED.tasks[0] ?? 'mocktask'
  nodes.length = 0
  edges.length = 0
  nodes.push(...INJECTED.nodes)
  edges.push(...INJECTED.edges)
}

const GRAPH = INJECTED ?? {
  tasks: [TASK], nodes, edges,
  same_name_hints: [], merged_anchors: 3,
  total_clues: 286,
  kinds: ['fund', 'social', 'crime'].map(key => ({ key, edges: edges.filter(e => e.kinds.includes(key)).length })),
}

const realFetch = window.fetch.bind(window)
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : String(input)
  const json = (body: unknown): Response => new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
  if (url.includes('/bcp/api/graph')) return json(GRAPH)
  if (url.includes('/bcp/api/cases')) {
    return json({ cases: [{ case: { case_id: 'mockcase' }, tasks: [{ task_id: TASK, archive_name: '模拟检材' }] }] })
  }
  if (url.includes('/bcp/api/scope')) return json({ task_ids: [TASK], caseId: 'mockcase' })
  if (url.includes('/bcp/api/clueRefs')) {
    // 真实样本模式：抽屉里的线索用 clue-data.js 注入的真实 14 条，
    // 这样点开主体看到的就是原始证据，不是占位文案。
    const pool = (window as unknown as { __CLUE_DATA__?: unknown[] }).__CLUE_DATA__
    if (Array.isArray(pool) && pool.length > 0) return json({ clues: pool })
    return json({
      clues: [{
        task: TASK, id: 1, type: '资金异常', grade: 'B',
        narrative: '韦石涛按对方指示分三笔转入指定账户，合计 12,800 元；对方以“任务未完成”为由要求继续垫资。',
        when: '2026-03-12', who: '韦石涛', what: '转账', violation: '诈骗', with_whom: '刷单客服·小雅', suspicion: 'direct', claim: 'FACT', source: '转账记录',
      }],
    })
  }
  return realFetch(input, init)
}) as typeof window.fetch

sessionStorage.setItem('bcp:lastCase', 'mockcase')

const root = createRoot(document.getElementById('root') as HTMLElement)
root.render(
  <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
    <div style={{ height: 40, borderBottom: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', padding: '0 12px', fontSize: 12, color: '#64748b' }}>
      {INJECTED === undefined
        ? `P0 渲染沙箱 · 合成数据 60 主体 / ${edges.length} 边`
        : `真实样本 69d30ba3 · ${nodes.length} 主体 / ${edges.length} 边 · 共 ${INJECTED.total_clues} 条线索`}
    </div>
    <div style={{ flex: 1, minHeight: 0 }}>
      <GraphPanel sessionId="mock-session" />
    </div>
  </div>,
)
