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

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import {
  caseConversations, clearCaseDraft, ensureCaseWorkspaceCache, forgetCaseConversation,
  pendingCaseDraft, primaryCaseConversation, registerCaseConversation,
  workspaceCaseConversations,
} from './agent.ts'
import { useAnalysisScope } from './useAnalysisScope.ts'

/** Owner share the analysis panel receives: the translator, sessions and panel state. */
export type ForensicsAnalysisPanelProps = PropsLocale<typeof NS>
  & Pick<PropsRuntime<'root'>, 'useSessions' | 'useWorkspaces' | 'usePanelInfo'>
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
    /** Open a blank draft conversation in the case's workspace.
     *  The blank Session renders the Host's own hero composer, so this panel
     *  draws no draft UI at all; it is registered in the case list only once
     *  the Host reports it non-blank (first message sent), which keeps an
     *  abandoned 「＋ 新建会话」 out of both the list and the disk.
     *  @returns the blank Session id, or undefined when the Host refused. */
    onCreateConversation?: ((
      caseId: string | undefined,
    ) => Promise<string | undefined>) | undefined
    /** Switch the main view to one of the case's conversations. */
    onSwitchConversation?: ((sessionId: string) => void) | undefined
    /** Retitle one conversation (Host projection first, local list as fallback). */
    onRenameConversation?: ((
      caseId: string, sessionId: string, title: string,
    ) => void) | undefined
    /** Delete one conversation (Host archive + local list removal). */
    onDeleteConversation?: ((caseId: string, sessionId: string) => void) | undefined
  }

/** Neutral divider that reads on both light and dark shells. */
const HAIRLINE = 'rgba(128, 128, 128, 0.18)'

/** Hairline that survives as a border on a transparent row. */
const ROW_BORDER_IDLE = 'transparent'

const ACCENT = 'var(--accent, #2563eb)'

/** One row of the case conversation list (primary merged in at the head). */
interface ConversationRow {
  sessionId: string
  title: string
  createdAt: number
  primary: boolean
  running: boolean
  hostTitle: string
  /**
   * 尚未落库的草稿行（宿主 blank 会话）：只在本面板里存在，发不出首条消息
   * 就随手走开，行会自动消失——不写列表、不留记录。
   */
  draft?: boolean
}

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
  background: 'transparent',
  color: '#991b1b',
  cursor: 'pointer',
}

/** 「＋ 新建会话」：淡色底主按钮，左栏里唯一的强调色块（实心蓝太重）。 */
const NEW_BUTTON: React.CSSProperties = {
  width: '100%',
  padding: '7px 10px',
  marginBottom: 8,
  borderRadius: 8,
  border: '1px solid rgba(37, 99, 235, .26)',
  background: 'rgba(37, 99, 235, .07)',
  color: ACCENT,
  fontSize: 12,
  fontWeight: 600,
  letterSpacing: 0.2,
  cursor: 'pointer',
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
}

const NEW_BUTTON_OFF: React.CSSProperties = {
  ...NEW_BUTTON,
  opacity: 0.45,
  cursor: 'not-allowed',
}

/** 会话行：整行是切换按钮，右侧「⋯」浮在行尾，悬停/选中才出现。 */
const ROW_WRAP: React.CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'stretch',
}

function rowStyle(active: boolean, hovered: boolean): React.CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
    padding: '7px 8px',
    // 右侧留出「⋯」的位置：常驻留白，按钮出现时文字不会跳。
    paddingRight: 26,
    borderRadius: 8,
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
    border: `1px solid ${active ? 'rgba(37, 99, 235, .28)' : ROW_BORDER_IDLE}`,
    background: active
      ? 'rgba(37, 99, 235, .09)'
      : hovered ? 'rgba(128, 128, 128, .07)' : 'transparent',
    color: 'inherit',
    transition: 'background .12s ease, border-color .12s ease',
  }
}

