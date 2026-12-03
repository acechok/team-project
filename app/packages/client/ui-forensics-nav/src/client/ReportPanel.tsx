/**
 * Reports panel: a review-ready 研判报告 composed from the current clue library.
 *
 * 数据通路：GET /bcp/api/report?tasks=a,b,c（案件级聚合，桥接从线索库重组，
 * 不读引擎那份基本是空壳的 reports/task_X.json）。
 *
 * 报告按办案人交付顺序排六节：概览 → 检材清单 → 核心主体 → 关键事件 →
 * 证据链 → 数据缺口 → 线索构成。缺口一节是重点：它决定这份东西能不能定案，
 * 所以放在主体之后、构成之前，且每项都写明「为什么缺、缺了会怎样」。
 *
 * 导出两版：Markdown（粘 Word / 邮件）与 HTML（自带样式，打印即 PDF）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ScopePicker } from './ScopePicker'
import type { ScopeTask } from './ScopePicker'
import type { CSSProperties, ReactNode } from 'react'

/** One clue behind a subject or event; narrative may fall back to raw evidence. */
interface ReportEvidence {
  task: string
  id: number
  narrative: string
  evidence: string
  grade: string
  when: string
  suspicion: string
  what: string
  violation: string
  structured: boolean
}
interface ReportTaskRow {
  task_id: string
  archive_name: string
  files: number
  records: number
  modules: number
  clues: number
  chains: number
  time_from: string
  time_to: string
}
interface ReportSubject {
  key: string
  label: string
  aliases: string[]
  anchors: string[]
  role: string
  clue_count: number
  degree: number
  kinds: string[]
  suspicion_top: string
  tasks: string[]
  cross_task: boolean
  evidence: ReportEvidence[]
}
interface ReportEventItem {
  subject: string
  type: string
  count: number
  suspicion: string
  grade: string
  structured: boolean
  narrative: string
  tasks: string[]
}
interface ReportDay {
  date: string
  clue_count: number
  event_count: number
  suspicion: string
  items: ReportEventItem[]
}
interface ReportChain {
  id: string
  title: string
  summary: string
  persons: string[]
  time_start: string
  time_end: string
  confidence: string
  clue_count: number
  task: string
  /** 节点化脉络（v2）：黑体标题 + 五要素叙述 + 原话印证；旧链/旧桥为空。 */
  stages?: ReportChainStage[]
}
interface ReportChainStage {
  phase?: string
  title: string
  detail?: string
  refs?: { quote: string, note?: string }[]
}
interface ReportGap {
  kind: string
  label: string
  count: number
  detail: string
}
interface ReportData {
  generated_at: string
  /** 线索分级范围：'' = 全库；'AB'/'A' = 只收对应分级（导出时标注）。 */
  min_grade?: string
  tasks: ReportTaskRow[]
  overview: {
    records: number
    clues: number
    subjects: number
    relations: number
    events: number
    chains: number
    cross_task_subjects: number
    grades: { key: string, count: number }[]
    suspicion: { key: string, count: number }[]
    status: { key: string, count: number }[]
    types: { key: string, count: number }[]
    time_from: string
    time_to: string
  }
  subjects: ReportSubject[]
  events: ReportDay[]
  chains: ReportChain[]
  gaps: ReportGap[]
}
interface CaseBrief {
  case_id: string
  name: string
  case_no: string
  case_type: string
  investigator: string
}

const HAIRLINE = 'rgba(128, 128, 128, 0.18)'
const TEAL = 'rgb(14, 116, 144)'

const SUSPICION: Record<string, { color: string, label: string }> = {
  direct: { color: '#dc2626', label: '直接涉案' },
  suspicious: { color: '#d97706', label: '关联可疑' },
  background: { color: '#94a3b8', label: '背景信息' },
  process: { color: '#cbd5e1', label: '过程记录' },
}
const STATUS_LABEL: Record<string, string> = {
  draft: '待复核',
  confirmed: '已确认',
  rejected: '已驳回',
}
const KINDS: Record<string, string> = {
  fund: '资金', crime: '涉案行为', social: '社交', call: '通联',
  place: '场所', asset: '账号设备', other: '其他',
}

function suspicionOf(key: string): { color: string, label: string } {
  return SUSPICION[key] ?? { color: '#94a3b8', label: '未分级' }
}

function num(value: number): string {
  return value.toLocaleString('zh-CN')
}

/** Only abbreviate at the million mark; 159,151 still fits a tile and reads exact. */
function compact(value: number): string {
  if (value >= 1000000) return `${(value / 10000).toFixed(0)} 万`
  return num(value)
}

/** Screen-only truncation; the exports always carry the full text. */
function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** Keep both ends of a long archive name; the middle never identifies it. */
function middleName(name: string): string {
  if (name.length <= 42) return name
  return `${name.slice(0, 16)}…${name.slice(-22)}`
}

function textOf(item: { narrative: string, evidence: string }): string {
  return item.narrative.length > 0 ? item.narrative : item.evidence
}

