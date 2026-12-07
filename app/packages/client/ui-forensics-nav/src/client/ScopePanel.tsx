/**
 * Left column of the analysis panel: the 检材 scope picker.
 *
 * Vertical package cards — checkbox, archive name, per-package counts — the
 * layout the investigator asked to keep from the old three-column page. A
 * toggle re-binds the conversation's scope in place (`POST /bcp/api/scope`);
 * the session continues and the Agent reads the new scope on its next turn.
 * The summary line counts only the selected packages.
 *
 * 2026-12-04：这里原有「交给 AI 会话研判」按钮 + 说明块，已按用户要求删除。
 * 研判入口统一为中间会话面板的自由对话——分析师自己写需求，不再由按钮
 * 触发一轮预设的自主研判。范围变更后的「重新研判」入口保留在
 * ForensicsAnalysisPanel 的确认条里。
 */

import { type ReactNode } from 'react'
import type { ScopeTask, SessionScope } from './useAnalysisScope.ts'

/** Neutral divider that reads on both light and dark shells. */
const HAIRLINE = 'rgba(128, 128, 128, 0.18)'

const CARD: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  padding: '6px 8px',
  borderRadius: 8,
  border: '1px solid transparent',
  background: 'transparent',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
  boxSizing: 'border-box',
}

const ON_CARD: React.CSSProperties = {
  ...CARD,
  border: '1px solid rgba(14, 116, 144, 0.45)',
  background: 'rgba(14, 116, 144, 0.12)',
}

const CHECK: React.CSSProperties = {
  width: 15,
  height: 15,
  flex: '0 0 auto',
  borderRadius: 4,
  border: '1px solid rgba(128, 128, 128, 0.45)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontSize: 11,
  lineHeight: 1,
  color: 'transparent',
}

const ON_CHECK: React.CSSProperties = {
  ...CHECK,
  border: '1px solid rgb(14, 116, 144)',
  background: 'rgb(14, 116, 144)',
  color: '#fff',
}

const NAME: React.CSSProperties = {
  fontSize: 12.5,
  lineHeight: 1.4,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const SUB: React.CSSProperties = {
  fontSize: 10.5,
  opacity: 0.55,
  lineHeight: 1.4,
  // 一行放不下时省略而不是折行：卡片高度一致，且短 id 在最右边也只被裁掉尾巴，
  // 不会把整张卡塞成三行。
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const SUMMARY: React.CSSProperties = {
  fontSize: 11.5,
  opacity: 0.6,
  borderTop: `1px solid ${HAIRLINE}`,
  paddingTop: 8,
  marginTop: 4,
}

/** Short, readable package label: keep the distinguishing suffix, drop the .zip. */
function shortName(name: string): string {
  const bare = name.endsWith('.zip') ? name.slice(0, -4) : name
  return bare.length > 24 ? `${bare.slice(0, 12)}…${bare.slice(-10)}` : bare
}

/**
 * @param props - the scope lifted to the panel (shared with the evidence
 *                column) and the in-place toggle.
 * @returns the package cards and the selection summary.
 */
export function ScopePanel({
  scope, busy, onToggle,
}: {
  scope: SessionScope | undefined
  busy: boolean
  onToggle: (taskId: string) => void
}): ReactNode {
  if (scope === undefined) return null

  const picked = scope.tasks.filter(task => scope.task_ids.includes(task.task_id))
  const rows = picked.reduce((sum, task) => sum + (Number(task.record_count) || 0), 0)
  const on = (task: ScopeTask): boolean => scope.task_ids.includes(task.task_id)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-fa-scope>
      {scope.tasks.map(task => (
        <button
          key={task.task_id}
          type="button"
          data-fa-scope-card={task.task_id}
          disabled={busy}
          onClick={() => { onToggle(task.task_id) }}
          style={on(task) ? ON_CARD : CARD}
        >
          <span style={on(task) ? ON_CHECK : CHECK}>✓</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ ...NAME, display: 'block' }}>{shortName(task.archive_name)}</span>
            <span style={{ ...SUB, display: 'block' }}>
              {/* 持有人是最重要的区分信息（同包不同持有人时名字可能一样），
                  有登记就放最前；未登记保持原样，不做 archive_name 兜底。 */}
              {task.holder !== undefined && task.holder.length > 0 && (
                <>{task.holder} · </>
              )}
              {(Number(task.record_count) || 0).toLocaleString()} 条 · {task.module_count} 模块
              {/* 同一份包重复导入时两条卡片的名字与条数完全一样，靠短 id 区分。 */}
              <span style={{ opacity: 0.7 }}> · #{task.task_id.slice(0, 8)}</span>
            </span>
          </span>
        </button>
      ))}
      <div style={SUMMARY}>已选 {picked.length} 份 · {rows.toLocaleString()} 条记录</div>
    </div>
  )
}