/** 行尾「⋯」：默认完全隐藏（opacity 0 且不接收指针），悬停/选中才淡入。 */
function moreStyle(visible: boolean, open: boolean): React.CSSProperties {
  return {
    position: 'absolute',
    right: 3,
    top: '50%',
    transform: 'translateY(-50%)',
    width: 22,
    height: 22,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    border: 'none',
    borderRadius: 6,
    background: open ? 'rgba(128, 128, 128, .16)' : 'transparent',
    color: 'inherit',
    lineHeight: 1,
    cursor: 'pointer',
    opacity: visible ? 0.7 : 0,
    pointerEvents: visible ? 'auto' : 'none',
    transition: 'opacity .12s ease, background .12s ease',
  }
}

/** 行内菜单（重命名/删除）：覆盖在下面几行之上，不推动布局。 */
function menuStyle(flipUp: boolean): React.CSSProperties {
  return {
    position: 'absolute',
    right: 2,
    ...(flipUp ? { bottom: 'calc(100% - 2px)' } : { top: 'calc(100% - 2px)' }),
    zIndex: 40,
    minWidth: 124,
    padding: 4,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    borderRadius: 8,
    border: `1px solid ${HAIRLINE}`,
    background: 'var(--bg-primary, #fff)',
    boxShadow: '0 10px 26px rgba(0, 0, 0, .16)',
  }
}

function menuItemStyle(hovered: boolean, danger: boolean): React.CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    padding: '6px 8px',
    border: 'none',
    borderRadius: 6,
    background: hovered ? (danger ? 'rgba(220, 38, 38, .10)' : 'rgba(128, 128, 128, .12)') : 'transparent',
    color: danger ? '#dc2626' : 'inherit',
    font: 'inherit',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
  }
}

const RENAME_INPUT: React.CSSProperties = {
  width: '100%',
  padding: '6px 8px',
  borderRadius: 8,
  border: `1px solid ${'rgba(37, 99, 235, .45)'}`,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 12,
  boxSizing: 'border-box',
}

const CONFIRM_BOX: React.CSSProperties = {
  padding: '7px 9px',
  borderRadius: 8,
  border: '1px solid rgba(220, 38, 38, .3)',
  background: 'rgba(220, 38, 38, .05)',
  fontSize: 11.5,
}

const DANGER_BUTTON: React.CSSProperties = {
  flex: 1,
  padding: '4px 0',
  border: 'none',
  borderRadius: 6,
  background: '#dc2626',
  color: '#fff',
  fontSize: 11.5,
  fontWeight: 600,
  cursor: 'pointer',
}

const CANCEL_BUTTON: React.CSSProperties = {
  flex: 1,
  padding: '4px 0',
  borderRadius: 6,
  border: `1px solid ${HAIRLINE}`,
  background: 'transparent',
  color: 'inherit',
  fontSize: 11.5,
  cursor: 'pointer',
}

// ROOT/COLUMN/CENTER 的尺寸与栏位布局不再用内联样式表达：三栏宽度是视口
// 的函数（clamp 连续缩放 + 断点让步），只有样式表能写媒体查询。见 index.ts
// 「analysis responsive layout」effect，元素经 data-fa-panel / data-fa-col
// 作用域挂钩。

const SECTION_TITLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 500,
  opacity: 0.55,
  letterSpacing: 0.2,
}

/** 「⋯」三点图标（比字符更锐利，缩放不糊）。 */
function MoreIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.2" cy="8" r="1.35" />
      <circle cx="8" cy="8" r="1.35" />
      <circle cx="12.8" cy="8" r="1.35" />
    </svg>
  )
}

/** 重命名图标。 */
function PencilIcon(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M2.4 13.6h3l7.4-7.4-3-3-7.4 7.4v3z" strokeLinejoin="round" />
      <path d="M9.8 3.2l3 3" strokeLinecap="round" />
    </svg>
  )
}