/** Print/HTML report: escape everything that came out of the evidence files. */
function esc(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function caseTitle(brief: CaseBrief | undefined): string {
  if (brief === undefined) return '研判报告'
  const parts = [brief.name]
  if (brief.case_no.length > 0) parts.push(brief.case_no)
  return parts.join(' · ')
}

/** Markdown export: plain text, survives a paste into Word or an email. */
function toMarkdown(data: ReportData, brief: CaseBrief | undefined): string {
  const o = data.overview
  const lines: string[] = []
  lines.push(`# ${caseTitle(brief)} 研判报告`, '')
  lines.push(`- 生成时间：${data.generated_at}`)
  if (data.min_grade !== undefined && data.min_grade !== '') {
    lines.push(`- 线索范围：仅 ${data.min_grade.split('').join('/')} 级（其余分级未纳入本报告）`)
  }
  if (brief !== undefined) {
    if (brief.case_type.length > 0) lines.push(`- 案件类型：${brief.case_type}`)
    if (brief.investigator.length > 0) lines.push(`- 承办人：${brief.investigator}`)
  }
  lines.push(`- 检材数量：${data.tasks.length} 份`)
  lines.push(`- 数据时间跨度：${o.time_from || '未知'} ~ ${o.time_to || '未知'}`, '')

  lines.push('## 一、数据概况', '')
  lines.push('| 指标 | 数值 |', '| --- | --- |')
  lines.push(`| 原始记录 | ${num(o.records)} 条 |`)
  lines.push(`| 线索 | ${num(o.clues)} 条 |`)
  lines.push(`| 涉案主体 | ${num(o.subjects)} 个（跨检材 ${num(o.cross_task_subjects)} 个）|`)
  lines.push(`| 主体间关系 | ${num(o.relations)} 条 |`)
  lines.push(`| 事件链 | ${num(o.chains)} 条 |`)
  lines.push(`| 事件簇 | ${num(o.events)} 个 |`, '')

  lines.push('## 二、检材清单', '')
  lines.push('| 检材 | 文件 | 记录 | 模块 | 线索 | 事件链 | 数据时间 |', '| --- | --- | --- | --- | --- | --- | --- |')
  for (const task of data.tasks) {
    lines.push(`| ${task.archive_name} | ${num(task.files)} | ${num(task.records)} | ${num(task.modules)} | `
      + `${num(task.clues)} | ${num(task.chains)} | ${task.time_from || '-'} ~ ${task.time_to || '-'} |`)
  }
  lines.push('')

  if (data.subjects.length > 0) {
    lines.push('## 三、核心涉案主体', '')
    for (const subject of data.subjects) {
      const tag = suspicionOf(subject.suspicion_top).label
      const anchors = subject.anchors.length > 0 ? `（${subject.anchors.join('、')}）` : ''
      lines.push(`### ${subject.label}${anchors} — ${tag}`, '')
      const facts = [`线索 ${subject.clue_count} 条`, `关联主体 ${subject.degree} 个`]
      if (subject.kinds.length > 0) facts.push(`维度：${subject.kinds.map(k => KINDS[k] ?? k).join('/')}`)
      if (subject.cross_task) facts.push(`跨 ${subject.tasks.length} 份检材`)
      lines.push(facts.join('　'), '')
      if (subject.aliases.length > 0) lines.push(`又称：${subject.aliases.join('、')}`, '')
      for (const item of subject.evidence) {
        lines.push(`- ${textOf(item)}`)
      }
      lines.push('')
    }
  }

  if (data.events.length > 0) {
    lines.push('## 四、关键事件时间线', '')
    for (const day of data.events) {
      lines.push(`### ${day.date || '日期未标注'}　${suspicionOf(day.suspicion).label}`, '')
      lines.push(`当日 ${num(day.clue_count)} 条线索，${num(day.event_count)} 个事件`, '')
      for (const item of day.items) {
        lines.push(`- **${item.type}**（${item.subject}，${item.count} 条）：${item.narrative}`)
      }
      lines.push('')
    }
  }

  if (data.chains.length > 0) {
    lines.push('## 五、证据链', '')
    for (const chain of data.chains) {
      lines.push(`### ${chain.title}`, '')
      lines.push(`- 时间：${chain.time_start || '-'} ~ ${chain.time_end || '-'}`)
      lines.push(`- 印证强度：${chain.confidence || '未标注'}　含线索 ${chain.clue_count} 条`)
      if (chain.persons.length > 0) lines.push(`- 涉及人员：${chain.persons.join('、')}`)
      lines.push('', chain.summary, '')
      // 节点化脉络：黑体标题 + 五要素叙述 + 原话印证（与事件还原卡同构）。
      for (const stage of chain.stages ?? []) {
        const head = (stage.phase ?? '').trim()
        lines.push(head.length > 0 ? `- **【${head}】${stage.title}**` : `- **${stage.title}**`)
        if ((stage.detail ?? '').length > 0) lines.push(`  ${stage.detail}`)
        for (const ref of stage.refs ?? []) {
          lines.push(`  「${ref.quote}」${(ref.note ?? '').length > 0 ? `—— ${ref.note}` : ''}`)
        }
      }
      if ((chain.stages ?? []).length > 0) lines.push('')
    }
  }

  lines.push('## 六、数据缺口与待补', '')
  for (const gap of data.gaps) {
    if (gap.count === 0) continue
    lines.push(`- **${gap.label}：${num(gap.count)}** — ${gap.detail}`)
  }
  const open = data.gaps.filter(gap => gap.count > 0)
  if (open.length === 0) lines.push('- 当前范围内未发现明显缺口。')
  lines.push('')

  lines.push('## 七、线索构成', '')
  const dist = (title: string, rows: { key: string, count: number }[], label: (key: string) => string): void => {
    if (rows.length === 0) return
    lines.push(`**${title}**：` + rows.map(row => `${label(row.key)} ${row.count}`).join('　'), '')
  }
  dist('嫌疑指向', o.suspicion, key => suspicionOf(key).label)
  dist('可信度', o.grades, key => key || '未评级')
  dist('复核状态', o.status, key => STATUS_LABEL[key] ?? key)
  dist('线索类型（前 12）', o.types, key => key)
  return lines.join('\n')
}

/** Printable HTML: self-contained, opens in a browser and prints to PDF. */
function toHtml(data: ReportData, brief: CaseBrief | undefined): string {
  const o = data.overview
  const row = (cells: string[]): string => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`
  const sections: string[] = []

  const stats = [
    ['原始记录', num(o.records)],
    ['线索', num(o.clues)],
    ['涉案主体', num(o.subjects)],
    ['主体关系', num(o.relations)],
    ['证据链', num(o.chains)],
  ]
  sections.push(`<section><h2>一、数据概况</h2>
<div class="stats">${stats.map(([k, v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join('')}</div>
<p class="muted">数据时间跨度：${esc(o.time_from) || '未知'} ~ ${esc(o.time_to) || '未知'}　
检材 ${data.tasks.length} 份　跨检材主体 ${num(o.cross_task_subjects)} 个${
  data.min_grade !== undefined && data.min_grade !== ''
    ? `　<span style="color:#b45309">线索范围：仅 ${esc(data.min_grade.split('').join('/'))} 级</span>`
    : ''}</p></section>`)

  sections.push(`<section><h2>二、检材清单</h2><table><thead><tr>
<th>检材</th><th>文件</th><th>记录</th><th>模块</th><th>线索</th><th>事件链</th><th>数据时间</th>
</tr></thead><tbody>${data.tasks.map(task => row([
    esc(task.archive_name), num(task.files), num(task.records), num(task.modules),
    num(task.clues), num(task.chains), `${esc(task.time_from) || '-'} ~ ${esc(task.time_to) || '-'}`,
  ])).join('')}</tbody></table></section>`)

  if (data.subjects.length > 0) {
    const cards = data.subjects.map((subject) => {
      const style = suspicionOf(subject.suspicion_top)
      const evidence = subject.evidence.map(item => `<li>${esc(textOf(item))}</li>`).join('')
      return `<article class="subject" style="border-left:3px solid ${style.color}">
  <h3>${esc(subject.label)}<span class="tag" style="color:${style.color}">${style.label}</span></h3>
  <p class="muted">${esc(subject.anchors.join('、')) || '无确定性身份锚'}
   · 线索 ${num(subject.clue_count)} 条 · 关联主体 ${num(subject.degree)} 个
   · 维度 ${subject.kinds.map(k => KINDS[k] ?? k).join('/') || '-'}
   ${subject.cross_task ? ` · 跨 ${subject.tasks.length} 份检材` : ''}</p>
  ${subject.aliases.length > 0 ? `<p class="muted">又称：${esc(subject.aliases.join('、'))}</p>` : ''}
  <ul class="evidence">${evidence}</ul>
</article>`
    })
    sections.push(`<section><h2>三、核心涉案主体</h2>${cards.join('')}</section>`)
  }

  if (data.events.length > 0) {
    const days = data.events.map((day) => {
      const style = suspicionOf(day.suspicion)
      const items = day.items.map(item => `<li><b>${esc(item.type)}</b>
<span class="muted">（${esc(item.subject)}，${item.count} 条）</span><br>${esc(item.narrative)}</li>`).join('')
      return `<article class="day">
  <h3><span class="date">${esc(day.date) || '日期未标注'}</span>
  <span class="tag" style="color:${style.color}">${style.label}</span>
  <span class="muted">${num(day.clue_count)} 条线索 / ${num(day.event_count)} 个事件</span></h3>
  <ul>${items}</ul></article>`
    })
    sections.push(`<section><h2>四、关键事件时间线</h2>${days.join('')}</section>`)
  }

  if (data.chains.length > 0) {
    const chains = data.chains.map(chain => {
      // 节点化脉络：与 markdown 路同构（黑体标题 + 叙述 + 原话印证）。
      const stages = (chain.stages ?? []).map(stage => {
        const head = (stage.phase ?? '').trim()
        const refs = (stage.refs ?? []).map(ref =>
          `<p class="muted" style="margin:2px 0">「${esc(ref.quote)}」${(ref.note ?? '').length > 0 ? `—— ${esc(ref.note ?? '')}` : ''}</p>`).join('')
        return `<p style="margin:8px 0 2px"><b>${head.length > 0 ? `【${esc(head)}】` : ''}${esc(stage.title)}</b></p>`
          + ((stage.detail ?? '').length > 0 ? `<p style="margin:2px 0">${esc(stage.detail ?? '')}</p>` : '')
          + refs
      }).join('')
      return `<article class="subject">
  <h3>${esc(chain.title)}<span class="tag muted">${esc(chain.confidence) || '未标注'}</span></h3>
  <p class="muted">${esc(chain.time_start) || '-'} ~ ${esc(chain.time_end) || '-'}　含线索 ${chain.clue_count} 条
  ${chain.persons.length > 0 ? `　涉及：${esc(chain.persons.join('、'))}` : ''}</p>
  <p>${esc(chain.summary)}</p>${stages}</article>`
    })
    sections.push(`<section><h2>五、证据链</h2>${chains.join('')}</section>`)
  }

  const gaps = data.gaps.filter(gap => gap.count > 0)
  sections.push(`<section><h2>六、数据缺口与待补</h2>
${gaps.length === 0 ? '<p class="muted">当前范围内未发现明显缺口。</p>' : `<ul class="gaps">${gaps.map(gap =>
    `<li><b>${esc(gap.label)}：${num(gap.count)}</b><br><span class="muted">${esc(gap.detail)}</span></li>`).join('')}</ul>`}
</section>`)

  const distTable = (title: string, rows: { key: string, count: number }[], label: (key: string) => string): string => {
    if (rows.length === 0) return ''
    return `<p><b>${title}</b>：${rows.map(item => `${esc(label(item.key))} ${item.count}`).join('　')}</p>`
  }
  sections.push(`<section><h2>七、线索构成</h2>
${distTable('嫌疑指向', o.suspicion, key => suspicionOf(key).label)}
${distTable('可信度', o.grades, key => key || '未评级')}
${distTable('复核状态', o.status, key => STATUS_LABEL[key] ?? key)}
${distTable('线索类型（前 12）', o.types, key => key)}</section>`)

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(caseTitle(brief))} 研判报告</title>
<style>
  body { font: 14px/1.75 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #1f2937;
         max-width: 900px; margin: 0 auto; padding: 40px 28px 80px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  .meta { color: #6b7280; font-size: 13px; margin-bottom: 28px; }
  h2 { font-size: 17px; margin: 34px 0 12px; padding-bottom: 6px; border-bottom: 1px solid #e5e7eb; }
  h3 { font-size: 14.5px; margin: 0 0 6px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { border-bottom: 1px solid #eef0f2; padding: 7px 8px; text-align: left; }
  th { color: #6b7280; font-weight: 600; }
  .stats { display: flex; gap: 12px; flex-wrap: wrap; }
  .stat { flex: 1 1 120px; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 12px; }
  .stat b { display: block; font-size: 19px; }
  .stat span { color: #6b7280; font-size: 12px; }
  .muted { color: #6b7280; font-size: 12.5px; }
  .tag { font-size: 11.5px; font-weight: 600; margin-left: 8px; }
  .subject, .day { border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px 14px; margin-bottom: 12px; }
  .evidence li, .day li, .gaps li { margin-bottom: 6px; }
  .date { font-family: ui-monospace, Menlo, monospace; margin-right: 8px; }
  ul { padding-left: 20px; margin: 6px 0; }
  @media print { body { padding: 0; max-width: none; } section { break-inside: avoid; } }
</style></head><body>
<h1>${esc(caseTitle(brief))}</h1>
<div class="meta">研判报告　生成于 ${esc(data.generated_at)}
${brief !== undefined && brief.case_type.length > 0 ? `　类型：${esc(brief.case_type)}` : ''}
${brief !== undefined && brief.investigator.length > 0 ? `　承办人：${esc(brief.investigator)}` : ''}</div>
${sections.join('\n')}
</body></html>`
}

function download(name: string, body: string, mime: string): void {
  const blob = new Blob([body], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // The blob is only needed until the browser starts reading it.
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

const CARD: CSSProperties = {
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 8,
  padding: '10px 12px',
  marginBottom: 10,
}

const BTN: CSSProperties = {
  font: 'inherit',
  fontSize: 12,
  padding: '5px 11px',
  borderRadius: 7,
  border: `1px solid ${HAIRLINE}`,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

const BTN_PRIMARY: CSSProperties = {
  ...BTN,
  border: `1px solid ${TEAL}`,
  background: 'rgba(14, 116, 144, 0.12)',
  color: TEAL,
  fontWeight: 600,
}

const SECTION_TITLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 700,
  margin: '22px 0 10px',
  paddingBottom: 6,
  borderBottom: `1px solid ${HAIRLINE}`,
  letterSpacing: 0.2,
}

const MUTED: CSSProperties = { fontSize: 11.5, opacity: 0.65, lineHeight: 1.6 }

const TAG: CSSProperties = {
  fontSize: 10.5,
  fontWeight: 700,
  padding: '1px 6px',
  borderRadius: 999,
  border: '1px solid currentColor',
  whiteSpace: 'nowrap',
}

function Stat({ value, label }: { value: string, label: string }): ReactNode {
  return (
    <div style={{ flex: '1 1 96px', minWidth: 88, border: `1px solid ${HAIRLINE}`, borderRadius: 8, padding: '8px 10px' }}>
      <div style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.25 }}>{value}</div>
      <div style={{ ...MUTED, fontSize: 11 }}>{label}</div>
    </div>
  )
}

/** Horizontal bar row for the composition section. */
function Bars({ rows, label, color }: {
  rows: { key: string, count: number }[]
  label: (key: string) => string
  color?: (key: string) => string
}): ReactNode {
  const total = rows.reduce((sum, row) => sum + row.count, 0)
  if (rows.length === 0 || total === 0) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      {rows.map((row) => (
        <div key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5 }}>
          <span style={{ width: 96, flex: '0 0 auto', opacity: 0.75, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {label(row.key)}
          </span>
          <span style={{ flex: 1, height: 6, borderRadius: 3, background: 'rgba(128,128,128,0.14)', overflow: 'hidden' }}>
            <span style={{
              display: 'block',
              width: `${Math.max(2, Math.round((row.count / total) * 100))}%`,
              height: '100%',
              background: color === undefined ? TEAL : color(row.key),
            }} />
          </span>
          <span style={{ width: 38, textAlign: 'right', flex: '0 0 auto', opacity: 0.7 }}>{row.count}</span>
        </div>
      ))}
    </div>
  )
}

export interface ReportPanelProps {
  sessionId: string | undefined
}

export function ReportPanel({ sessionId }: ReportPanelProps): ReactNode {
  // 勾选范围三级来源：① 当前打开的案件——案件列表是全局入口，打开案件后
  // 一切数据跟随该案件，不得串其他案件（会话绑定可能还挂在旧案件上）；
  // ② 与打开案件一致的主视图会话绑定（保留 AI 分析左栏的勾选）；
  // ③ 没有打开案件时维持会话绑定或最近案件的全部检材。
  const [scopeTasks, setScopeTasks] = useState<readonly string[]>([])
  /** 本案全部检材（id + 名字），范围选择器的候选集。 */
  const [allTasks, setAllTasks] = useState<readonly ScopeTask[]>([])
  /**
   * 用户手选范围。undefined = 跟随默认作用域；勾过之后以手选为准。
   * 地址栏 `bcpTasks=a,b` 可复现同一份报告（刷新 / 收藏 / 发给同事）。
   */
  const [picked, setPicked] = useState<readonly string[] | undefined>(() => {
    const raw = new URLSearchParams(window.location.search).get('bcpTasks') ?? ''
    const ids = raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
    return ids.length > 0 ? ids : undefined
  })
  const [brief, setBrief] = useState<CaseBrief | undefined>(undefined)
  const [data, setData] = useState<ReportData | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [showAllSubjects, setShowAllSubjects] = useState(false)
  const [showAllDays, setShowAllDays] = useState(false)
  const [openSubject, setOpenSubject] = useState<string | undefined>(undefined)
  const [openChain, setOpenChain] = useState<string | undefined>(undefined)
  const [scopeOpen, setScopeOpen] = useState(false)
  // 面板挂载期间打开/切换案件 → 立即重新解析作用域（同一案件重复打开
  // 只是多拉一次列表，代价可忽略）。
  const [caseTick, setCaseTick] = useState(0)
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string } | null
      if (data !== null && typeof data === 'object' && data.type === 'bcp:open-case') {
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
      let caseId = openCase
      let caseName = ''
      let tasks: string[] = []
      if (sessionId !== undefined && sessionId.length > 0) {
        try {
          const res = await fetch(`/bcp/api/scope?session=${encodeURIComponent(sessionId)}`)
          if (res.ok) {
            const value = await res.json() as { task_ids?: string[], caseId?: string, caseName?: string }
            const scopeCase = value.caseId ?? ''
            if (openCase.length === 0 || scopeCase === openCase) {
              // 会话与当前打开案件一致（或没有打开案件）才采用会话勾选；
              // 会话挂在别的案件上时忽略，避免串案。
              caseId = scopeCase.length > 0 ? scopeCase : caseId
              caseName = value.caseName ?? ''
              tasks = value.task_ids ?? []
            }
          }
        } catch { /* fall through to the case-level fallback */ }
      }
      try {
        if (caseId.length === 0 && tasks.length === 0) { setScopeTasks([]); return }
        const res = await fetch(`/bcp/api/cases`)
        if (res.ok) {
          const payload = await res.json() as {
            cases?: {
              case?: Partial<CaseBrief> & { case_id?: string },
              tasks?: { task_id?: string, archive_name?: string }[],
            }[]
          }
          const found = (payload.cases ?? []).find(item => item.case?.case_id === caseId)
          setAllTasks((found?.tasks ?? [])
            .filter(task => (task.task_id ?? '').length > 0)
            .map(task => ({ id: task.task_id ?? '', name: task.archive_name || (task.task_id ?? '') })))
          if (found?.case !== undefined) {
            caseName = found.case.name ?? caseName
            setBrief({
              case_id: found.case.case_id ?? caseId,
              name: found.case.name ?? '未命名案件',
              case_no: found.case.case_no ?? '',
              case_type: found.case.case_type ?? '',
              investigator: found.case.investigator ?? '',
            })
          }
          if (tasks.length === 0) {
            tasks = (found?.tasks ?? []).map(task => task.task_id ?? '').filter(id => id.length > 0)
          }
        } else if (caseName.length > 0) {
          setBrief({ case_id: caseId, name: caseName, case_no: '', case_type: '', investigator: '' })
        }
        setScopeTasks(tasks)
      } catch {
        setScopeTasks(tasks)
      }
    }
    void pull()
  }, [sessionId, caseTick])

  // 手选优先；与本案全量求交，避免换案件后拿着上一个案件的 id 去汇总。
  const taskIds = useMemo(() => {
    if (picked === undefined) return scopeTasks
    if (allTasks.length === 0) return picked
    const keep = picked.filter(id => allTasks.some(task => task.id === id))
    return keep.length > 0 ? keep : scopeTasks
  }, [picked, scopeTasks, allTasks])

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

  const key = useMemo(() => taskIds.join(','), [taskIds])

  // 线索范围：'' = 全库；'AB'/'A' 只让对应分级进报告（概况/主体/事件/链同口径）。
  const [minGrade, setMinGrade] = useState<'' | 'A' | 'AB'>('')

  const load = useCallback(() => {
    if (key.length === 0) { setData(undefined); return }
    setLoading(true)
    setError(undefined)
    fetch(`/bcp/api/report?tasks=${encodeURIComponent(key)}${minGrade === '' ? '' : `&min_grade=${minGrade}`}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<ReportData>
      })
      .then((payload) => setData(payload))
      .catch((err: unknown) => setError(String(err)))
      .finally(() => setLoading(false))
  }, [key])

  useEffect(() => { load() }, [load])

  const gradeToggle = (
    <div style={{ display: 'flex', border: `1px solid ${HAIRLINE}`, borderRadius: 6, overflow: 'hidden' }}>
      {([['', '全部'], ['AB', '仅 A/B 级'], ['A', '仅 A 级']] as const).map(([value, label]) => (
        <button key={value} type="button"
          style={{
            padding: '4px 10px', fontSize: 12, cursor: 'pointer', border: 'none',
            background: minGrade === value ? 'rgb(14, 116, 144)' : 'transparent',
            color: minGrade === value ? '#fff' : 'inherit',
            fontWeight: minGrade === value ? 600 : 400,
          }}
          onClick={() => setMinGrade(value)}
          title={value === '' ? '线索库全部线索进报告' : '报告只收对应质量分级的线索（概况/主体/事件/链同口径）'}>
          {label}
        </button>
      ))}
    </div>
  )

  const exportMarkdown = (): void => {
    if (data === undefined) return
    const stem = (brief?.name ?? '研判报告').replace(/[\\/:*?"<>|]/g, '_')
    download(`${stem}-研判报告.md`, toMarkdown(data, brief), 'text/markdown')
  }
  const exportHtml = (): void => {
    if (data === undefined) return
    const stem = (brief?.name ?? '研判报告').replace(/[\\/:*?"<>|]/g, '_')
    download(`${stem}-研判报告.html`, toHtml(data, brief), 'text/html')
  }
  const openClueLibrary = (): void => {
    // 线索库是案卷内的 iframe 页面：宿主收到这条消息会切面板并重载 frame。
    window.postMessage({ type: 'bcp:open-clues', caseId: brief?.case_id ?? '' }, '*')
  }

  const header = (
    <div style={{
      display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap',
      padding: '12px 16px', borderBottom: `1px solid ${HAIRLINE}`,
    }}>
      <div style={{ flex: 1, minWidth: 200 }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>研判报告</div>
        <div style={{ ...MUTED, marginTop: 2 }}>
          {data === undefined
            ? (loading ? '正在汇总线索…' : '尚未选择检材')
            : `${caseTitle(brief)} · ${data.tasks.length} 份检材 · 生成于 ${data.generated_at}`
              + (data.min_grade ? ` · 仅 ${data.min_grade.split('').join('/')} 级` : '')}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <ScopePicker all={allTasks} value={taskIds} onChange={setPicked}
          open={scopeOpen} onOpenChange={setScopeOpen} />
        {gradeToggle}
        <button type="button" style={BTN} onClick={load} disabled={key.length === 0 || loading}>
          {loading ? '汇总中…' : '刷新'}
        </button>
        <button type="button" style={BTN} onClick={exportMarkdown} disabled={data === undefined}>
          导出 Markdown
        </button>
        <button type="button" style={BTN_PRIMARY} onClick={exportHtml} disabled={data === undefined}>
          导出 HTML / 打印
        </button>
      </div>
    </div>
  )

  const body = ((): ReactNode => {
    if (key.length === 0) {
      return (
        <div style={{ padding: 32, textAlign: 'center' }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>还没有可汇总的检材</div>
          <div style={MUTED}>先在「AI 分析」左栏勾选本案检材，或从案件页打开一个案件。</div>
        </div>
      )
    }
    if (error !== undefined) {
      return <div style={{ padding: 24, color: '#dc2626', fontSize: 13 }}>汇总失败：{error}</div>
    }
    if (data === undefined) {
      return <div style={{ padding: 24, ...MUTED }}>{loading ? '正在汇总线索…' : '暂无数据'}</div>
    }
    const o = data.overview
    const subjects = showAllSubjects ? data.subjects : data.subjects.slice(0, 6)
    const days = showAllDays ? data.events : data.events.slice(0, 8)
    const gaps = data.gaps.filter(gap => gap.count > 0)

    return (
      <div style={{ padding: '4px 20px 56px', maxWidth: 1440 }}>
        {/* 一、概览 */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
          <Stat value={compact(o.records)} label="原始记录" />
          <Stat value={num(o.clues)} label="线索" />
          <Stat value={num(o.subjects)} label="涉案主体" />
          <Stat value={num(o.relations)} label="主体关系" />
          <Stat value={num(o.chains)} label="证据链" />
          <Stat value={num(o.events)} label="事件簇" />
        </div>
        <div style={{ ...MUTED, marginTop: 8 }}>
          数据时间跨度 {o.time_from || '未知'} ~ {o.time_to || '未知'}
          {o.cross_task_subjects > 0 ? ` ·  ${o.cross_task_subjects} 个主体跨检材归并` : ''}
          {' · 待复核 '}{num(o.status.find(row => row.key === 'draft')?.count ?? 0)}{' 条'}
        </div>

        {/* 二、检材清单 */}
        <div style={SECTION_TITLE}>一、检材清单</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
            <thead>
              <tr style={{ opacity: 0.6, textAlign: 'left' }}>
                <th style={cellHead}>检材</th>
                <th style={cellHead}>文件</th>
                <th style={cellHead}>记录</th>
                <th style={cellHead}>模块</th>
                <th style={cellHead}>线索</th>
                <th style={cellHead}>事件链</th>
                <th style={cellHead}>数据时间</th>
              </tr>
            </thead>
            <tbody>
              {data.tasks.map(task => (
                <tr key={task.task_id}>
                  <td style={{ ...cell, maxWidth: 300 }} title={task.archive_name}>
                    {middleName(task.archive_name)}
                  </td>
                  <td style={cell}>{num(task.files)}</td>
                  <td style={cell}>{num(task.records)}</td>
                  <td style={cell}>{num(task.modules)}</td>
                  <td style={cell}>{num(task.clues)}</td>
                  <td style={cell}>{num(task.chains)}</td>
                  <td style={{ ...cell, ...MUTED }}>{task.time_from || '-'} ~ {task.time_to || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* 三、核心主体 */}
        <div style={SECTION_TITLE}>二、核心涉案主体</div>
        {data.subjects.length === 0 ? (
          <div style={MUTED}>线索里还没有可解析的主体。</div>
        ) : (
          <>
            {subjects.map((subject) => {
              const style = suspicionOf(subject.suspicion_top)
              const open = openSubject === subject.key
              return (
                <div key={subject.key} style={{ ...CARD, borderLeft: `3px solid ${style.color}` }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>{subject.label}</span>
                    <span style={{ ...TAG, color: style.color }}>{style.label}</span>
                    {subject.cross_task ? <span style={{ ...TAG, color: TEAL }}>跨 {subject.tasks.length} 份检材</span> : null}
                    <span style={{ ...MUTED, marginLeft: 'auto' }}>
                      线索 {num(subject.clue_count)} · 关联 {num(subject.degree)}
                    </span>
                  </div>
                  <div style={{ ...MUTED, marginTop: 4 }}>
                    {subject.anchors.length > 0 ? `身份锚：${subject.anchors.join('、')}` : '无确定性身份锚'}
                    {subject.aliases.length > 0
                      ? `　又称：${subject.aliases.slice(0, 3).join('、')}${subject.aliases.length > 3 ? ' 等' : ''}`
                      : ''}
                    {subject.kinds.length > 0 ? `　维度：${subject.kinds.map(k => KINDS[k] ?? k).join('/')}` : ''}
                  </div>
                  {subject.evidence.length > 0 ? (
                    <>
                      <button
                        type="button"
                        style={{ ...BTN, marginTop: 8, fontSize: 11 }}
                        onClick={() => setOpenSubject(open ? undefined : subject.key)}
                      >
                        {open ? '收起支撑证据' : `展开 ${subject.evidence.length} 条支撑证据`}
                      </button>
                      {open ? (
                        <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12, lineHeight: 1.7 }}>
                          {subject.evidence.map(item => (
                            <li key={`${item.task}-${item.id}`} style={{ marginBottom: 6 }}>
                              {clip(textOf(item), 320)}
                              {item.structured ? null : <span style={{ ...MUTED, marginLeft: 6 }}>[原文]</span>}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </>
                  ) : null}
                </div>
              )
            })}
            {data.subjects.length > 6 ? (
              <button type="button" style={BTN} onClick={() => setShowAllSubjects(v => !v)}>
                {showAllSubjects ? '只看前 6 个' : `展开全部 ${data.subjects.length} 个`}
              </button>
            ) : null}
          </>
        )}

        {/* 四、关键事件 */}
        <div style={SECTION_TITLE}>三、关键事件时间线</div>
        {data.events.length === 0 ? (
          <div style={MUTED}>当前范围没有带日期的事件。</div>
        ) : (
          <>
            {days.map((day, index) => {
              const style = suspicionOf(day.suspicion)
              return (
                <div key={`${day.date || 'none'}-${index}`} style={CARD}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12.5, fontWeight: 700 }}>
                      {day.date || '日期未标注'}
                    </span>
                    <span style={{ ...TAG, color: style.color }}>{style.label}</span>
                    <span style={{ ...MUTED, marginLeft: 'auto' }}>
                      {num(day.clue_count)} 条线索 / {num(day.event_count)} 个事件
                    </span>
                  </div>
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12, lineHeight: 1.7 }}>
                    {day.items.map((item, slot) => (
                      <li key={`${item.type}-${slot}`} style={{ marginBottom: 6 }}>
                        <span style={{ fontWeight: 600 }}>{item.type}</span>
                        <span style={{ ...MUTED, marginLeft: 6 }}>
                          {item.subject} · {item.count} 条{item.structured ? '' : ' · 原文'}
                        </span>
                        <div style={{ marginTop: 2 }} title={item.narrative.length > 300 ? item.narrative : undefined}>
                          {clip(item.narrative, 300)}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )
            })}
            {data.events.length > 8 ? (
              <button type="button" style={BTN} onClick={() => setShowAllDays(v => !v)}>
                {showAllDays ? '只看前 8 天' : `展开全部 ${data.events.length} 天`}
              </button>
            ) : null}
          </>
        )}

        {/* 五、证据链 */}
        <div style={SECTION_TITLE}>四、证据链</div>
        {data.chains.length === 0 ? (
          <div style={MUTED}>还没有建链。研判时可用 bcp_build_chain 把多源印证固定成链。</div>
        ) : (
          data.chains.map((chain) => {
            const open = openChain === chain.id
            return (
              <div key={chain.id} style={CARD}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 700 }}>{chain.title}</span>
                  <span style={{ ...TAG, color: TEAL }}>{chain.confidence || '未标注'}</span>
                  <span style={{ ...MUTED, marginLeft: 'auto' }}>{chain.clue_count} 条线索</span>
                </div>
                <div style={{ ...MUTED, marginTop: 4 }}>
                  {chain.time_start || '-'} ~ {chain.time_end || '-'}
                  {chain.persons.length > 0 ? `　涉及：${chain.persons.join('、')}` : ''}
                </div>
                <div style={{ fontSize: 12, marginTop: 6, lineHeight: 1.7 }}>
                  {open ? chain.summary : clip(chain.summary, 160)}
                </div>
                {chain.summary.length > 160 ? (
                  <button
                    type="button"
                    style={{ ...BTN, marginTop: 6, fontSize: 11 }}
                    onClick={() => setOpenChain(open ? undefined : chain.id)}
                  >
                    {open ? '收起' : '展开全文'}
                  </button>
                ) : null}
              </div>
            )
          })
        )}

        {/* 六、数据缺口 */}
        <div style={SECTION_TITLE}>五、数据缺口与待补</div>
        {gaps.length === 0 ? (
          <div style={MUTED}>当前范围内未发现明显缺口。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {gaps.map(gap => (
              <div key={gap.kind} style={{ ...CARD, marginBottom: 0 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>{gap.label}</span>
                  <span style={{ fontSize: 15, fontWeight: 700, color: '#b45309' }}>{num(gap.count)}</span>
                </div>
                <div style={MUTED}>{gap.detail}</div>
              </div>
            ))}
            <button type="button" style={{ ...BTN, alignSelf: 'flex-start' }} onClick={openClueLibrary}>
              到线索库逐条处理
            </button>
          </div>
        )}

        {/* 七、线索构成 */}
        <div style={SECTION_TITLE}>六、线索构成</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 5 }}>嫌疑指向</div>
            <Bars rows={o.suspicion} label={k => suspicionOf(k).label} color={k => suspicionOf(k).color} />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 5 }}>可信度</div>
            <Bars rows={o.grades} label={k => k || '未评级'} />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 5 }}>复核状态</div>
            <Bars rows={o.status} label={k => STATUS_LABEL[k] ?? k} color={k => (k === 'confirmed' ? '#15803d' : k === 'rejected' ? '#94a3b8' : '#d97706')} />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 5 }}>线索类型（前 12）</div>
            <Bars rows={o.types} label={k => k} />
          </div>
        </div>
      </div>
    )
  })()

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {header}
      <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>{body}</div>
    </div>
  )
}

const cellHead: CSSProperties = {
  padding: '4px 8px',
  fontWeight: 600,
  borderBottom: `1px solid ${HAIRLINE}`,
  whiteSpace: 'nowrap',
}

const cell: CSSProperties = {
  padding: '5px 8px',
  borderBottom: `1px solid ${HAIRLINE}`,
  verticalAlign: 'top',
}
