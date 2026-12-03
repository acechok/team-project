/**
 * Same-origin embedding of the `/bcp` composition page: the skeleton, the
 * iframe, and the query the page needs to know which view and which
 * conversation it serves. Shared by the case list and the evidence center so
 * both panels stay visually identical to the page they wrap.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: declares the root-scope props (`useSessions`) these panels read.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { asOpenAnalysis, caseIdFromRoute, getAnalysisCaseId, getAnalysisTaskId, getOpenCaseId, getOpenCaseTaskId, getPendingCaseId, getPendingTaskId, takePendingRecord, getOpenRoute, setOpenRoute } from './bridge.ts'
import { NS } from './locales.ts'

/** View the embedded page should render. `analysis` 只作历史 URL 兼容值保留。 */
export type BcpView = 'cases' | 'case' | 'clues' | 'data' | 'analysis'

/** Owner share an embedded page receives. */
export type EmbeddedBcpPageProps = PropsLocale<typeof NS> & Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'> & {
  /** Which `/bcp` view to show. */
  view: BcpView
  /** Panel id this frame belongs to, so it only claims the rail when active. */
  panelId: string
  /** Accessible frame title, already localized. */
  title: string
}
/** Skeleton pulse keyframes, injected once into the host document. */
const SKELETON_KEYFRAMES = '@keyframes bcpSkeletonPulse { 0%, 100% { opacity: 1 } 50% { opacity: .45 } }'

let skeletonStyleInjected = false
function injectSkeletonStyle(): void {
  if (skeletonStyleInjected || typeof document === 'undefined') return
  skeletonStyleInjected = true
  const style = document.createElement('style')
  style.textContent = SKELETON_KEYFRAMES
  document.head.appendChild(style)
}

/** One pulsing placeholder block. */
function Bone({ style }: { style: React.CSSProperties }): ReactNode {
  return <div style={{ background: 'rgba(148, 163, 184, .25)', borderRadius: 6, animation: 'bcpSkeletonPulse 1.4s ease-in-out infinite', ...style }} />
}

