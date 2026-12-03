/**
 * AI analysis panel: the three-column forensic workbench.
 *
 * One interface, not two. The investigator picks the 检材 scope on the left,
 * talks to the Host's own Agent in the middle, and reviews what the run cited
 * and how it got there on the right. The middle column is the native
 * conversation (see {@link AnalysisConversationPane}), so the analysis itself
 * stays dsh-native — this file only arranges columns around it.
 *
 * The columns are plain flex boxes with neutral, theme-agnostic dividers: the
 * panel inherits the shell's typography and colors instead of introducing a
 * second palette next to the rest of the forensics rail.
 */

import { useEffect, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Applies the panel's own slot declarations (`forensics.analysis.conversation`).
import './slots.ts'
// Type-only: declares the root-scope props (`useSessions`, `usePanelInfo`).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EvidencePanel } from './EvidencePanel.tsx'
import { caseIdFromRoute, getOpenCaseId, getOpenRoute } from './bridge.ts'
import { NS } from './locales.ts'
import { ScopePanel } from './ScopePanel.tsx'
import { caseConversations, primaryCaseConversation } from './agent.ts'
import { useAnalysisScope } from './useAnalysisScope.ts'

/** Owner share the analysis panel receives: the translator, sessions and panel state. */
export type ForensicsAnalysisPanelProps = PropsLocale<typeof NS>
  & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>
  & PropsRenderSlots<'forensics.analysis.conversation'>
  & {
    /** Notified with the new task ids after an in-place scope re-bind. */
    onScopeChange?: ((taskIds: readonly string[]) => void) | undefined
    /** Queue the autonomous run into the conversation (session entry). */
    onStartChat?: ((
      taskIds: readonly string[], labels: readonly string[],
    ) => void) | undefined
    /** Open one cited record in the data browser (evidence column). */
    onOpenRecord?: ((cite: { taskId: string, recordId: string }) => void) | undefined
    /** Create a brand-new conversation in the current case's workspace.
     *  The panel passes its own caseHint so the new conversation lands in the
     *  same case the list above is reading (one scope source, no fork). */
    onCreateConversation?: ((caseId: string | undefined) => void) | undefined
    /** Switch the main view to one of the case's conversations. */
    onSwitchConversation?: ((sessionId: string) => void) | undefined
  }

/** Neutral divider that reads on both light and dark shells. */
const HAIRLINE = 'rgba(128, 128, 128, 0.18)'

/** Shared box for the left column's information / error / empty states. */
const NOTICE_CARD: React.CSSProperties = {
  marginBottom: 8,
  padding: '8px 10px',
  borderRadius: 8,
  fontSize: 11.5,
  lineHeight: 1.6,
}

const ERROR_CARD: React.CSSProperties = {
  ...NOTICE_CARD,
  border: '1px solid rgba(220, 38, 38, .35)',
  background: 'rgba(220, 38, 38, .07)',
  color: '#991b1b',
}

const EMPTY_CARD: React.CSSProperties = {
  ...NOTICE_CARD,
  border: '1px solid rgba(128, 128, 128, .25)',
  background: 'rgba(128, 128, 128, .05)',
}

const RETRY_BUTTON: React.CSSProperties = {
  marginTop: 6,
  padding: '4px 10px',
  borderRadius: 6,
  fontSize: 11.5,
  border: '1px solid rgba(220, 38, 38, .4)',
  background: '#fff',
  color: '#991b1b',
  cursor: 'pointer',
}

const ROOT: React.CSSProperties = {
  display: 'flex',
  alignItems: 'stretch',
  gap: 16,
  height: '100%',
  padding: '12px 16px',
  boxSizing: 'border-box',
  minWidth: 0,
  // 与 centerCol 的裁剪保持一致：面板自身不产生第二根滚动条，
  // 滚动全部交给中列会话与左右栏各自的 overflowY。
  overflow: 'hidden',
}

const COLUMN: React.CSSProperties = {
  flex: '0 0 auto',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  minWidth: 0,
  overflowY: 'auto',
}

const CENTER: React.CSSProperties = {
  flex: '1 1 auto',
  // The native conversation needs room for its composer and tool rows; below
  // this the three columns stop being readable side by side.
  minWidth: 520,
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
}

const SECTION_TITLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 500,
  opacity: 0.55,
  letterSpacing: 0.2,
}

/**
 * @param props - composed slot props.
 * @returns the three-column analysis workbench.
 */
