/**
 * Left column of the analysis panel: the 检材 scope picker.
 *
 * Vertical package cards — checkbox, archive name, per-package counts — the
 * layout the investigator asked to keep from the old three-column page. A
 * toggle re-binds the conversation's scope in place (`POST /bcp/api/scope`);
 * the session continues and the Agent reads the new scope on its next turn.
 * The summary line counts only the selected packages.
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

const BUTTON: React.CSSProperties = {
  width: '100%',
  padding: '7px 10px',
  borderRadius: 6,
  font: 'inherit',
  fontSize: 12.5,
  fontWeight: 500,
  cursor: 'pointer',
  border: '1px solid rgba(14, 116, 144, 0.55)',
  background: 'rgb(14, 116, 144)',
  color: '#fff',
  boxSizing: 'border-box',
}

const BUTTON_DISABLED: React.CSSProperties = {
  ...BUTTON,
  opacity: 0.5,
  cursor: 'default',
}

const NOTE: React.CSSProperties = {
  fontSize: 11,
  opacity: 0.5,
  lineHeight: 1.6,
}

/** Short, readable package label: keep the distinguishing suffix, drop the .zip. */
function shortName(name: string): string {
  const bare = name.endsWith('.zip') ? name.slice(0, -4) : name
  return bare.length > 24 ? `${bare.slice(0, 12)}…${bare.slice(-10)}` : bare
}

/**
 * @param props - the scope lifted to the panel (shared with the evidence
 *                column), a busy flag, the toggle, and the run entries.
 * @returns the package cards, the selection summary, and the run entries.
 */
export function ScopePanel({
  scope, busy, onToggle, chatBusy, onStartChat,
}: {
  scope: SessionScope | undefined
  busy: boolean
  onToggle: (taskId: string) => void
  onStartChat?: ((taskIds: readonly string[], labels: readonly string[]) => void) | undefined
  chatBusy?: boolean | undefined
}): ReactNode {
  if (scope === undefined) return null

  const picked = scope.tasks.filter(task => scope.task_ids.includes(task.task_id))
  const rows = picked.reduce((sum, task) => sum + (Number(task.record_count) || 0), 0)
  const on = (task: ScopeTask): boolean => scope.task_ids.includes(task.task_id)
  const labels = picked.map(task => task.archive_name)
  // 未勾选时两个入口什么都不做（startChat 以空数组直接返回），按钮可点却
  // 毫无反应最容易被当成卡死，所以直接禁用并说明原因。
  // P2-03：禁用条件还须覆盖「绑定含已删检材」——绑定引用的 id 只要有不在
  // 候选列表里的（tasks 按案件口径重列后不再包含已删/被换案的包），研判
  // 入口就会收到死 id、跑了必失败；此时即便有勾选也不可点。服务端把存活
  // 的勾选 id 都列进 tasks（含 viewer 看不到候选集的），所以「缺 id」就等于
  // 绑定里有死 id，不会误伤正常绑定。
  const staleBound = scope.task_ids.some(id => !scope.tasks.some(task => task.task_id === id))
  const noPick = picked.length === 0 || staleBound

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

      <button
        type="button"
        style={chatBusy === true || noPick ? BUTTON_DISABLED : BUTTON}
        disabled={chatBusy === true || noPick}
        onClick={() => { onStartChat?.(scope.task_ids, labels) }}
      >
        {chatBusy === true ? '会话研判中…（可继续对话，完成后可追问）' : '交给 AI 会话研判'}
      </button>
      <div style={NOTE}>
        {noPick
          ? (staleBound
            ? '当前绑定包含已不存在的检材，请在上方重新勾选后再研判。'
            : (scope.tasks.length === 0
              ? '当前账号暂无可勾选的检材：请先在案件信息页添加检材，或让管理员把案件分配给当前账号。'
              : '先勾选至少一份检材：研判入口按勾选范围读数据。'))
          : '点击后 AI 按勾选范围做完整深度研判：全方向检索挖线索、落线索库、建事件链并导出报告；进行中可继续对话追问，再点一次 = 追加一轮增量扫描。'}
      </div>
    </div>
  )
}