/** Skeleton mirroring the `/bcp` two-pane layout while the iframe loads. */
function Skeleton(): ReactNode {
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', background: 'var(--bg-primary, #fff)' }}>
      <div style={{ width: 360, flex: 'none', borderRight: '1px solid rgba(148, 163, 184, .25)', padding: 12, display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Bone style={{ width: 36, height: 36, borderRadius: 10 }} />
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <Bone style={{ width: '62%', height: 12 }} />
            <Bone style={{ width: '40%', height: 9 }} />
          </div>
        </div>
        <Bone style={{ width: '100%', height: 30, borderRadius: 6 }} />
        {[72, 84, 60, 78, 66, 88, 58, 74, 70, 82, 64, 76].map((w, i) => (
          <Bone key={i} style={{ width: `${w}%`, height: 14, animationDelay: `${i * 90}ms` }} />
        ))}
      </div>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ height: 47, flex: 'none', borderBottom: '1px solid rgba(148, 163, 184, .25)', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', padding: '0 16px', gap: 8 }}>
          <Bone style={{ width: 320, height: 30, borderRadius: 6 }} />
          <Bone style={{ width: 30, height: 30, borderRadius: 6 }} />
        </div>
        <div style={{ flex: 1, padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Bone style={{ width: '34%', height: 20 }} />
          <Bone style={{ width: '52%', height: 12 }} />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12, marginTop: 8 }}>
            {Array.from({ length: 8 }, (_, i) => (
              <Bone key={i} style={{ height: 64, borderRadius: 10, animationDelay: `${i * 70}ms` }} />
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Mount the `/bcp` page in a same-origin iframe and forward the host query
 * (launch token) plus the conversation the centre column currently shows.
 * The page owns its own in-frame navigation; the host document location is
 * never touched.
 */
export function EmbeddedBcpPage({ view, panelId, title, useSessions, usePanelInfo }: EmbeddedBcpPageProps): ReactNode {
  const mainSessionId = useSessions((state) => {
    for (const id of state.ids) {
      if ((state.byId[id]?.retainedBy.mainView ?? 0) > 0) return id as string
    }
    return undefined
  })
  // Switching the centre column can momentarily drop main-view retention; the
  // last known conversation keeps the iframe stable instead of reloading it
  // without a session.
  const lastKnown = useRef<string | undefined>(mainSessionId)
  useEffect(() => {
    if (mainSessionId !== undefined) lastKnown.current = mainSessionId
  }, [mainSessionId])
  const sessionId = mainSessionId ?? lastKnown.current

  // The case page hands over the evidence it wants opened; a later hand-off
  // while this panel is already mounted replaces it instead of being ignored.
  // Both ids travel together: the data browser needs the case for its tree and
  // the task for the module it should select first.
  const [handoff, setHandoff] = useState<{
    taskId?: string | undefined
    caseId?: string | undefined
    moduleCode?: string | undefined
    recordId?: string | undefined
  }>(() => {
    // 一次性消费：交接意图只兑现在下一次 src 里。旧实现读完留着，面板重挂载
    // 时又读到旧 recordId，切走再切回数据模块会重弹同一条原文（11.07 回归）。
    const queued = view === 'data' ? takePendingRecord() : undefined
    return {
      taskId: view === 'data' ? getPendingTaskId() : undefined,
      caseId: getPendingCaseId(),
      ...(queued?.moduleCode === undefined ? {} : { moduleCode: queued.moduleCode }),
      ...(queued === undefined ? {} : { recordId: queued.recordId }),
    }
  })
  // The AI panel analyses one case at a time; the case page hands it over and
  // the rail entry reopens the same scope instead of an empty frame. 阶段二
  // （§1.3）：caseId 首选从已登记的路径（getOpenRoute）解析——URL 是作用域
  // 真源；全局记忆（getAnalysisCaseId）只是回显兜底。
  const [analysis] = useState<{ caseId?: string | undefined; taskId?: string | undefined }>(() => {
    if (view !== 'analysis') return {}
    const fromRoute = caseIdFromRoute(getOpenRoute() ?? '')
    const taskId = getAnalysisTaskId()
    return {
      caseId: fromRoute ?? getAnalysisCaseId(),
      taskId,
    }
  })
  // Bumped when the AI panel files new clues: the clue library has to re-read
  // its case, and the frame only reloads when the query actually changes.
  const [reload, setReload] = useState(0)
  // The info panel renders exactly one case: whoever opened it last. Kept in
  // the bridge rather than in this component so switching panels and coming
  // back does not land on an empty frame. The clue library scopes to the same
  // case, so it reads the same hand-off.
  const [openCase, setOpenCase] = useState<{ caseId?: string | undefined; taskId?: string | undefined }>(() => ({
    caseId: view === 'case' || view === 'clues' ? getOpenCaseId() : undefined,
    taskId: view === 'case' || view === 'clues' ? getOpenCaseTaskId() : undefined,
  }))
  useEffect(() => {
    if (view === 'cases') return
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      const message = asOpenAnalysis(event.data)
      if (message === undefined) return
      if ((view === 'case' || view === 'clues') && message.type === 'bcp:open-case') {
        setOpenCase({ caseId: message.caseId, taskId: message.taskId })
        return
      }
      if (view === 'clues' && message.type === 'bcp:open-clues') {
        // 线索刚被录入：同一案件重开一次画面，页面的 src 会换 key 重载。
        setOpenCase({ caseId: message.caseId })
        setReload((count) => count + 1)
        return
      }
      if (view === 'data' && message.type === 'bcp:open-case') {
        // 数据浏览跟随案件走：换案时数据面板换到新案件（未点具体检材就由
        // 页面自己选第一份）。案件没变就不动 handoff，避免无谓的重载。
        setHandoff((previous) => (
          previous.caseId === message.caseId
            ? previous
            : { taskId: message.taskId, caseId: message.caseId }
        ))
        return
      }
      if (view === 'data' && message.type === 'bcp:open-analysis') {
        // A record hand-off replaces the previous one: a later message without
        // ids must not reopen the last citation.
        setHandoff({
          taskId: message.taskId,
          caseId: message.caseId,
          moduleCode: message.moduleCode,
          recordId: message.recordId,
        })
        return
      }
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage) }
  }, [view])

  /**
   * 阶段二路径化（§4.4 buildSrc）：路由键（view/case）进路径
   * （`/bcp/cases/<id>[/clues|/data]`），子状态键（task/session/module/record/
   * r 等）留 query；宿主 launch token 等非路由键参数原样继承。与页面端
   * router.js routeHref 同一形态约定（§2.1 路由表）。caseId 一律
   * encodeURIComponent 写入。
   */
  const src = useMemo(() => {
    const params = new URLSearchParams(window.location.search)
    // 路由键不留在 query：view 由本面板决定，case 进路径。
    params.delete('view')
    params.delete('case')
    // 只有数据浏览是会话作用域的；其余视图沿用旧 hygiene 清干净。
    if (view !== 'data') params.delete('session')
    let path = '/bcp/cases'
    if (view === 'case' || view === 'clues') {
      const id = openCase.caseId !== undefined && openCase.caseId.length > 0
        ? encodeURIComponent(openCase.caseId)
        : ''
      path = view === 'clues'
        ? (id.length > 0 ? `/bcp/cases/${id}/clues` : '/bcp/clues')
        : (id.length > 0 ? `/bcp/cases/${id}` : '/bcp/cases')
      if (openCase.taskId !== undefined && openCase.taskId.length > 0) params.set('task', openCase.taskId)
      else params.delete('task')
      // 一次录入后必须换 query 才会真的重新读库；保留计数，刷新页面也无害。
      if (view === 'clues' && reload > 0) params.set('r', String(reload))
      else params.delete('r')
    } else if (view === 'data') {
      const id = handoff.caseId !== undefined && handoff.caseId.length > 0
        ? encodeURIComponent(handoff.caseId)
        : ''
      path = id.length > 0 ? `/bcp/cases/${id}/data` : '/bcp/data'
      // Only the data browser is scoped to a conversation.
      if (sessionId !== undefined) params.set('session', sessionId)
      else params.delete('session')
      if (handoff.taskId !== undefined && handoff.taskId.length > 0) params.set('task', handoff.taskId)
      else params.delete('task')
      // The citation hand-off names a module and a record: carrying them in the
      // URL is what makes the frame reload onto the record the answer cited.
      if (handoff.moduleCode !== undefined && handoff.moduleCode.length > 0) params.set('module', handoff.moduleCode)
      else params.delete('module')
      if (handoff.recordId !== undefined && handoff.recordId.length > 0) params.set('record', handoff.recordId)
      else params.delete('record')
    } else {
      // cases / analysis（历史兼容）：一级页无 caseId；子状态键清干净。
      params.delete('task')
      params.delete('module')
      params.delete('record')
      params.delete('r')
    }
    // 阶段三：iframe 内容请求必须带 embed=1 —— 服务端把 /bcp/cases… 视为
    // 个人化 URL 会 302 进外壳（/app?bcpPath=…），iframe 拿到它就嵌出第二套
    // 外壳。embed=1 让服务端短路直出 index.html（个人化跳转对嵌入内容失效，
    // 顶层导航不受影响）。
    params.set('embed', '1')
    const marked = params.toString()
    const next = marked.length > 0 ? `${path}?${marked}` : path
    // URL 真源登记（§1.3）：生成 src 的同时把路径写进 bridge 的 openRoute，
    // 分析面板的 caseHint 从这里解析（ForensicsAnalysisPanel）。
    setOpenRoute(next)
    return next
  }, [view, sessionId, handoff, openCase, analysis, reload])
  // 阶段二就绪门控（§4.3）：iframe onLoad 只说明文档到了，说明不了数据画完。
  // loaded 现在「待就绪」：真正撤骨架靠页面 bcp:ready 消息；src 变化重置；
  // 6 秒兜底强制撤——页面 JS 异常时骨架不能永久挂着。
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { setLoaded(false) }, [src])
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      const data = event.data as { type?: unknown } | null
      if (data === null || typeof data !== 'object' || data.type !== 'bcp:ready') return
      setLoaded(true)
    }
    window.addEventListener('message', onMessage)
    // 6 秒兜底：ready 没来（页面脚本异常/宿主无接听方）也撤骨架。
    const fallback = setTimeout(() => { setLoaded(true) }, 6000)
    return () => {
      window.removeEventListener('message', onMessage)
      clearTimeout(fallback)
    }
  }, [src])

  useEffect(injectSkeletonStyle, [])

  // The rail is a destination list: entries that need a case in scope stay
  // hidden while the case list (no case open) is the visible panel. Every
  // panel keeps its frame mounted, so the attribute is claimed only by the
  // active one — not by whichever mounted last.
  const activePanel = usePanelInfo((info) => info.activePanelId)
  const active = activePanel === panelId
  // 数据面板失活即摘掉一次性 record 交接（11.07 回归修复）：溯源抽屉是瞬时
  // 意图，切走再切回不该还停在原文抽屉上。只影响带 record 的 src——清掉后
  // src 变化让隐藏的 iframe 重载成干净视图（页面快照恢复浏览位置）；无
  // record 时 handoff 原样返回，src 不变，普通切换零重载开销。
  useEffect(() => {
    if (active) return
    setHandoff((previous) => (previous.recordId === undefined
      ? previous
      : { ...previous, recordId: undefined }))
  }, [active])
  useEffect(() => {
    if (!active) return
    document.documentElement.setAttribute('data-bcp-view', view)
    // 记住这一屏：刷新后宿主据此回到同一个面板，而不是被强制送回案件列表。
    try {
      sessionStorage.setItem('bcp:lastView', view)
    } catch {
      // Private mode: a reload lands on the case list.
    }
  }, [active, view])

  return (
    <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {!loaded && <Skeleton />}
      <iframe
        src={src}
        title={title}
        onLoad={() => setLoaded(true)}
        style={{
          width: '100%',
          height: '100%',
          flex: 1,
          minHeight: 0,
          border: 'none',
          display: 'block',
          background: 'var(--bg-primary, #fff)',
        }}
      />
    </div>
  )
}