export function ForensicsAnalysisPanel({
  useSessions, renderSlot, onStartChat, onOpenRecord, onCreateConversation, onSwitchConversation,
}: ForensicsAnalysisPanelProps): ReactNode {
  // 左栏与中列必须对着同一条会话：主视图当前选中的那条（与 ui-session 的
  // mainView 持有一致）。没有会话时左栏隐藏，中列由会话自己的空态接管。
  const sessionId = useSessions(
    state => state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0),
  )
  // 会话忙时禁用「交给会话研判」，避免排队第二条自主研判指令。
  const chatBusy = useSessions(
    state => sessionId !== undefined && (state.byId[sessionId]?.running ?? false),
  )
  // 本案对话列表：随会话目录变化重算（ids/byId 订阅触发重渲染），running
  // 徽章从 byId 快照读取；被归档/删除的条目自动消失（byId 查不到即过滤）。
  const sessionsById = useSessions(state => state.byId)

  // 案件 tick：切案走 iframe postMessage（bcp:open-case），bridge 的
  // getOpenCaseId() 是模块级快照，不触发 React 重渲染——面板挂载期间切案时
  // hook 的 caseHint 会停在旧值上（左栏停留在旧案件的检材列表 = 串案）。
  // 图谱面板同款问题用 caseTick 解决；这里复用同一手法。
  const [caseTick, setCaseTick] = useState(0)
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string } | null
      if (data !== null && typeof data === 'object'
        && (data.type === 'bcp:open-case' || data.type === 'bcp:open-cases')) {
        setCaseTick(tick => tick + 1)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  // 范围只拉一次：左栏用它画卡片，右栏用它读事件链与线索。
  // pendingConfirm：勾选已变（本地生效）但用户还没确认——期间不自动通知会话。
  // caseHint 来源（阶段二 §1.3 会话随路由）：**URL 是作用域真源**——每次渲染
  // 从 bridge 登记的 iframe 路径（getOpenRoute，`/bcp/cases/<id>`）解析案件
  // id 优先；全局记忆 getOpenCaseId() 降级为回显与兜底（旧书签/登记缺失时
  // 行为退化为阶段一现状，只收窄不放宽）。服务端把 hint 当**收窄**提示：
  // 新空案件 0 检材时只列本案件（空列表），绝不落全库 fallback——治「新空
  // 案件看到其他案件检材」泄漏。
  // caseTick 进依赖：postMessage 切案后（EmbeddedBcpPage 生成新 src 时已把
  // 新路径登记进 openRoute）强制重渲染，hook 重算 caseHint 自然读到新 URL。
  const caseHint = caseIdFromRoute(getOpenRoute() ?? '') ?? getOpenCaseId()
  const { scope, busy, toggle, pendingConfirm, dismissConfirm, failure } = useAnalysisScope(
    sessionId as string | undefined,
    caseTick >= 0 ? caseHint : undefined,
  )
  // 确认条显隐只由 hook 的 pendingConfirm 决定：「仅保存」调 dismissConfirm 清掉，
  // 下次勾选 toggle 会重新置 true——确认条对每一轮变更都会重新出现。
  // （不要在这里加本地 dismissed 位：它一旦置位就永久拦截，第二轮变更不再提示。）
  const dismissScopeConfirm = (): void => { dismissConfirm() }
  const scopeIds = scope?.task_ids ?? []
  // 旧跑批队列徽章轮询（useEngineJobs）已随跑批链路退役移除。
  const toggleScope = (taskId: string): void => {
    void toggle(taskId).then(next => {
      // 确认条模式下不在勾选时通知会话侧；确认条的动作按钮负责触发。
      void next
    })
  }

  return (
    <div style={ROOT} data-fa-panel="">
      <aside
        data-fa-col="left"
        style={{ ...COLUMN, width: 240, borderRight: `1px solid ${HAIRLINE}`, paddingRight: 12 }}
      >
        {/* 本案对话：同案自由新建多条研判对话（原生 dsh 工作区形态）。每条
            对话上下文独立；检材绑定与线索库是案件级共享，不受影响。列表随
            会话目录变化重算（sessionsById 订阅），被归档/删除的条目自动消失。 */}
        <div data-fa-conversations="">
          <div style={{ ...SECTION_TITLE, marginBottom: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>本案对话</span>
            <button
              type="button"
              onClick={() => { onCreateConversation?.(caseHint) }}
              disabled={caseHint === undefined}
              title={caseHint === undefined ? '先打开一个案件，再新建对话' : '在本案工作区新建一条对话'}
              style={{
                border: '1px dashed rgba(37, 99, 235, .45)',
                background: 'transparent',
                color: '#1d4ed8',
                borderRadius: 6,
                fontSize: 11,
                padding: '2px 8px',
                cursor: caseHint === undefined ? 'not-allowed' : 'pointer',
                opacity: caseHint === undefined ? 0.5 : 1,
              }}
            >
              ＋ 新建
            </button>
          </div>
          {(() => {
            // 主对话（`case:{id}` 映射复用的那条）合并进列表头部：此前它不在
            // 列表里，「新建对话」占据主视图后没有任何入口能切回，历史分析
            // 看起来像被清空。置顶去重——新建条目排在它后面。
            const primaryId = primaryCaseConversation(caseHint)
            const rows = [
              ...(primaryId !== undefined ? [{ sessionId: primaryId, title: '主对话', createdAt: 0, primary: true }] : []),
              ...caseConversations(caseHint, undefined)
                .filter(item => item.sessionId !== primaryId)
                .map(item => ({ ...item, primary: false })),
            ]
              .filter(item => sessionsById[item.sessionId as SessionId] !== undefined)
              .map(item => ({ ...item, running: sessionsById[item.sessionId as SessionId]?.running ?? false }))
            if (rows.length === 0) {
              return (
                <div style={{ ...NOTICE_CARD, border: `1px solid ${HAIRLINE}`, opacity: 0.75 }}>
                  还没有研判对话。点上方按钮开始默认研判（主对话），或点「＋ 新建」另开一条。
                </div>
              )
            }
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 10 }}>
                {rows.map(item => {
                  const active = item.sessionId === sessionId
                  // 宿主投影的持久标题（随首条消息生成，重命名后也是它）优先——
                  // 它才是对话用途/内容概览；item.title 只是「对话 M/D HH:mm」
                  // 的时间戳，降级为主行标题 + 副行时间。主对话固定显示
                  // 「主对话」标题，宿主投影标题退为副行，便于与新建条目区分。
                  const hostTitle = sessionsById[item.sessionId as SessionId]?.title ?? ''
                  const hostLive = hostTitle.length > 0
                  const mainTitle = item.primary
                    ? '主对话'
                    : (hostLive
                      ? hostTitle
                      : (item.title.length > 0 ? item.title : '未命名对话'))
                  const subTitle = item.primary
                    ? (hostLive ? hostTitle : '')
                    : (hostLive ? item.title : '')
                  return (
                    <button
                      key={item.sessionId}
                      type="button"
                      onClick={() => { onSwitchConversation?.(item.sessionId) }}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 6,
                        padding: '6px 8px', borderRadius: 8, fontSize: 12,
                        textAlign: 'left', cursor: 'pointer', width: '100%',
                        border: active
                          ? '1px solid rgba(37, 99, 235, .45)'
                          : `1px solid ${HAIRLINE}`,
                        background: active ? 'rgba(37, 99, 235, .07)' : 'transparent',
                        color: 'inherit',
                      }}
                    >
                      <span
                        style={{
                          width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
                          background: item.running ? '#16a34a' : 'rgba(128, 128, 128, .35)',
                        }}
                      />
                      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {mainTitle}
                        </span>
                        {/* 副行只在有不同文本时渲染：同一字符串显示两遍没有信息量。 */}
                        {subTitle.length > 0 && (
                          <span style={{
                            fontSize: 10.5, opacity: 0.55,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          }}>
                            {subTitle}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            )
          })()}
        </div>
        <div style={SECTION_TITLE}>分析范围</div>
        {scope === undefined ? (
          failure !== undefined ? (
            <div style={ERROR_CARD} data-fa-scope-error="" role="alert">
              <b>分析范围不可用{failure.status > 0 ? `（HTTP ${failure.status}）` : ''}</b>
              <div style={{ marginTop: 4 }}>{failure.message}</div>
              <button
                type="button"
                style={RETRY_BUTTON}
                onClick={() => { window.location.reload() }}
              >
                刷新页面重试
              </button>
            </div>
          ) : (
            <div style={{
              ...NOTICE_CARD,
              border: '1px solid rgba(128, 128, 128, .2)',
              opacity: 0.65,
            }}>
              正在准备研判会话…
              <div style={{ marginTop: 4, opacity: 0.9 }}>
                若长时间停留，请刷新页面或在「案件列表」重新打开案件。
              </div>
            </div>
          )
        ) : scope.caseName !== undefined ? (
          <div style={{
            marginBottom: 8, padding: '6px 10px', borderRadius: 8,
            border: '1px solid rgba(37, 99, 235, .25)',
            background: 'rgba(37, 99, 235, .06)',
            fontSize: 11.5, lineHeight: 1.5, color: '#1e40af',
          }}>
            当前案件：<b>{scope.caseName}</b>
            <span style={{ opacity: 0.75 }}> · {(scope.task_ids ?? []).length} 份检材已绑定，会话随案件走</span>
          </div>
        ) : (
          <div style={{
            marginBottom: 8, padding: '6px 10px', borderRadius: 8,
            border: '1px solid rgba(128, 128, 128, .25)',
            background: 'rgba(128, 128, 128, .05)',
            fontSize: 11.5, lineHeight: 1.5,
          }}>
            <b>未绑定案件</b>
            <span style={{ opacity: 0.7 }}> · 在案件列表打开一个案件后，它的检材会自动归组到本案的研判会话</span>
          </div>
        )}
        {pendingConfirm ? (
          <div style={{
            marginBottom: 8, padding: '8px 10px', borderRadius: 8,
            border: '1px solid rgba(217, 119, 6, .35)',
            background: 'rgba(217, 119, 6, .07)',
            display: 'flex', flexDirection: 'column', gap: 6,
          }}>
            <span style={{ fontSize: 11.5, lineHeight: 1.5, color: '#92400e' }}>
              分析范围已变更，尚未开始新的研判
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                onClick={() => {
                  // 重新研判 = 显式开跑（startChat 内部处理范围提交与开场），
                  // 不再补发「范围已更新」通知（对会话是噪音，也拖慢开跑）。
                  dismissScopeConfirm()
                  onStartChat?.(scopeIds, (scope?.tasks ?? [])
                    .filter(t => scopeIds.includes(t.task_id)).map(t => t.archive_name))
                }}
                style={{
                  flex: 1, padding: '4px 0', border: 'none', borderRadius: 6,
                  background: '#d97706', color: '#fff', fontSize: 11.5,
                  fontWeight: 600, cursor: 'pointer',
                }}
              >
                重新研判
              </button>
              <button
                type="button"
                onClick={() => {
                  // 仅保存：范围已由防抖提交落到服务端，这里只收起确认条，
                  // 不向会话发任何消息。下次再勾选时确认条会重新出现。
                  dismissScopeConfirm()
                }}
                style={{
                  flex: 1, padding: '4px 0', borderRadius: 6, fontSize: 11.5,
                  border: '1px solid rgba(217, 119, 6, .4)',
                  background: '#fff', color: '#92400e', cursor: 'pointer',
                }}
              >
                仅保存范围
              </button>
            </div>
          </div>
        ) : null}
        {/* P2-01：写失败（409 跨案 / 403 无权）时 scope 仍有值，上面的整卡
            错误态不命中——409 曾永久静默。范围卡片下方补一条窄错误条，文案
            直接用 failure.message（服务端 409 已带「已绑案件（案件名）」）。 */}
        {scope !== undefined && failure !== undefined ? (
          <div style={{
            marginBottom: 8, padding: '6px 10px', borderRadius: 8,
            border: '1px solid rgba(220, 38, 38, .35)',
            background: 'rgba(220, 38, 38, .07)',
            fontSize: 11.5, lineHeight: 1.5, color: '#991b1b',
          }} data-fa-scope-error="" role="alert">
            {failure.message}
          </div>
        ) : null}
        {scope !== undefined && scope.tasks.length === 0 ? (
          <div style={EMPTY_CARD} data-fa-scope-empty="">
            <b>暂无可研判的检材</b>
            <div style={{ marginTop: 4 }}>
              {scope.caseName !== undefined
                ? `当前案件「${scope.caseName}」下没有当前账号可见的检材。请先在案件信息页添加检材，或让管理员把该案件分配给当前账号。`
                : scope.caseId !== undefined
                  // 有案件 id 但取不到案件名：该案件属于其他账号（或当前账号
                  // 无权看见），不是「当前账号没有案件」。别引导用户去新建案件。
                  ? '当前案件不属于当前账号或不可见，请在「案件列表」打开属于自己的案件，或让管理员把案件分配给当前账号。'
                  : '当前账号还没有可见的案件或检材。请在「案件列表」新建案件并添加检材，或让管理员分配案件归属。'}
            </div>
          </div>
        ) : null}
        <ScopePanel
          scope={scope}
          busy={busy}
          onToggle={toggleScope}
          chatBusy={chatBusy}
          onStartChat={(taskIds, labels) => {
            if (sessionId !== undefined) onStartChat?.(taskIds, labels)
          }}
        />
      </aside>

      <main data-fa-col="center" style={CENTER}>
        {renderSlot('forensics.analysis.conversation', {})}
      </main>

      <aside
        data-fa-col="right"
        style={{ ...COLUMN, width: 320, borderLeft: `1px solid ${HAIRLINE}`, paddingLeft: 12 }}
      >
        <div style={SECTION_TITLE}>研判轨迹</div>
        <EvidencePanel
          taskIds={scopeIds}
          sessionId={sessionId as string | undefined}
          onOpenRecord={onOpenRecord}
        />
      </aside>
    </div>
  )
}