/** 删除图标。 */
function TrashIcon(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M2.8 4.6h10.4M6.2 4.6V2.9h3.6v1.7M4.4 4.6l.6 8.2h6l.6-8.2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

/**
 * @param props - composed slot props.
 * @returns the three-column analysis workbench.
 */
export function ForensicsAnalysisPanel({
  useSessions, useWorkspaces, renderSlot, onStartChat, onOpenRecord, onCreateConversation, onSwitchConversation,
  onRenameConversation, onDeleteConversation,
}: ForensicsAnalysisPanelProps): ReactNode {
  // 左栏与中列必须对着同一条会话：主视图当前选中的那条（与 ui-session 的
  // mainView 持有一致）。没有会话时左栏隐藏，中列由会话自己的空态接管。
  const sessionId = useSessions(
    state => state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0),
  )
  // 本案对话列表：随会话目录变化重算（ids/byId 订阅触发重渲染），running
  // 徽章从 byId 快照读取；被归档/删除的条目自动消失（byId 查不到即过滤）。
  const sessionsById = useSessions(state => state.byId)
  // 手机端建的会话挂在案件的宿主 Workspace 上、但没登记进本机 localStorage
  // 清单。订阅 Workspace 快照，让手机端新建的会话能在列表里实时冒出来。
  const workspaceItems = useWorkspaces(state => state.items)
  const workspacesReady = useWorkspaces(state => state.phase === 'ready')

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

  /* ── 会话列表：行内重命名 / 删除 ──────────────────────────────────────
     localStorage 不是响应式存储，本地列表被写入后必须自己 tick 一次，
     否则面板要等下一次会话目录变化才刷新。 */
  const [listVersion, setListVersion] = useState(0)

  // 案件 Workspace 坐标缓存：手机端建的会话要能列出来，得先知道本案的
  // Workspace 在宿主目录里的 id/path。本机没开过本案研判入口时缓存是空的，
  // 这里补一次 /bcp/api/caseWorkspace；补完 tick 一下重算列表。
  useEffect(() => {
    if (caseHint === undefined || caseHint.length === 0) return
    let alive = true
    void ensureCaseWorkspaceCache(caseHint).then(() => {
      if (alive) setListVersion(version => version + 1)
    })
    return () => { alive = false }
  }, [caseHint])

  const [hoveredRow, setHoveredRow] = useState<string | undefined>(undefined)
  const [editingId, setEditingId] = useState<string | undefined>(undefined)
  const [draftTitle, setDraftTitle] = useState('')
  const [confirmingId, setConfirmingId] = useState<string | undefined>(undefined)
  // 行尾「⋯」菜单：同一时刻只开一个；menuHover 只驱动菜单项的背景色。
  const [menuFor, setMenuFor] = useState<string | undefined>(undefined)
  const [menuHover, setMenuHover] = useState<string | undefined>(undefined)

  /* ── 新会话草稿：界面交给宿主，插件只管「列出来 / 认领 / 收起」─────────
     点「新建会话」只开一条空白会话，中列就是宿主自己的空白页（hero +
     原生输入框），插件不再自绘任何草稿框——原来那层会让中列同时出现两个
     输入框。列表里给它一条「新对话」行（harness 同款）：没发首条消息就走开
     /切案件/切换对话，行自动消失，列表与磁盘都不留空壳；发出首条消息后
     宿主把 blank 翻成正文，下面的 effect 再把它登记成正式会话。 */
  const [draftSession, setDraftSession] = useState<string | undefined>(undefined)
  const [createError, setCreateError] = useState<string | undefined>(undefined)
  const [creating, setCreating] = useState(false)

  /**
   * 当前案件的草稿会话。刷新认回的指针只在「主视图仍停在它上面」时才算数：
   * 页面重开时通常恢复的是主对话，那条空会话已经没人用了，不该再列一行。
   */
  const rememberedDraft = pendingCaseDraft(caseHint)
  const draftId = draftSession !== undefined
    ? draftSession
    : (rememberedDraft !== undefined && rememberedDraft === sessionId ? rememberedDraft : undefined)

  // 切案件时清掉本地认领状态与菜单：草稿会话属于上一个案件，指针也要带走，
  // 否则下次回到旧案件会凭空多出一条「新对话」。
  const lastCaseRef = useRef(caseHint)
  useEffect(() => {
    if (lastCaseRef.current !== caseHint) {
      clearCaseDraft(lastCaseRef.current)
      lastCaseRef.current = caseHint
    }
    setDraftSession(undefined)
    setCreateError(undefined)
    setMenuFor(undefined)
    setEditingId(undefined)
    setConfirmingId(undefined)
  }, [caseHint])

  // 认回的指针若指向一条已经不是主视图的空会话，就地丢掉（行随之消失）。
  // 主视图还没恢复（sessionId undefined）时先不动，等它落定再判。
  useEffect(() => {
    if (draftSession !== undefined) return
    if (rememberedDraft === undefined) return
    if (sessionId === undefined || sessionId === rememberedDraft) return
    clearCaseDraft(caseHint)
    setListVersion(version => version + 1)
  }, [draftSession, rememberedDraft, sessionId, caseHint])

  // 菜单点空白处 / Esc 关闭：捕获阶段监听，避免被行内按钮的 stopPropagation 拦住。
  useEffect(() => {
    if (menuFor === undefined) return undefined
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Element | null
      if (target !== null && target.closest('[data-fa-conv-menu]') !== null) return
      setMenuFor(undefined)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuFor(undefined)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuFor])

  // 主对话（`case:{id}` 映射复用的那条）合并进列表头部：此前它不在列表里，
  // 「新建对话」占据主视图后没有任何入口能切回，历史分析看起来像被清空。
  // 置顶去重——新建条目排在它后面。
  const primaryId = primaryCaseConversation(caseHint)
  const rows = useMemo(() => {
    // 草稿行（宿主 blank 会话）：只在列表里露一条「新对话」，发不出首条消息
    // 就离开时随 draftId 一起消失。仍然 blank 才显示——宿主一翻位就交给下面
    // 的登记 effect 转正，避免出现「草稿」与「正式」两条同 id 的行。
    const draftVisible = draftId !== undefined
      && draftId !== primaryId
      && sessionsById[draftId as SessionId]?.blank === true
    const draftRow = draftVisible
      ? [{ sessionId: draftId, title: '新对话', createdAt: 0, primary: false, draft: true }]
      : []
    return [
      ...(primaryId !== undefined
        ? [{ sessionId: primaryId, title: '主对话', createdAt: 0, primary: true }]
        : []),
      ...draftRow,
      ...caseConversations(caseHint)
        .filter(item => item.sessionId !== primaryId)
        .filter(item => !draftVisible || item.sessionId !== draftId)
        .map(item => ({ ...item, primary: false })),
      // 手机端等外部客户端建的会话：在案件 Workspace 里但本机清单未登记。
      // 本机清单的 id 已在上一段加入，这里按 sessionIds 顺序补其余的。
      ...workspaceCaseConversations(
        caseHint, sessionsById, workspaceItems, workspacesReady,
      )
        .filter(item => item.sessionId !== primaryId)
        .filter(item => !draftVisible || item.sessionId !== draftId)
        .map(item => ({ ...item, primary: false })),
    ]
      .filter(item => sessionsById[item.sessionId as SessionId] !== undefined)
      .map(item => ({
        ...item,
        running: sessionsById[item.sessionId as SessionId]?.running ?? false,
        hostTitle: sessionsById[item.sessionId as SessionId]?.title ?? '',
      }))
  },
  // listVersion 只为在本地列表写入后强制重算（它是 localStorage 的 tick）。
  // sessionsById/workspaceItems 变化驱动宿主侧会话（含手机端新建）实时出现。
  [caseHint, primaryId, draftId, sessionsById, listVersion,
    workspaceItems, workspacesReady]) as ConversationRow[]

  /** 真实会话条数（草稿行不计入计数徽标）。 */
  const savedCount = rows.filter(item => item.draft !== true).length

  /** 行标题：宿主投影优先，其次本地登记名，最后占位文案。 */
  const titleOf = (item: ConversationRow): string => {
    if (item.primary) return '主对话'
    if (item.hostTitle.length > 0) return item.hostTitle
    return item.title.length > 0 ? item.title : '未命名对话'
  }

  const startRename = (id: string, current: string): void => {
    setConfirmingId(undefined)
    setMenuFor(undefined)
    setEditingId(id)
    setDraftTitle(current)
  }

  const commitRename = (): void => {
    const id = editingId
    if (id === undefined) return
    const title = draftTitle.trim()
    setEditingId(undefined)
    setDraftTitle('')
    if (title.length === 0 || caseHint === undefined) return
    onRenameConversation?.(caseHint, id, title)
    setListVersion(version => version + 1)
  }

  const deleteRow = (id: string): void => {
    setConfirmingId(undefined)
    setHoveredRow(undefined)
    setMenuFor(undefined)
    const target = rows.find(item => item.sessionId === id)
    // 主对话不是可删对象：它是案件的默认研判入口，归档后入口会没有会话可用。
    // 菜单已拦一层，这里再兜一层（右键/键盘路径也可能走到）。
    if (target?.primary === true) return
    // 先本地摘除再通知宿主：宿主归档是异步 RPC，等它回来才刷列表就会出现
    // 「删了还在，切换/刷新后才消失」的观感。本地列表是唯一的行来源，
    // 摘掉 + tick 一次，行立刻消失；归档失败也不该把死行留在面板上。
    if (caseHint !== undefined) forgetCaseConversation(caseHint, id)
    setListVersion(version => version + 1)
    if (caseHint !== undefined) onDeleteConversation?.(caseHint, id)
    // 删的是当前主视图那条：先切到主对话，没有就切到剩下的第一条，
    // 否则主视图会停在一个已归档的会话上（输入框还能用，但正文取不到）。
    if (id === sessionId) {
      const next = rows.find(item => item.sessionId !== id)
      if (next !== undefined) onSwitchConversation?.(next.sessionId)
    }
  }

  /**
   * 认领空白草稿：宿主一旦把这条会话从 blank 翻成有正文（= 用户真的发出了
   * 首条消息），就把它登记进本案列表并清掉草稿指针。切回面板/刷新后
   * `pendingCaseDraft` 还在，所以「新建 → 发消息 → 换面板 → 再回来」这条
   * 路径也能补登记。
   */
  useEffect(() => {
    if (draftId === undefined) return
    const summary = sessionsById[draftId as SessionId]
    // 目录还没流到这条会话：等下一帧（sessionsById 变了会重跑）。
    if (summary === undefined) return
    if (summary.blank === true) return
    registerCaseConversation(caseHint, draftId, summary.title ?? '')
    clearCaseDraft(caseHint)
    setDraftSession(current => (current === draftId ? undefined : current))
    setListVersion(version => version + 1)
  }, [draftId, sessionsById, caseHint])

  /**
   * 离开草稿会话：已经发出首条消息的（非 blank）立刻补登记，仍空白的只放开
   * 指针。宿主会复用那条空白会话，所以「新建→看看别的→再新建」不会堆空壳。
   */
  const leaveDraft = (): void => {
    const id = draftSession ?? pendingCaseDraft(caseHint)
    if (id === undefined) {
      setDraftSession(undefined)
      return
    }
    const summary = sessionsById[id as SessionId]
    if (summary !== undefined && summary.blank === false) {
      registerCaseConversation(caseHint, id, summary.title ?? '')
      setListVersion(version => version + 1)
    }
    clearCaseDraft(caseHint)
    setDraftSession(undefined)
  }

  /** 新建：只开宿主的空白会话（中列自动是它的 hero），不进列表、不产空壳。 */  const createConversation = async (): Promise<void> => {
    if (caseHint === undefined || creating) return
    if (onCreateConversation === undefined) {
      setCreateError('当前界面不支持新建对话。')
      return
    }
    setCreating(true)
    setCreateError(undefined)
    setMenuFor(undefined)
    setEditingId(undefined)
    setConfirmingId(undefined)
    try {
      const sessionId = await onCreateConversation(caseHint)
      if (sessionId === undefined) {
        setCreateError('新建对话失败，请稍后重试或刷新页面。')
        return
      }
      setDraftSession(sessionId)
    } catch (error) {
      setCreateError(`新建对话失败：${String(error).slice(0, 120)}`)
    } finally {
      setCreating(false)
    }
  }

  return (
    <div data-fa-panel="">
      <aside
        data-fa-col="left"
      >
        {/* 本案对话：同案自由新建多条研判对话（原生 dsh 工作区形态）。每条
            对话上下文独立；检材绑定与线索库是案件级共享，不受影响。列表随
            会话目录变化重算（sessionsById 订阅），被归档/删除的条目自动消失。 */}
        <div data-fa-conversations="">
          <div style={{ ...SECTION_TITLE, marginBottom: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>本案对话</span>
            {savedCount > 0 && (
              <span style={{ fontSize: 10.5, opacity: 0.45 }}>{savedCount} 条</span>
            )}
          </div>
          {/* 新建：点击只开一个空白草稿位，不落库——首条消息发出后才创建会话。 */}
          <button
            type="button"
            onClick={() => { void createConversation() }}
            disabled={caseHint === undefined || creating}
            title={caseHint === undefined
              ? '先打开一个案件，再新建会话'
              : '新建一条对话（中列空白页里写下首条消息后才会出现在列表）'}
            style={caseHint === undefined || creating ? NEW_BUTTON_OFF : NEW_BUTTON}
            data-fa-conv-new=""
          >
            <span style={{ fontSize: 13, lineHeight: 1 }}>＋</span>
            {creating ? '正在打开…' : '新建会话'}
          </button>
          {createError !== undefined ? (
            <div style={{ ...ERROR_CARD, marginBottom: 8 }} role="alert" data-fa-conv-error="">
              {createError}
            </div>
          ) : null}
          {rows.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 10 }}>
              {rows.map((item, index) => {
                const active = item.sessionId === sessionId
                const mainTitle = titleOf(item)
                // 草稿行只显示「未开始」提示，不给重命名/删除（它本来就是用完即弃的）。
                const subTitle = item.draft === true
                  ? '未开始 · 发出首条消息后保留'
                  : item.primary
                    ? (item.hostTitle.length > 0 ? item.hostTitle : '')
                    : (item.hostTitle.length > 0 ? item.title : '')
                if (confirmingId === item.sessionId) {
                  return (
                    <div key={item.sessionId} style={CONFIRM_BOX} data-fa-conv-confirm="">
                      <div style={{ opacity: 0.75, lineHeight: 1.5 }}>
                        删除「{mainTitle}」？{item.running
                          ? '该对话正在运行，删除会立即停止当前研判。'
                          : '对话内容与右侧研判轨迹将一并归档。'}
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                        <button
                          type="button"
                          style={DANGER_BUTTON}
                          onClick={() => { deleteRow(item.sessionId) }}
                        >
                          删除
                        </button>
                        <button
                          type="button"
                          style={CANCEL_BUTTON}
                          onClick={() => { setConfirmingId(undefined) }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )
                }
                if (editingId === item.sessionId) {
                  return (
                    <input
                      key={item.sessionId}
                      autoFocus
                      value={draftTitle}
                      placeholder="对话名称"
                      onChange={event => { setDraftTitle(event.target.value) }}
                      onKeyDown={event => {
                        if (event.key === 'Enter') { event.preventDefault(); commitRename() }
                        else if (event.key === 'Escape') { event.preventDefault(); setEditingId(undefined) }
                      }}
                      onBlur={() => { commitRename() }}
                      style={RENAME_INPUT}
                      data-fa-conv-rename=""
                    />
                  )
                }
                const hovered = hoveredRow === item.sessionId
                const menuOpen = menuFor === item.sessionId
                // 半隐藏式：默认不显示，悬停或当前选中时才淡入（菜单开着也保持可见）。
                // 草稿行没有操作——它只是一条「还没开始」的占位，用完即弃。
                const showActions = item.draft !== true && (hovered || active || menuOpen)
                return (
                  <div
                    key={item.sessionId}
                    style={ROW_WRAP}
                    onMouseEnter={() => { setHoveredRow(item.sessionId) }}
                    onFocus={() => { setHoveredRow(item.sessionId) }}
                    onMouseLeave={() => {
                      setHoveredRow(current => (current === item.sessionId ? undefined : current))
                      setMenuHover(undefined)
                    }}
                    onContextMenu={event => {
                      // 右键直接开行菜单（与「⋯」同一份动作），省一次精确点击。
                      event.preventDefault()
                      if (item.draft !== true) setMenuFor(item.sessionId)
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setMenuFor(undefined)
                        // 点草稿行只是回到它自己，别把指针清掉（那会让行消失）。
                        if (item.draft !== true) {
                          // 切走时先补认领（已经发过消息的要留住这一行），再放开
                          // 草稿指针——空白会话本身不动，宿主下次新建会复用它。
                          leaveDraft()
                        }
                        onSwitchConversation?.(item.sessionId)
                      }}
                      style={rowStyle(active, hovered)}
                      data-fa-conv-draft-row={item.draft === true ? '' : undefined}
                    >
                      <span
                        style={{
                          width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
                          background: item.draft === true
                            ? ACCENT
                            : item.running ? '#16a34a' : 'rgba(128, 128, 128, .45)',
                        }}
                      />
                      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                        <span style={{
                          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          fontWeight: active ? 600 : 400,
                        }}>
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
                    <button
                      type="button"
                      data-fa-conv-menu=""
                      title="对话操作"
                      aria-label="对话操作"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={event => {
                        event.stopPropagation()
                        setEditingId(undefined)
                        setConfirmingId(undefined)
                        setMenuFor(menuOpen ? undefined : item.sessionId)
                      }}
                      style={moreStyle(showActions, menuOpen)}
                    >
                      <MoreIcon />
                    </button>
                    {menuOpen ? (
                      <div data-fa-conv-menu="" role="menu" style={menuStyle(index >= rows.length - 1)}>
                        <button
                          type="button"
                          role="menuitem"
                          onMouseEnter={() => { setMenuHover('rename') }}
                          onMouseLeave={() => { setMenuHover(undefined) }}
                          onClick={() => {
                            // 主对话的行标题固定是「主对话」占位，重命名时要编辑它
                            // 真正的宿主标题，否则用户会把占位符当名字提交。
                            startRename(item.sessionId, item.primary ? item.hostTitle : titleOf(item))
                          }}
                          style={menuItemStyle(menuHover === 'rename', false)}
                        >
                          <PencilIcon />
                          重命名
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          aria-disabled={item.primary}
                          title={item.primary ? '主对话是案件默认会话，不可删除' : undefined}
                          onMouseEnter={() => { if (!item.primary) setMenuHover('delete') }}
                          onMouseLeave={() => { setMenuHover(undefined) }}
                          onClick={() => {
                            // 主对话是案件默认入口（case:{id} 映射），删掉它会让
                            // 默认研判入口无会话可用——只允许重命名，不允许删除。
                            if (item.primary) return
                            setMenuFor(undefined)
                            setEditingId(undefined)
                            setConfirmingId(item.sessionId)
                          }}
                          style={{
                            ...menuItemStyle(menuHover === 'delete' && !item.primary, !item.primary),
                            ...(item.primary ? { opacity: 0.45, cursor: 'not-allowed' } : {}),
                          }}
                          data-fa-conv-delete={item.primary ? 'blocked' : ''}
                        >
                          <TrashIcon />
                          {item.primary ? '主对话不可删除' : '删除'}
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : draftId !== undefined ? null : (
            <div style={{ ...NOTICE_CARD, border: `1px solid ${HAIRLINE}`, opacity: 0.75 }}>
              还没有研判对话。点上方「＋ 新建会话」后，在中间空白页写下第一条研判需求——发出消息才会生成对话记录。
            </div>
          )}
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
                  background: 'transparent', color: '#92400e', cursor: 'pointer',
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
        <ScopePanel scope={scope} busy={busy} onToggle={toggleScope} />
      </aside>

      <main data-fa-col="center">
        {/* 中列就是宿主原生会话：空白会话自己渲染 hero（「探索未至之境」）
            和原生输入框，首条消息也由它发出去。插件不再盖草稿面板——那层会
            让中列同时出现两个输入框，也拿不到宿主的模型选择/附件/停止。
            会话常驻挂载，切换对话只是换 sessionId，不重拉布局。 */}
        {renderSlot('forensics.analysis.conversation', {})}
      </main>

      <aside
        data-fa-col="right"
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
