/**
 * Electronic data analysis system navigation, browser half: the brand seats,
 * the five sidebar entries (conversation, case library, relationship graph,
 * evidence center, analysis reports), and the main panels they open. The
 * evidence center forwards to the composition page under `/bcp`; the other
 * non-conversation panels are under-construction placeholders.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: the locale service and renderer slot registry seats.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the keyboard command service seat (`ctx.shortcuts`).
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
// Type-only: the root `main` keyed slot key union, declared by ui-layout.
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: the brand seat owner shares and the `sidebar.panellist` list.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { ForensicsBrandMark, ForensicsBrandName } from './Brand.tsx'
import {
  agentSessionFor, deleteCaseThread, notifyScopeChange, openAgentSession,
  rememberedAgentSession, renameCaseThread, sessionKeyOf, startCaseDraft, startConversationRun,
} from './agent.ts'
import {
  asOpenAnalysis,
  getAnalysisCaseId,
  getAnalysisLabel,
  getAnalysisTaskId,
  getOpenCaseId,
  setAnalysisCaseId,
  setAnalysisTaskId,
  setAnalysisLabel,
  setOpenCaseId,
  setPendingCaseId,
  setPendingRecord,
  setPendingTaskId,
} from './bridge.ts'
import type { NavigatedMessage } from './bridge.ts'
import { AnalysisConversationPane, type AnalysisConversationPaneProps } from './AnalysisConversationPane.tsx'
import { FaRenderGuard } from './FaRenderGuard.tsx'
import { CaseInfoPanel } from './CaseInfoPanel.tsx'
import { CaseListPanel } from './CaseListPanel.tsx'
import { ClueLibraryPanel } from './ClueLibraryPanel.tsx'
import { EvidenceCenterPanel } from './EvidenceCenterPanel.tsx'
import { ModelConfigPanel, UserManagementPanel, AuditQueryPanel, ExpertsPanel } from './AdminPanels.tsx'
import { injectAccountLauncher } from './AccountLauncher.tsx'
import { createElement } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { ForensicsAnalysisPanel } from './ForensicsAnalysisPanel.tsx'
import type { ForensicsAnalysisPanelProps } from './ForensicsAnalysisPanel.tsx'
import {
  CaseInfoIcon,
  CaseLibraryIcon,
  ClueLibraryIcon,
  ConversationIcon,
  EvidenceCenterIcon,
  GraphIcon,
  ModelsIcon,
  ReportsIcon,
  UsersIcon,
} from './PanelIcon.tsx'
import { GraphPanel } from './GraphPanel.tsx'
import { ReportPanel } from './ReportPanel.tsx'
import { en, NS, zh, type ForensicsLocaleKey } from './locales.ts'
import { registerExpertCommand } from './expertCommand.ts'
import { registerExpertChip } from './ExpertChip.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Forensics navigation copy. */
    'forensics': ForensicsLocaleKey
  }
}

/** The id shared by the sidebar entries and the main panels they open. */
export const PANEL_CONVERSATION = 'conversation' as MainPanelId
export const PANEL_ANALYSIS = 'ai-analysis' as MainPanelId
export const PANEL_CASE_LIBRARY = 'case-library' as MainPanelId
export const PANEL_CASE_INFO = 'case-info' as MainPanelId
export const PANEL_CLUES = 'clue-library' as MainPanelId
export const PANEL_GRAPH = 'graph' as MainPanelId
export const PANEL_EVIDENCE_CENTER = 'evidence-center' as MainPanelId
export const PANEL_REPORTS = 'reports' as MainPanelId
export const PANEL_USERS = 'user-management' as MainPanelId
export const PANEL_MODELS = 'model-config' as MainPanelId
export const PANEL_AUDIT = 'audit-query' as MainPanelId
export const PANEL_EXPERTS = 'expert-config' as MainPanelId

/** Services required by the brand seats, the panel registrations and the agent hand-off. */
export const inject = ['slots', 'locale', 'layout', 'sessions', 'uiWorkspace', 'workspaces', 'shortcuts']

// ── 阶段三：个人化 URL（/bcp/<user>/cases、/bcp/<user>/<caseId>/<module>）────
//
// 顶层导航落在 /app?bcpPath=<encodeURIComponent('/bcp/<user>/…')>，外壳解析它
// 反推「面板 + 案件作用域」，然后 replaceState 回干净个人地址。此后地址栏即
// 状态：面板/案件变化（本组合的显式切换）pushState 同步，后退由 popstate
// 重析 pathname 恢复。与 bcp-data-service/src/routes.ts 的 PERSONAL_TAIL_RE、
// assets/page/router.js 的 ROUTE_RE 三处同构（改一处必改三处）。
/** 模块 leaf → 宿主面板 id（info 缺省 = 案件信息；与 routes.ts MODULE_LEAVES 同表）。 */
const PATH_PANEL: Record<string, MainPanelId> = {
  info: PANEL_CASE_INFO,
  data: PANEL_EVIDENCE_CENTER,
  clues: PANEL_CLUES,
  analysis: PANEL_ANALYSIS,
  graph: PANEL_GRAPH,
  report: PANEL_REPORTS,
}

/** 面板 id → 模块 leaf（六模块面板反查；其它面板返回 undefined 不写地址）。 */
function leafForPanel(panel: MainPanelId): keyof typeof PATH_PANEL | undefined {
  const keys = Object.keys(PATH_PANEL) as Array<keyof typeof PATH_PANEL>
  const found = keys.find((key) => PATH_PANEL[key] === panel)
  return found === 'info' ? 'info' : found
}

/**
 * 深链/刷新恢复写完案件作用域后的补跑钩子：applyPathRoute（模块级，拿不到
 * ctx）经它通知 ensureCaseScope 重跑。apply() 时赋值，见 agent case scope effect。
 */
let rerunScopeAfterPath: (() => void) | undefined

/**
 * 已登录用户名（boot 拉 /bcp/api/auth/me 一次后缓存）。空串 = 未知（接口
 * 失败/非账号组合）：此时不写个人地址（pushState 跳过），显示不受影响。
 */
let pathUsername = ''

/** 防回流哨兵：popstate/replaceState 自己写入的地址不再回推一轮面板切换。 */
let applyingPath = false

/** 案件作用域 + 视图 leaf：个人地址的路径部分全部由此生成。 */
let pathCaseId: string | undefined
let pathLeaf: keyof typeof PATH_PANEL | undefined

/**
 * 解析 bcpPath（或裸个人 pathname）为 { user, caseId, leaf }。leaf ∈ 六模块
 * 词；解析不动（空 bcpPath / 非个人形态）返回 undefined——调用方保持阶段二
 * 行为（bcpPanel 深链 / 案件列表）。
 * @param path - decodeURIComponent 后的 /bcp/... 路径。
 */
function parseBcpPath(path: string): { user: string, caseId?: string, leaf?: keyof typeof PATH_PANEL } | undefined {
  const tail = path.replace(/\/+$/u, '').replace(/^\/bcp\//u, '')
  const parts = tail.split('/').filter((part) => part.length > 0).map((part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
  if (parts.length !== 2 && parts.length !== 3) return undefined
  const user = parts[0]
  const second = parts[1]
  const third = parts[2]
  if (user === undefined
    || user === 'cases' || user === 'clues' || user === 'data'
    || user === 'login' || user === 'api' || user === 'app') return undefined
  if (second === 'cases') return { user }
  if (second === undefined || third === undefined) return undefined
  const leaf = (third in PATH_PANEL ? third : undefined) as keyof typeof PATH_PANEL | undefined
  // exactOptionalPropertyTypes：leaf 为 undefined 时不写这个键。
  return leaf === undefined ? { user, caseId: second } : { user, caseId: second, leaf }
}

/** encode 不动（非法字符）按原样收窄；与服务端 PERSONAL_TAIL_RE 的收窄一致。 */
function encSegment(value: string): string {
  try {
    return encodeURIComponent(value)
  } catch {
    return value
  }
}

/** 当前状态的个人地址；用户名未知时返回 undefined（pushState 跳过）。 */
function personalPathOf(caseId: string | undefined, leaf: keyof typeof PATH_PANEL | undefined): string | undefined {
  if (pathUsername.length === 0) return undefined
  const who = encSegment(pathUsername)
  if (caseId === undefined || caseId.length === 0) return `/bcp/${who}/cases`
  const tail = leaf === undefined ? 'info' : leaf
  return `/bcp/${who}/${encSegment(caseId)}/${tail}`
}

/**
 * 个人地址 → 面板 + 案件作用域。selectPanel 由调用方注入（apply() 内部闭包，
 * 模块级函数拿不到 ctx）；抛错按「组合里没注册该面板」吞掉，drop 即可。
 */
function applyPathRoute(
  parsed: { caseId?: string, leaf?: keyof typeof PATH_PANEL },
  selectPanel: (panel: MainPanelId) => void,
): void {
  if (parsed.caseId !== undefined && parsed.caseId.length > 0) {
    pathCaseId = parsed.caseId
    pathLeaf = parsed.leaf
    setOpenCaseId(parsed.caseId)
    setPendingCaseId(parsed.caseId)
    setAnalysisCaseId(parsed.caseId)
    // 同 tick 写 DOM 标记：rail-visibility CSS（html[data-bcp-case] 隐藏
    // 用户管理/模型配置）依赖这个属性，而保险丝 effect 的首次 sync 跑在
    // boot 同步期——比 bcpPath 异步解析（auth/me 之后）早。深链直进
    // info/graph/report 时若只靠 effect 补，首帧 rail 就是 9 个图标
    // （实测 shot-3/7/8）。selectPanel 与属性写入同一同步块，首帧即正确。
    document.documentElement.setAttribute('data-bcp-case', 'open')
    applyingPath = true
    try {
      selectPanel(PATH_PANEL[parsed.leaf ?? 'info'] ?? PANEL_CASE_INFO)
    } catch {
      // 面板未注册（理论不发生）：保持当前选择。
    }
    applyingPath = false
    // bcpPath 解析晚于 panelInfo 首次 subscribe：此时 setAnalysisCaseId 才
    // 就位，手动补跑一次 AI 面板的作用域纠正（无案件 deep leaf 时 no-op）。
    rerunScopeAfterPath?.()
    return
  }
  pathCaseId = undefined
  pathLeaf = undefined
  document.documentElement.removeAttribute('data-bcp-case')
  applyingPath = true
  try {
    selectPanel(PANEL_CASE_LIBRARY)
  } catch {
    // 同上。
  }
  applyingPath = false
}

/**
 * 把地址栏写成当前状态的个人地址（pushState 语义）。用户名未知、无案件
 * 上下文走列表地址；applyingPath 期间（popstate 重析）不重复写。
 */
function syncPersonalUrl(): void {
  if (applyingPath) return
  const next = personalPathOf(pathCaseId, pathLeaf)
  if (next === undefined || next === window.location.pathname) return
  try {
    window.history.pushState({ bcpPath: next }, '', next)
  } catch {
    // 历史操作失败（沙箱/配额理论不发生）：地址栏原地不动。
  }
}

/**
 * Contribute the sidebar brand, the five navigation entries, and their main
 * panels.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  // 会话模型按 analysisSeed 的指示把研判报告写成磁盘路径链接
  // （[下载报告](D:/…/reports/report_<task>_<ts>.html)），而报告文件在
  // 部署机的文件系统上，浏览器无法打开 file:// 路径；ui-chat 默认把这类
  // 链接交给 Sidebar 资源系统，Sidebar 又要求有挂载的会话面板，两者叠加
  // 的结果就是点击弹「无法打开文件」。这里注册 chatFileLinkFallback：从
  // 文件名解析出 taskId / reportId / 格式，转成同源 HTTP 下载端点
  // （/bcp/api/report，fence 与 BCP 会话 cookie 同源自动携带）并带
  // download=1 —— 浏览器按附件直接保存到用户本机，而不是新标签页预览、
  // 只能在服务器 reports 目录里找文件。匹配不上的路径返回 false，ui-chat 走原逻辑。
  ctx.provide('chatFileLinkFallback', {
    open(path: string): boolean {
      const name = path.split(/[\\/]/u).pop() ?? ''
      const match = /^report_([A-Za-z0-9_-]{1,64})_\d{14}\.(html|md|json)$/u.exec(name)
      const task = match?.[1]
      const ext = match?.[2]
      if (task === undefined || ext === undefined) return false
      const fmt = ext === 'md' ? 'markdown' : ext
      const reportId = name.slice(0, -(ext.length + 1))
      const url = `${window.location.origin}/bcp/api/report?task=${encodeURIComponent(task)}`
        + `&id=${encodeURIComponent(reportId)}&format=${fmt}&download=1`
      // 用隐藏 <a> 触发附件下载：不新开空白标签页，下载文件名取服务端
      // Content-Disposition（report_<task>_<ts>.<ext>）。
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = name
      anchor.rel = 'noopener'
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      return true
    },
  })
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-forensics-nav: dictionaries')
  const t = ctx.locale.bind(NS)
  // 研判会话输入框「＋ → 专家」：宿主 popupSelect 命令，只在 AI 分析面板
  // 激活时出现；普通会话的「＋」菜单原样不动。
  registerExpertCommand(ctx, t)
  // 输入框工具排右座的专家头像胶囊（conversation.input.right）：跟随当前
  // 会话的专家绑定显示；点击弹出就地切换/解绑菜单，不发消息、不建会话。
  registerExpertChip(ctx)

  // 宿主的部分会话级快捷键在本组合里是数据事故源，启动时通过宿主偏好 API
  // 显式解绑（binding: null，持久化；用户在宿主快捷键设置里仍可自定义改绑）：
  // - session.archive（web:windows Ctrl+Alt+A）：归档当前会话，会话从工作区
  //   视图消失，而取证壳隐藏了会话浏览器与归档列表，用户既看不到也救不回。
  // - session.new（Ctrl+Alt+N）：新建无检材绑定的空白会话并顶掉当前会话——
  //   中列瞬间「清空」，且 ensureCaseScope 只监听面板切换不会自动纠正；在
  //   空白会话里提问，bcp 工具查不到任何证据。本组合的会话创建只应由案件
  //   交接触发，界面上没有任何「新建会话」按钮。
  // - session.fork（Ctrl+Shift+F）：复制案件会话并切到副本，副本与主线分叉、
  //   扰乱「一案件一会话」映射；取证界面同样没有分叉入口。
  // 三者共同点：宿主功能本身合理，但取证组合没有对应 UI 入口，绑定只剩
  // 误触风险，且误触直接破坏案件↔会话对应关系。
  // revision 取当前快照：偏好存储是单写者，启动早期通常一次成功。
  ctx.effect(() => {
    let cancelled = false
    type CommandId = Parameters<typeof ctx.shortcuts.edit>[0] extends { type: 'set', id: infer T } ? T : never
    const asId = (id: string): CommandId => id as CommandId
    const unbindOne = async (id: string): Promise<void> => {
      let tries = 0
      while (tries < 5 && !cancelled) {
        tries += 1
        try {
          const snapshot = ctx.shortcuts.config.getSnapshot()
          if (snapshot.status !== 'ready') { await new Promise(r => setTimeout(r, 800)); continue }
          const catalog = ctx.shortcuts.catalog.getSnapshot().find(row => row.id === asId(id))
          if (catalog !== undefined && catalog.binding === null) return
          const result = await ctx.shortcuts.edit({ type: 'set', id: asId(id), binding: null }, snapshot.revision)
          if (result.status === 'saved' || result.status === 'conflict') return
          // stale/not-ready: storage raced startup; retry with a fresh revision.
          await new Promise(r => setTimeout(r, 800))
        } catch {
          return
        }
      }
    }
    const unbindAll = async (): Promise<void> => {
      for (const id of ['session.archive', 'session.new', 'session.fork']) {
        if (cancelled) return
        await unbindOne(id)
      }
    }
    void unbindAll()
    return () => { cancelled = true }
  }, 'ui-forensics-nav: disable host session-drift shortcuts')

  /**
   * Open the Host's own Agent on one evidence task.
   *
   * Everything downstream of this call is dsh: the `bcp` preset's tool set,
   * the configured model, the system prompt and the transcript. The embedded
   * analysis page stays only as a fallback for a composition where Session
   * creation is refused.
   * @param taskId - evidence task to analyse, absent when the case has none.
   * @param caseId - case the evidence belongs to.
   * @param label - evidence archive name, used as the Session title.
   * @param taskIds - every selected package for a 串并案 analysis.
   * @param labels - the same packages' archive names, in that order.
   * @param autoRun - true = 「交给 AI 会话研判」点击入口：新建或复用的空白
   *   会话直接下发开场指令开跑；false/省略 = 面板激活等被动入口，只开会话。
   */
  const openAgent = async (
    taskId: string | undefined,
    caseId: string | undefined,
    label: string | undefined,
    taskIds?: readonly string[] | undefined,
    labels?: readonly string[] | undefined,
    autoRun?: boolean | undefined,
  ): Promise<boolean> => {
    // 没有检材也要开会话：面板中列必须是一条能用键盘敲字的会话，而不是被
    // 「选择一个工作区开始」挡住的空框。会话落进案件自己的工作区，检材稍后
    // 勾上即可（scope 变更会就地绑定，不换会话）。
    let opened = false
    // 先切三栏再开会话：openAgentSession 内部的 openSession 会在末尾把主面板
    // 清空（宿主 reveal 语义 = selectPanel(null)），等它返回再切面板，中间要
    // 先闪一帧宿主默认 hero（最长可到 2s，草稿重试全在 await 链上）。先切
    // 好面板，会话流程收尾时的 onSessionOpened 同 tick 选回，两次 store 更新
    // 合成一帧，中间态不再出现。
    try {
      ctx.layout.selectPanel(PANEL_ANALYSIS)
    } catch {
      // No analysis panel in this composition; the hand-off is dropped.
    }
    try {
      opened = await openAgentSession(ctx, {
        taskId: taskId ?? '',
        caseId,
        label: labels?.[0] ?? label,
        ...(taskIds === undefined ? {} : { taskIds }),
        ...(labels === undefined ? {} : { otherLabels: labels.slice(1) }),
        ...(autoRun === true ? { autoRun } : {}),
        onSessionOpened: () => {
          try {
            ctx.layout.selectPanel(PANEL_ANALYSIS)
          } catch {
            // Panel registration raced the open; the effect above heals it.
          }
        },
      })
    } catch {
      opened = false
    }
    // 两条路都落到三栏面板：它是唯一的 AI 分析界面。会话是否创建成功只决定
    // 中列显示原生会话还是空态，不再退回 iframe 页面。
    if (!opened) {
      try {
        ctx.layout.selectPanel(PANEL_ANALYSIS)
      } catch {
        // No analysis panel in this composition; the hand-off is dropped.
      }
      // 失败也要让调用方知道：ensureCaseScope 的 lastEnsured 靠它清除记录，
      // 否则面板永久卡在「正在准备研判会话…」。
      return false
    }
    document.documentElement.setAttribute('data-bcp-view', 'analysis')
    return true
  }

  // The embedded case page cannot change the host's panel, so it posts the
  // destination it wants and the shell switches panels with the task queued.
  // Same-origin only: the page is served from this authority.
  ctx.effect(() => {
    // 阶段二（§4.4 NAV_PANEL）：bcp:navigated → view→panelId 映射。后退/前进
    // 回退的是「最近一次帧内导航」，回退后的文档 boot 时发 navigated，宿主把
    // 侧栏高亮同步到可见内容（§8 风险 1 的缓解②）。analysis 不是 iframe 页，
    // 不进映射。bcp:ready 在宿主层无动作（消费方是 EmbeddedBcpPage）。
    const NAV_PANEL: Record<string, MainPanelId> = {
      cases: PANEL_CASE_LIBRARY,
      case: PANEL_CASE_INFO,
      clues: PANEL_CLUES,
      data: PANEL_EVIDENCE_CENTER,
    }
    // 「侧栏跟随内容」只认用户真的操作过之后的消息。五个面板的 iframe 是常驻的，
    // 挂载瞬间各报一次自己的路由——那不是导航，是自报位置。一律放行的话谁最后
    // 挂载谁抢走侧栏：冷启动就永远落在数据面板（用户实测报障「打开链接直接跳进
    // 数据面板、铺满别的案子的检材」就是这么来的）。用户点侧栏 / 按键盘 / 从帧内
    // 触发一次显式交接之后，跟随才生效。
    let userActed = false
    const markActed = (): void => { userActed = true }
    ctx.effect(() => {
      document.addEventListener('pointerdown', markActed, { capture: true, once: true })
      document.addEventListener('keydown', markActed, { capture: true, once: true })
      return () => {
        document.removeEventListener('pointerdown', markActed, { capture: true })
        document.removeEventListener('keydown', markActed, { capture: true })
      }
    })
    // 离开案件上下文的三件套清理：bcp:open-cases（返回列表）与
    // bcp:open-admin（进用户管理/模型配置）共用。管理面板与案件列表同属
    // 「列表级」目的地——rail 系统组只在无案件时可见，带着案件标记进管理
    // 面板会让 rail 停在六模块而主区却是用户管理（11.10 audit T6 抓到的
    // 状态错乱）。openCaseId/pathCaseId 不清，刷新又会恢复出案件屏。
    const leaveCaseContext = (): void => {
      setOpenCaseId(undefined)
      pathCaseId = undefined
      pathLeaf = undefined
      document.documentElement.removeAttribute('data-bcp-case')
      try {
        sessionStorage.removeItem('bcp:lastView')
      } catch {
        // Private mode: nothing to clear.
      }
      // 地址栏同步写回列表地址：地址即状态（与 bcp:open-cases 同理，刷新
      // 恢复不能落在案件路径上）。失败不影响面板切换本身。
      try {
        if (pathUsername.length > 0) {
          const listPath = personalPathOf(undefined, undefined)
          if (listPath !== undefined) {
            window.history.replaceState({ bcpPath: listPath }, '', listPath)
          }
        }
      } catch {
        // 历史操作失败（沙箱/配额）不影响面板切换本身。
      }
    }
    // 管理面板切换 = 脱离案件上下文 + 切主区。postMessage 分支与 window
    // CustomEvent 分支（AccountLauncher 菜单）共用这一条路径。
    const openAdminPanel = (panel: 'users' | 'models'): void => {
      leaveCaseContext()
      try {
        ctx.layout.selectPanel(panel === 'models' ? PANEL_MODELS : PANEL_USERS)
      } catch {
        // No admin panel in this composition; the hand-off is dropped.
      }
    }
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      const data = event.data as { type?: unknown } | null
      if (data !== null && typeof data === 'object' && data.type === 'bcp:navigated') {
        // 挂载期自报位置（见上方 userActed 注释）：用户还没动过就不改侧栏。
        if (!userActed) return
        const navigated = data as unknown as NavigatedMessage
        // 案件作用域不在此处登记：openCaseId 属于交接链路（bcp:open-case），
        // 这里的职责只有「侧栏跟随内容」。URL→caseHint 的读取在
        // ForensicsAnalysisPanel（caseIdFromRoute(getOpenRoute())）完成。
        const target = NAV_PANEL[navigated.view]
        if (target !== undefined
          && ctx.layout.panelInfo.getSnapshot().activePanelId !== target) {
          try {
            ctx.layout.selectPanel(target)
          } catch {
            // Panel not registered in this composition; sync is dropped.
          }
        }
        return
      }
      const message = asOpenAnalysis(event.data)
      if (message === undefined) return
      // 帧内点出来的显式交接也是「用户操作过」：宿主 document 收不到跨帧的
      // pointerdown，不在这里补记，之后帧内导航的侧栏跟随会一直失效。
      markActed()
      if (message.type === 'bcp:open-chat') {
        // 案件工作台的「AI 分析」: 研判必须跑在宿主自己的 agent loop 上——会话里
        // 注册的是 bcp 预设的取证工具，模型/系统提示/技能都跟随宿主设置。
        setAnalysisTaskId(message.taskId)
        setAnalysisCaseId(message.caseId)
        setAnalysisLabel(message.labels?.[0] ?? message.label)
        void openAgent(message.taskId, message.caseId, message.label, message.taskIds, message.labels)
        return
      }
      if (message.type === 'bcp:open-case') {
        // 案件列表 → 案件信息: remember the case so the panel reopens on it.
        setOpenCaseId(message.caseId, message.taskId)
        // 数据浏览跟随案件走：打开新案件时同步数据面板的作用域，否则数据
        // 面板（已挂载或稍后挂载）仍停留在上一个案件的检材上。
        setPendingCaseId(message.caseId)
        setPendingTaskId(message.taskId)
        // The AI panel belongs to the same case, so the rail entry lands on it
        // even when the investigator never pressed 分析 on the case page.
        setAnalysisCaseId(message.caseId)
        setAnalysisTaskId(message.taskId)
        setAnalysisLabel(message.label)
        // 阶段三：登记案件作用域，个人地址随面板切换写出
        // /bcp/<user>/<caseId>/<module>。
        if (message.caseId !== undefined && message.caseId.length > 0) {
          pathCaseId = message.caseId
          pathLeaf = 'info'
          // rail 可见性跟随案件态（与 applyPathRoute 同一套标记）。
          document.documentElement.setAttribute('data-bcp-case', 'open')
        }
        try {
          ctx.layout.selectPanel(PANEL_CASE_INFO)
        } catch {
          // No case-info panel in this composition; the hand-off is dropped.
        }
        return
      }
      if (message.type === 'bcp:open-clues') {
        // AI 分析录入线索后：把面板切到线索库，并让 frame 重新读取（见
        // EmbeddedBcpPage 的 reload 计数），否则新线索要等手动刷新才出现。
        setOpenCaseId(message.caseId)
        try {
          ctx.layout.selectPanel(PANEL_CLUES)
        } catch {
          // No clue-library panel in this composition; the hand-off is dropped.
        }
        return
      }
      if (message.type === 'bcp:open-cases') {
        // 回到列表就忘掉案件：否则刷新又会把这一屏（已无案件）恢复出来。
        leaveCaseContext()
        try {
          ctx.layout.selectPanel(PANEL_CASE_LIBRARY)
        } catch {
          // No case-list panel in this composition; the hand-off is dropped.
        }
        return
      }
      // 管理员模块直达（页面 postMessage 分支）：先脱离案件上下文（rail
      // 系统组恢复可见、URL 回列表地址），再切主区到用户管理或模型配置。
      if (message.type === 'bcp:open-admin') {
        openAdminPanel(message.panel === 'models' ? 'models' : 'users')
        return
      }
      // A citation in the AI panel asks for one record, not just the task: the
      // data browser opens that record's drawer once the frame reloads.
      setPendingTaskId(message.taskId)
      setPendingCaseId(message.caseId)
      setPendingRecord(message.recordId === undefined
        ? undefined
        : { recordId: message.recordId, moduleCode: message.moduleCode })
      try {
        ctx.layout.selectPanel(PANEL_EVIDENCE_CENTER)
      } catch {
        // No data panel in this composition; the hand-off is dropped.
      }
    }
    // AccountLauncher 菜单在宿主文档里，走的是 window CustomEvent（不走
    // iframe postMessage）——CustomEvent 不会触发 'message' 监听器，必须
    // 单独挂同名监听（11.10 audit T6 抓到菜单点击被静默丢弃）。
    const onWindowOpenAdmin = (event: Event): void => {
      const detail = (event as CustomEvent<{ panel?: 'users' | 'models' }>).detail
      markActed()
      openAdminPanel(detail?.panel === 'models' ? 'models' : 'users')
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('bcp:open-admin', onWindowOpenAdmin)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('bcp:open-admin', onWindowOpenAdmin)
    }
  }, 'ui-forensics-nav: analysis bridge')

  // 侧栏「AI 分析」直点也要落在本案的会话上：`bcp_*` 工具按会话解析检材，落错
  // 会话等于查错案子。切换案件后旧案件的会话可能还占着 mainView（宿主的
  // selection 是跨案件持久的），此时必须纠正到本案会话；只豁免「正在进行研判」
  // 的会话（running），避免打断进行中的对话。
  // lastEnsured 记录上次已纠正到的案件：面板激活会触发多次 subscribe，同案件
  // 不重复走 openAgent——否则每次进面板都会重开会话、重新灌开场草稿。
  // 初值用空串而非 undefined：无案件时 caseId 也是 undefined，两者相等会让
  // 首次进入就被判成「已处理」，面板里永远建不出会话。
  let lastEnsuredCaseId: string | undefined = ''
  let lastEnsuredSession: string | undefined
  const ensureCaseScope = (): void => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ANALYSIS) return
    const taskId = getAnalysisTaskId()
    const caseId = getAnalysisCaseId()
    const state = ctx.sessions.list.getSnapshot()
    const current = state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0)
    // 会话键按案件（无案件时按检材集合）：面板里没有一条属于本案的会话时，
    // 即使还没勾检材也要建出来，否则中列是禁用的空框。
    // 这里读会话映射而不是会话列表：刷新后直接落在本面板时，宿主的会话
    // 目录还是空的（懒加载），查目录会把已存在的会话判成不存在。
    // （旧版在这里用 lastAnalysisCase() 做「跨标签页兜底」：没有案件交接
    //  时就把上次分析的案件当作这次的案件。实测这正是串案引信——新建空白
    //  案件打开 AI 分析会被引到旧案件的会话和检材列表上。删掉回退：没有
    //  交接就没有案件，面板按「无案件」渲染空态引导，绝不猜测。）
    // 深链/刷新恢复（bcpPath 异步解析）时序洞：panelInfo 的首次 subscribe
    // 早于 auth/me 之后的 applyPathRoute（setAnalysisCaseId），此处 caseId
    // 还是 undefined——照旧执行会以「无案件」开一条共享 workspace 的会话，
    // 随后 applyPathRoute 写入真实案件再触发时又与它对不上，再开一条正确
    // 的（实测每刷新一次泄漏一条共享会话）。undefined 时跳过不记 lastEnsured：
    // 等 applyPathRoute 补写作用域后由下方 ensureCaseScope() 重跑纠正。
    if (caseId === undefined) return
    const caseSession = rememberedAgentSession(sessionKeyOf({
      caseId,
      taskIds: taskId === undefined || taskId.length === 0 ? [] : [taskId],
    }))
    if (current !== undefined && current === caseSession) {
      lastEnsuredCaseId = caseId
      lastEnsuredSession = caseSession
      return
    }
    // 正在跑的会话不打断：等它停下来，切回面板时会再纠正。
    if (current !== undefined && (state.byId[current]?.running ?? false)) return
    // 同案件且目标会话没变：不重复纠正（防 subscribe 抖动重复重开）。
    if (caseId === lastEnsuredCaseId && caseSession === lastEnsuredSession) return
    lastEnsuredCaseId = caseId
    lastEnsuredSession = caseSession
    // lastEnsured 只防 subscribe 抖动，不许把失败固化：openAgent 失败（宿主
    // 拒绝建会话等）时清掉记录，让下一次 subscribe/面板激活能重试。旧版先记
    // 后跑、失败也视为已处理——面板从此卡在「正在准备研判会话…」，只能刷新。
    void openAgent(taskId, caseId, getAnalysisLabel()).then((openedFlag) => {
      if (openedFlag === false && lastEnsuredCaseId === caseId) {
        lastEnsuredCaseId = ''
        lastEnsuredSession = undefined
      }
    })
  }
  ctx.effect(() => {
    rerunScopeAfterPath = ensureCaseScope
    const off = ctx.layout.panelInfo.subscribe(ensureCaseScope)
    return () => {
      off()
      if (rerunScopeAfterPath === ensureCaseScope) rerunScopeAfterPath = undefined
    }
  }, 'ui-forensics-nav: agent case scope')

  // 案件列表与六功能模块互斥（11.10 重构，勿退回）：不再按 `data-bcp-view`
  // 区分——那个属性只有 iframe 页激活时才写（EmbeddedBcpPage），而 AI 分析 /
  // 图谱 / 报告是宿主原生面板不写它。刷新（reload）后新文档属性归零，原生
  // 面板恢复时两条按 view 的隐藏规则全不命中 → 「案件列表 + 六模块」同屏。
  // 改为只跟随 `data-bcp-case`（案件打开态）：
  //   - 案件开着（属性在）：隐藏「案件列表」+ 管理入口，rail = 六模块。
  //   - 无案件（属性被保险丝摘掉）：隐藏六模块，rail = 案件列表 + 管理。
  // `data-bcp-case` 由 rail case fuse（下方 effect）在 boot 同步期维护，
  // openCaseId 恢复（会话/内存，刷新后也在）即写、无案件即摘，刷新后首帧
  // 就正确，不依赖任何 iframe。
  const sixModuleLabels = [
    zh.caseInfo, en.caseInfo, zh.clueLibrary, en.clueLibrary,
    zh.evidenceCenter, en.evidenceCenter, zh.conversation, en.conversation,
    zh.graph, en.graph, zh.reports, en.reports,
  ]
  const sixModuleHidden = sixModuleLabels
    .map((label) => `html:not([data-bcp-case]) nav button[aria-label="${label}"]`)
    .join(', ')
  const caseLibraryHidden = [zh.caseLibrary, en.caseLibrary]
    .map((label) => `html[data-bcp-case] nav button[aria-label="${label}"]`)
    .join(', ')
  // 阶段三（B.3）：案件上下文（data-bcp-case 属性在）隐藏「用户管理」「模型
  // 配置」——案件详情地址只承载六模块，管理入口是列表页的事。选择器跟随
  // data-bcp-case 而不是具体 view：analysis/graph/report 面板不是 iframe 页，
  // 没有各自的 data-bcp-view 值，但保险丝 effect 保证「案件在打开态」时该
  // 属性一定在。
  const inCaseAdminHidden = [
    zh.userManagement, en.userManagement, zh.modelConfig, en.modelConfig,
    zh.auditQuery, en.auditQuery,
  ].map((label) => `html[data-bcp-case] nav button[aria-label="${label}"]`).join(', ')
  // 保险丝（2026-11-01）：`data-bcp-view` 由激活面板的 effect 写入，若时序
  // 抖动卡在 "cases" 而案件实际已打开（bridge 里有 openCase 作用域），上面的
  // 属性选择器会把六个功能入口全部藏掉——用户看到的就是「功能模块都没了」。
  // 案件在打开态时给 <html> 补 data-bcp-case 属性，`:not([data-bcp-case])`
  // 让隐藏规则整体失效，入口恢复；真正回到无案件列表态时属性被摘掉，规则
  // 重新生效。写入/摘除都跟随 openCase 作用域与面板激活变化。
  ctx.effect(() => {
    const sync = (): void => {
      const hasCase = (getOpenCaseId() ?? '').length > 0
      if (hasCase) document.documentElement.setAttribute('data-bcp-case', 'open')
      else document.documentElement.removeAttribute('data-bcp-case')
    }
    sync()
    const off = ctx.layout.panelInfo.subscribe(sync)
    return () => {
      off()
      document.documentElement.removeAttribute('data-bcp-case')
    }
  }, 'ui-forensics-nav: rail case fuse')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `${sixModuleHidden}, ${caseLibraryHidden}, ${inCaseAdminHidden} { display: none !important; }`
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'ui-forensics-nav: rail visibility')

  // The window-chrome reopen controls belong to the general chat shell: they
  // expand the sidebar into a session browser. This composition is a forensics
  // workstation — the icon rail is the only navigation, and opening the
  // session browser over an evidence page only hides the case the investigator
  // is working on. Hide the seat outright and swallow its shortcut, so neither
  // the button nor Alt+Mod+B can uncover it.
  ctx.effect(() => {
    const style = document.createElement('style')
    // The rail's own expand toggle lives in the sidebar column on every
    // platform; the window-chrome seat carries the same control on macOS.
    style.textContent = '[data-shell-leading], [data-sidebar-toggle] { display: none !important; }'
    document.head.appendChild(style)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.altKey || !(event.metaKey || event.ctrlKey)) return
      if (event.code !== 'KeyB' && event.key.toLowerCase() !== 'b') return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      style.remove()
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, 'ui-forensics-nav: window chrome')

  // The case list is the home surface, and it reads as a destination rail
  // rather than a document tree: start the column collapsed so the first
  // screen is the case list, not a session browser. Layout preferences are
  // transient, so this also restores the rail after a reload.
  ctx.layout.collapseSidebar()
  // 刷新要停在原来那一屏，只有第一次打开才落回案件列表。视图本身记在
  // sessionStorage（见 EmbeddedBcpPage），这里按它反查面板 id。面板注册走
  // `slots.inject` 回调，在 `apply` 之后才完成，所以选择延后一轮；headless
  // 组合里没注册对应面板时保持默认选择即可。
  const PANEL_BY_VIEW: Record<string, MainPanelId> = {
    cases: PANEL_CASE_LIBRARY,
    case: PANEL_CASE_INFO,
    clues: PANEL_CLUES,
    data: PANEL_EVIDENCE_CENTER,
    // 研判就是三栏面板中列的宿主会话；刷新回到同一屏时也回到那条会话。
    analysis: PANEL_ANALYSIS,
  }
  /**
   * `?bcpPanel=` 深链白名单（值就是 panel id）。独立页侧栏「系统」组里的
   * AI 分析 / 图谱 / 报告 / 用户管理 / 模型配置只存在于外壳内，整页跳进来时
   * 靠这条把主区直接切到对应面板——侧栏那边的别名表见 rail.js HOST_PANEL，
   * 改一处必改另一处。白名单形式是刻意的：query 是不可信输入，不能拿它直接
   * 当面板 id 传进 selectPanel。
   */
  const DEEP_PANEL: Record<string, MainPanelId> = {
    [PANEL_ANALYSIS]: PANEL_ANALYSIS,
    // 兼容历史链接：案件页「AI 分析」按钮一直发的是 `bcpPanel=analysis`，
    // 而面板 id 是 `ai-analysis`。两种写法都认，旧收藏不至于打开空面板。
    analysis: PANEL_ANALYSIS,
    [PANEL_GRAPH]: PANEL_GRAPH,
    [PANEL_REPORTS]: PANEL_REPORTS,
    [PANEL_USERS]: PANEL_USERS,
    [PANEL_MODELS]: PANEL_MODELS,
    [PANEL_EXPERTS]: PANEL_EXPERTS,
  }
  const lastView = ((): string => {
    try {
      return sessionStorage.getItem('bcp:lastView') ?? ''
    } catch {
      return ''
    }
  })()
  // 只有真正的「刷新」和「前进/后退」才恢复上次那一屏。重新打开入口链接
  // （粘贴带 token 的地址、点书签、浏览器重启后恢复标签页、同一标签页里再
  // 输一次地址）属于 navigate——这时必须落回案件列表这个一级页，而不是上次
  // 停留的深层面板。实测报障就是这个：数据面板在没有案件上下文时会退化成
  // 「全部检材」，把别的案子的包全铺在首屏上，看着就像串案。
  const navigationType = ((): string => {
    try {
      const entries = performance.getEntriesByType('navigation') as Array<{ type?: string }>
      return entries[0]?.type ?? 'navigate'
    } catch {
      return 'navigate'
    }
  })()
  const resuming = navigationType === 'reload' || navigationType === 'back_forward'
  if (!resuming) {
    // 视图标记也要一并清掉：留着它，下一次刷新又会跳回那一屏，而那时面板里
    // 没有任何上下文能解释「我为什么在这儿」。
    try {
      sessionStorage.removeItem('bcp:lastView')
    } catch {
      // Private mode: nothing was persisted anyway.
    }
  }
  let homePanel = resuming ? (PANEL_BY_VIEW[lastView] ?? PANEL_CASE_LIBRARY) : PANEL_CASE_LIBRARY
  // AI 分析的独立入口：`/app?bcpCase=<案件>&bcpTask=<检材>&bcpPanel=analysis`。
  // 外壳只住在这条路径上——根路径 `/` 已经把入口让给案件列表（/bcp/cases）。
  // 三界面架构里（登录页 / 案件管理页 / 案件信息页）都是独立文档，案件页点
  // 「AI 分析」不能再靠 postMessage 让宿主切面板，而是整页跳到这条 URL；外壳
  // 只承担分析面板本身。URL 即状态：新标签页、收藏、后退都成立。
  // 2026-11-06 起同一参数也承接独立页侧栏的「系统」组（图谱 / 报告 / 用户管理
  // / 模型配置），因此它不再只在 bcpCase 存在时才认。
  {
    let params: URLSearchParams | undefined
    try {
      params = new URLSearchParams(window.location.search)
    } catch {
      params = undefined
    }
    const deepCase = params?.get('bcpCase') ?? ''
    const deepPanel = DEEP_PANEL[params?.get('bcpPanel') ?? '']
    if (deepCase.length > 0) {
      const deepTask = params?.get('bcpTask') ?? ''
      setOpenCaseId(deepCase, deepTask.length > 0 ? deepTask : undefined)
      setPendingCaseId(deepCase)
      if (deepTask.length > 0) setPendingTaskId(deepTask)
      setAnalysisCaseId(deepCase)
      if (deepTask.length > 0) setAnalysisTaskId(deepTask)
      // P1-03（深链回退旧案件）：GraphPanel/ReportPanel 的范围解析读
      // sessionStorage('bcp:handoff:openCase')，在该键存在时完全不回退
      // bcp:lastCase。宿主与独立页文档不同源（独立页留在旧标签页），
      // 独立页 rail 写的 bcp:lastCase=B 永远到不了宿主会话；深链若只写
      // openCaseId 的内存态与 handoff 键族（openRoute/pendingCase 等，
      // 上面四行已写），而不写 GraphPanel 读取链真正命中的 handoff:openCase
      // ——此前宿主残留的旧键值（案件 B）就赢过深链案件 A，图谱/报告落错案。
      // 上面 setOpenCaseId 已写 handoff:openCase（bridge 的 remember），但
      // sessionId 深链（bcpPanel=analysis 且无 bcpTask）走不到 setOpenCaseId
      // 的分支时该键仍是旧值，故这里统一兜底同步一次。
      try {
        sessionStorage.setItem('bcp:handoff:openCase', deepCase)
      } catch {
        // Private mode: the deep link lives only in this navigation.
      }
    } else if (deepPanel === PANEL_USERS || deepPanel === PANEL_MODELS || deepPanel === PANEL_EXPERTS) {
      // 管理面板深链是「列表级」目的地（B.3：管理入口是列表页的事）。
      // 同一标签页此前进过案件时，sessionStorage 里残留 bcp:handoff:openCase，
      // boot recall 会让保险丝 effect 把 data-bcp-case 写回 open——rail 变
      // 六模块、用户管理被自己的深链藏掉（11.10 audit T6 序列失败根因）。
      // 这里显式清案件交接（含 P1-03 补写的 handoff:openCase 同步）；graph/
      // report/analysis 深链不清——它们依赖 recall 的案件作用域（个人路径
      // 回归 verify_personal_paths）。
      setOpenCaseId(undefined)
      document.documentElement.removeAttribute('data-bcp-case')
    }
    if (deepPanel !== undefined) homePanel = deepPanel
  }
  // ── 阶段三：个人化 URL 三件套 ──────────────────────────────────────────
  // (B.1) boot 读 ?bcpPath=：解析 {user, caseId, leaf} → 案件作用域 + 面板，
  //       然后 replaceState 回干净个人地址。落在 homePanel 声明之后（本块
  //       需要改写它，优先级 bcpPath > bcpPanel 深链 > lastView / 案件列表）。
  // (B.2) 集中 pushState：本组合显式切换面板/案件（selectPanel 成功且非
  //       applyingPath）后写个人地址；popstate 重析 pathname 恢复。
  //       用户名取 /bcp/api/auth/me（boot 拉一次，模块级缓存 pathUsername）。
  // (B.3) 见上方 inCaseAdminHidden：案件上下文隐藏用户管理/模型配置。
  let bcpPathRaw = ''
  try {
    bcpPathRaw = new URLSearchParams(window.location.search).get('bcpPath') ?? ''
  } catch {
    bcpPathRaw = ''
  }
  // 刷新/新标签直达裸个人地址（/bcp/<user>/<caseId>/<leaf>）：地址栏即状态，
  // boot 必须同样重析恢复案件作用域与面板——此前只有 popstate 解析裸 pathname，
  // F5 或复制链接新开就丢作用域（AI 面板无会话、＋新建禁用、范围卡「正在准备」）。
  // bcpPath 参数优先：boot 入口（/app?bcpPath=…）仍是主形态，裸路径是它的
  // replaceState 产物，两者同构，参数在时不用再看 pathname。
  if (bcpPathRaw.length === 0) {
    const pathname = window.location.pathname
    if (/^\/bcp\/[^/]+/u.test(pathname) && parseBcpPath(pathname) !== undefined) {
      bcpPathRaw = '\0pathname'
    }
  }
  {
    let decoded = ''
    if (bcpPathRaw === '\0pathname') {
      // 裸个人地址模式：解析对象就是当前 pathname 本身。
      decoded = window.location.pathname
    } else if (bcpPathRaw.length > 0) {
      try {
        decoded = decodeURIComponent(bcpPathRaw)
      } catch {
        decoded = bcpPathRaw
      }
    }
    // 用户名先探后用：bcpPath 里的段可能不是当前会话的用户（服务端已把
    // 他人地址 302 回自己，这里再校验一次兜底书签旧地址）。
    void (async (): Promise<void> => {
      try {
        const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
        if (response.ok) {
          const payload = await response.json().catch(() => ({})) as { user?: { username?: string } }
          const name = payload.user?.username ?? ''
          if (name.length > 0) {
            pathUsername = name
            // bcpPath 是他人地址：重写回自己同路径的 bcpPath 再重析。
            if (bcpPathRaw.length > 0) {
              const parsed = parseBcpPath(decoded)
              if (parsed !== undefined && parsed.user !== pathUsername) {
                decoded = `/bcp/${encSegment(pathUsername)}/cases`
              }
            }
          }
        }
      } catch {
        // 非账号组合/接口失败：pathUsername 保持空串，pushState 自动跳过。
      }
      // bcpPath 模式：选面板（可能晚于面板注册，走轮询重试直到注册完成）→
      // 登记案件作用域 → replaceState 干净个人地址。
      if (bcpPathRaw.length > 0) {
        const parsed = parseBcpPath(decoded)
        if (parsed !== undefined) {
          // boot 只认自己的用户名段；他人地址归一成自己的案件列表。
          if (pathUsername.length > 0 && parsed.user !== pathUsername) parsed.user = pathUsername
          const next = parsed.caseId !== undefined
            ? personalPathOf(parsed.caseId, parsed.leaf)
            : personalPathOf(undefined, undefined)
          if (next !== undefined) {
            const targetPanel = parsed.caseId !== undefined
              ? PATH_PANEL[parsed.leaf ?? 'info'] ?? PANEL_CASE_INFO
              : PANEL_CASE_LIBRARY
            homePanel = targetPanel
            // 深链分支预置案件标记：这里在 auth/me 的 await 之后、selectPanel
            // 轮询之前——首帧 rail 已画，保险丝 effect 的首次 sync 又早于本
            // 块（openCaseId 还没写）。不在预设，info/graph/report 直进的
            // 首帧就是 9 图标（selectPanel 可能还要轮询 150ms×N）。
            if (parsed.caseId !== undefined && parsed.caseId.length > 0) {
              document.documentElement.setAttribute('data-bcp-case', 'open')
            } else {
              document.documentElement.removeAttribute('data-bcp-case')
            }
            const attemptWithRoute = (tries: number): void => {
              if (tries <= 0) return
              let okNow = false
              try {
                ctx.layout.selectPanel(targetPanel)
                okNow = true
              } catch {
                // 面板未注册：继续轮询。
              }
              if (okNow) {
                applyPathRoute(parsed, (panel) => { ctx.layout.selectPanel(panel) })
                try {
                  window.history.replaceState({ bcpPath: next }, '', next)
                } catch {
                  // 地址写不进去不影响面板。
                }
                return
              }
              setTimeout(() => { attemptWithRoute(tries - 1) }, 150)
            }
            setTimeout(() => { attemptWithRoute(50) }, 0)
            return
          }
        }
        // bcpPath 解析不动：落地默认 homePanel（bcpPanel 逻辑已先行赋值）。
      }
    })()

    // (B.2) popstate：后退/前进回到旧个人地址时重析并恢复面板与案件作用域。
    const onPopState = (): void => {
      const parsed = parseBcpPath(window.location.pathname)
      if (parsed === undefined) return
      if (pathUsername.length > 0 && parsed.user !== pathUsername) return
      applyingPath = true
      try {
        applyPathRoute(parsed, (panel) => { ctx.layout.selectPanel(panel) })
      } finally {
        applyingPath = false
      }
      syncPersonalUrl()
    }
    window.addEventListener('popstate', onPopState)
    ctx.effect(() => () => { window.removeEventListener('popstate', onPopState) }, 'ui-forensics-nav: personal path popstate')

    // 本组合显式面板切换 → 个人地址跟随。leaf 由活动面板反推（六模块图标
    // 全部自动写地址）；applyingPath 期间（popstate 重析）不重复写。
    ctx.effect(() => {
      const off = ctx.layout.panelInfo.subscribe(() => {
        if (applyingPath) return
        // 只有真的进了案件作用域才跟随写地址；列表/深链默认态不动地址栏。
        if (pathCaseId === undefined || pathCaseId.length === 0) return
        const info = ctx.layout.panelInfo.getSnapshot()
        const leaf = leafForPanel(info.activePanelId as MainPanelId)
        if (leaf !== undefined) pathLeaf = leaf
        syncPersonalUrl()
      })
      return () => { off() }
    }, 'ui-forensics-nav: personal path sync')
  }

  // 首屏用户名：普通进入路径（无 bcpPath）的用户名缓存。bcpPath 模式在上面
  // 的异步块里已各自拉过；这里兜住列表页首屏——案件打开晚于本请求完成时，
  // pathUsername 已就位，syncPersonalUrl 才能写出正确地址。
  if (bcpPathRaw.length === 0) {
    void (async (): Promise<void> => {
      try {
        const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
        if (!response.ok) return
        const payload = await response.json().catch(() => ({})) as { user?: { username?: string } }
        const name = payload.user?.username ?? ''
        if (name.length > 0) pathUsername = name
      } catch {
        // 非账号组合：保持空串。
      }
    })()
  }

  // 刷新恢复必须**等面板注册完成**：`slots.inject('main')` 的注册发生在首帧
  // 渲染期，比本 effect 的 timeout 0 晚——一次性 selectPanel 在这个窗口里
  // 必然抛错（面板未注册），回退案件列表后 ensureCaseScope 再也不会触发，
  // 表现就是「刷新后 AI 分析丢了 / 主区空白 / 要再点一次才回来」。
  // 这里改为轮询重试：面板注册完成的那一刻 selectPanel 就会成功；
  // 重试预算耗尽（组合里真没有该面板）才回退案件列表。
  ctx.effect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = (tries: number): void => {
      if (cancelled) return
      try {
        ctx.layout.selectPanel(homePanel)
        return
      } catch {
        // Panel not registered yet: keep waiting.
      }
      if (tries <= 0) {
        // This composition really has no such panel; fall back home.
        try {
          ctx.layout.selectPanel(PANEL_CASE_LIBRARY)
        } catch {
          // Keep the default selection.
        }
        return
      }
      timer = setTimeout(() => { attempt(tries - 1) }, 150)
    }
    timer = setTimeout(() => { attempt(50) }, 0)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, 'ui-forensics-nav: default panel')

  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark' }, ForensicsBrandMark))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name' }, ForensicsBrandName))

  // 左下角账号菜单（红框处）：多用户登录/改密/退出。ui-settings-account
  // （DeepSeek 云账号，含「意见反馈」）已被 patch 停用，settings.launcher
  // 槽位由本插件独占。
  injectAccountLauncher(ctx)

  // 空白会话 Hero 区：只隐藏「选择工作区 / 预设」选择器行（用户不需要），
  // 标题保留宿主默认的「探索未至之境」（用户觉得原来的好看）。
  // 作用域限定在取证三栏面板（data-fa-panel 祖先）：普通 dsh 会话不受影响。
  // heroWorkspaceRow 是 ui-conversation CSS module 的类名（带 hash），用 [class*=] 兜底。
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = `
      [data-fa-panel] [class*="heroWorkspaceRow"] { display: none !important; }
    `
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'ui-forensics-nav: hero forensics')

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_CASE_LIBRARY,
    locale: NS,
  }, CaseListPanel))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_CASE_INFO,
    locale: NS,
  }, CaseInfoPanel))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_CLUES,
    locale: NS,
  }, ClueLibraryPanel))
  // 「AI 分析」面板：三栏取证工作台，中列是宿主的原生 Agent 会话。注册顺序
  // 照 ui-conversation 的 `main.conversation`：先在 `main` 上声明 session 作用域的
  // 子插槽，再单独注册该子插槽的组件（会话内容由它渲染）。
  // 「AI 分析」主面板自愈：组合重启 / 宿主重新 apply 会 dispose 掉旧注册再
  // 重注册，中间任何一环失同步（activePanelId 停在 ai-analysis 但 main 座
  // 渲染不出面板）用户看到的就是「AI 分析」高亮 + 全屏空白。这里以 DOM 为
  // 准：激活的是本面板但 [data-fa-panel] 不在文档里，就补选并强制切换
  // （null 往返让 main 座必定重渲染）。开销是每 500ms 一次 DOM 查询。
  ctx.effect(() => {
    let healing = false
    const check = (): void => {
      if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ANALYSIS) {
        // 与 EmbeddedBcpPage 同一约定：激活的一屏认领 bcp:lastView。三栏面板
        // 不是内嵌页，此前没人写它——刷新后宿主永远回不到 AI 分析，只能退回
        // 案件列表（或落入恢复竞态后的空白主区）。
        try {
          const previous = sessionStorage.getItem('bcp:lastView')
          if (previous !== 'analysis') sessionStorage.setItem('bcp:lastView', 'analysis')
        } catch {
          // Private mode: a reload lands on the case list.
        }
      }
      if (healing) return
      if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ANALYSIS) return
      if (document.querySelector('[data-fa-panel]') !== null) return
      healing = true
      const heal = (withToggle: boolean): void => {
        try {
          if (withToggle) ctx.layout.selectPanel(null)
          ctx.layout.selectPanel(PANEL_ANALYSIS)
        } catch {
          // 面板还没注册完成：下一轮再试。
        }
        setTimeout(() => {
          if (document.querySelector('[data-fa-panel]') !== null) {
            healing = false
            return
          }
          if (withToggle) {
            // 两轮都没救回来：交给下一轮周期检查。
            healing = false
            return
          }
          heal(true)
        }, 250)
      }
      heal(false)
    }
    const poll = setInterval(check, 500)
    return () => { clearInterval(poll) }
  }, 'ui-forensics-nav: analysis panel self-heal')

  ctx.slots.inject('main', () => {
    // 切范围就地生效后，向继续中的会话发一条范围变更提示（不换会话）。
    const mainViewSession = (): string | undefined => {
      const state = ctx.sessions.list.getSnapshot()
      const current = state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0)
      return current === undefined ? undefined : String(current)
    }
    const handleScopeChange = (taskIds: readonly string[]): void => {
      const current = mainViewSession()
      if (current === undefined) return
      void notifyScopeChange(ctx, current as Parameters<typeof notifyScopeChange>[1], taskIds)
    }
    // 研判入口（交给 AI 会话研判）：先查本案会话，再把开场指令发下去——
    // 空白会话直发开跑，非空白会话排队追加一轮增量扫描（不打断在途 turn）。
    // 先把 mainView 纠正到本案会话：三栏左栏可能还停在上一案件的旧会话上，
    // 直接往旧会话发开场指令 = 新案件的研究跑到旧案子的对话里。
    const handleStartChat = (
      taskIds: readonly string[], labels: readonly string[],
    ): void => {
      if (taskIds.length === 0) return
      const caseSession = agentSessionFor(ctx.sessions, sessionKeyOf({
        caseId: getAnalysisCaseId(),
        taskIds: [taskIds[0] ?? ''],
      }))
      let current = mainViewSession()
      if (current !== caseSession) {
        // 本案会话不存在（首次研判）就先建：openAgentSession 处理创建+绑定+
        // 开场（autoRun：新建或复用的空白会话直接开跑）。
        void openAgent(taskIds[0], getAnalysisCaseId(), labels[0], taskIds, labels, true)
        return
      }
      current = caseSession
      void startConversationRun(ctx, current as Parameters<typeof startConversationRun>[1], labels)
    }
    // 右栏引用 → 数据浏览并打开该记录（与 iframe 里点引用走同一条交接）。
    const handleOpenRecord = (cite: { taskId: string, recordId: string }): void => {
      setPendingTaskId(cite.taskId)
      setPendingRecord({ recordId: cite.recordId, moduleCode: undefined })
      try {
        ctx.layout.selectPanel(PANEL_EVIDENCE_CENTER)
      } catch {
        // No data panel in this composition; the jump is dropped.
      }
    }
    // 「新建对话」：同案工作区里开一个空白草稿会话（需求二）。检材绑定/
    // 线索库/报告仍是案件级共享；默认研判入口的主会话不受影响。
    // caseId 由面板显式传入（面板的 caseHint 与其列表同源）：这里若改读
    // getAnalysisCaseId()，深链/刷新恢复的时序洞里会与面板列表分叉——
    // 列表显示案件 A 的对话、新建的对话却落到案件 B（或 undefined 被禁用）。
    // 界面形态交给宿主：空白会话自己渲染 hero（「探索未至之境」）和原生输入
    // 框，插件不再自绘草稿面板——原来那层会让中列出现两个输入框。
    // 惰性登记：草稿会话**不进**案件对话列表，宿主报告它非 blank 后由面板补登记，
    // 点了新建又退出不会在列表/磁盘上留空壳。
    const handleCreateConversation = async (
      caseId: string | undefined,
    ): Promise<string | undefined> => {
      const sessionId = await startCaseDraft(ctx, caseId, () => {
        // 同 tick 恢复 AI 分析面板：openSession 的 reveal 语义会清掉激活面板，
        // 不恢复的话用户被甩到宿主默认 hero 整页（新建对话跳出三栏即此因）。
        // 与 openAgent 的 onSessionOpened 同一模式。
        try {
          ctx.layout.selectPanel(PANEL_ANALYSIS)
        } catch {
          // Panel registration raced the open; the effect above heals it.
        }
      })
      if (sessionId === undefined) console.warn('[forensics-nav] create draft conversation failed (workspace/session unavailable)')
      return sessionId as string | undefined
    }
    // 会话列表项点击：把该对话切进主视图（复用宿主的 openSession 语义）。
    const handleSwitchConversation = (sessionId: string): void => {
      try {
        ctx.uiWorkspace.openSession(sessionId as Parameters<typeof ctx.uiWorkspace.openSession>[0])
        // 同 tick 恢复面板，理由同 handleCreateConversation：openSession 的
        // reveal 语义以 selectPanel(null) 收尾，最后一步必须选回三栏面板，
        // React 批处理才能把最终值（面板）而不是清空态渲染成一帧。
        ctx.layout.selectPanel(PANEL_ANALYSIS)
      } catch (error) {
        console.warn('[forensics-nav] switch conversation failed:', String(error).slice(0, 160))
      }
    }
    // 会话重命名：先写宿主投影（面板优先显示它），再落本地列表。宿主拒绝时
    // 本地仍是新名字，刷新后回退——不弹错，重命名本身不该打断研判。
    const handleRenameConversation = (caseId: string, sessionId: string, title: string): void => {
      void renameCaseThread(ctx, caseId, sessionId, title).then(ok => {
        if (!ok) console.warn('[forensics-nav] rename conversation not applied by host:', sessionId.slice(0, 8))
      })
    }
    // 会话删除：宿主侧走归档（会停止运行中的回合），本地列表同步摘除。
    const handleDeleteConversation = (caseId: string, sessionId: string): void => {
      void deleteCaseThread(ctx, caseId, sessionId).catch(error => {
        console.warn('[forensics-nav] delete conversation failed:', String(error).slice(0, 160))
      })
    }
    // 三栏面板的视口自适应（企业级后台标准做法：连续 clamp 列宽 + 少量断点）。
    // 修复根因：原先左右栏固定 px 且不可收缩、中列 minWidth 520，视口
    // <1150px 时右栏被 ROOT 的 overflow:hidden 直接裁掉（小窗口下右栏只剩
    // 一条窄边）。现在列宽随视口连续缩放，中列设可让步的下限，<800px
    // （竖屏手机/窄分栏）退化为纵向堆叠；横竖屏旋转只改变视口宽高，命中
    // 同一套宽度档位，无需独立分支。样式挂在 [data-fa-panel] 作用域上，
    // 面板未挂载时为死规则，无副作用。
    ctx.effect(() => {
      const style = document.createElement('style')
      style.textContent = `
        [data-fa-panel] {
          --fa-left-w: clamp(184px, 15vw, 300px);
          --fa-right-w: clamp(224px, 20vw, 380px);
          --fa-gap: 16px;
          --fa-pad-x: 16px;
          --fa-center-min: 520px;
          --fa-center-max: none;
          --fa-hairline: rgba(128, 128, 128, 0.18);
          display: flex;
          align-items: stretch;
          gap: var(--fa-gap);
          width: 100%;
          height: 100%;
          padding: 12px var(--fa-pad-x);
          box-sizing: border-box;
          min-width: 0;
          overflow: hidden;
        }
        [data-fa-panel] [data-fa-col] {
          display: flex;
          flex-direction: column;
          gap: 8px;
          min-width: 0;
          box-sizing: border-box;
          overflow-x: hidden;
          overflow-y: auto;
        }
        [data-fa-panel] [data-fa-col="left"] {
          flex: 0 1 var(--fa-left-w);
          width: var(--fa-left-w);
          min-width: 160px;
          border-right: 1px solid var(--fa-hairline);
          padding-right: 12px;
        }
        [data-fa-panel] [data-fa-col="right"] {
          flex: 0 1 var(--fa-right-w);
          width: var(--fa-right-w);
          min-width: 200px;
          border-left: 1px solid var(--fa-hairline);
          padding-left: 12px;
        }
        [data-fa-panel] [data-fa-col="center"] {
          flex: 1 1 auto;
          min-width: var(--fa-center-min);
          min-height: 0;
          position: relative;
          overflow: visible;
        }
        /* 中列内容限宽居中：只在 ≥1920 生效（--fa-center-max 默认 none），
           4K 下会话不至于拉成一米长的行，两侧栏仍是贴边工作台形态。
           slot 渲染器可能包一层 display:contents（无盒），所以两级都挂：
           有盒的那层生效，透明包装层规则无效但无害。 */
        [data-fa-panel] [data-fa-col="center"] > *,
        [data-fa-panel] [data-fa-col="center"] > * > * {
          width: 100%;
          max-width: var(--fa-center-max);
          margin-inline: auto;
        }
        /* 窄桌面：先让中列下限让步，列宽 clamp 仍在连续缩放，无跳变 */
        @media (max-width: 1279px) {
          [data-fa-panel] { --fa-center-min: 440px; }
        }
        /* 平板/贴半屏：间距收紧，中列下限进一步让位 */
        @media (max-width: 1023px) {
          [data-fa-panel] { --fa-gap: 12px; --fa-pad-x: 12px; --fa-center-min: 300px; }
        }
        /* 大屏/4K：中列会话限宽居中（两侧栏仍是贴边工作台形态） */
        @media (min-width: 1920px) {
          [data-fa-panel] { --fa-center-max: 1400px; }
        }
        /* 竖屏（横竖屏切换）：宽度档位已自动适配，这里只放大纵向呼吸 */
        @media (orientation: portrait) and (min-width: 1024px) {
          [data-fa-panel] { padding-top: 16px; padding-bottom: 16px; }
        }
        /* 极窄（<800：竖屏手机/窄分屏）：纵向堆叠，侧栏限高成块 */
        @media (max-width: 799px) {
          [data-fa-panel] {
            flex-direction: column;
            overflow-y: auto;
            overflow-x: hidden;
            gap: 12px;
            padding: 10px;
          }
          [data-fa-panel] [data-fa-col] {
            flex: none;
            width: 100%;
            min-width: 0;
            max-height: 300px;
          }
          [data-fa-panel] [data-fa-col="left"] {
            border-right: none;
            padding-right: 0;
            padding-bottom: 10px;
            border-bottom: 1px solid var(--fa-hairline);
          }
          [data-fa-panel] [data-fa-col="center"] {
            flex: 1 0 auto;
            min-height: 340px;
            overflow: hidden;
          }
          [data-fa-panel] [data-fa-col="center"] > *,
          [data-fa-panel] [data-fa-col="center"] > * > * { max-width: none; }
          [data-fa-panel] [data-fa-col="right"] {
            border-left: none;
            padding-left: 0;
            padding-top: 10px;
            border-top: 1px solid var(--fa-hairline);
          }
        }
      `
      document.head.appendChild(style)
      return () => { style.remove() }
    }, 'ui-forensics-nav: analysis responsive layout')
    let panel: () => void
    let conversation: () => void
    try {
      panel = ctx.slots.register({
        name: 'main',
        key: PANEL_ANALYSIS,
        locale: NS,
        children: {
          'forensics.analysis.conversation': { kind: 'single', scope: 'session-maybe' },
        },
      }, (props: ForensicsAnalysisPanelProps) => createElement(FaRenderGuard, {
        children: createElement(ForensicsAnalysisPanel, {
          ...props,
          onScopeChange: handleScopeChange,
          onStartChat: handleStartChat,
          onOpenRecord: handleOpenRecord,
          onCreateConversation: handleCreateConversation,
          onSwitchConversation: handleSwitchConversation,
          onRenameConversation: handleRenameConversation,
          onDeleteConversation: handleDeleteConversation,
        }),
      }))
      // `conversation.header` 已由 ui-conversation 声明并注册；重复声明会让
      // register 直接抛错（一个 slot 只能被声明一次），这里只声明自己的子插槽。
      conversation = ctx.slots.register({
        name: 'forensics.analysis.conversation',
      }, (props: AnalysisConversationPaneProps) => createElement(FaRenderGuard, {
        children: createElement(AnalysisConversationPane, props),
      }))
    } catch (error) {
      // 二次 apply（宿主热重载/组合重建）时同名插槽可能仍被上一轮占着：
      // 注册失败只降级为「保留旧注册」，绝不能让整个 entry 激活失败——
      // 那会把 main 面板全部卸掉，用户看到的就是「AI 分析」高亮但全屏空白。
      console.error('[forensics-nav] analysis panel re-register failed, keeping previous:', String(error).slice(0, 160))
      return () => { /* previous registration kept */ }
    }
    return () => {
      conversation()
      panel()
    }
  })
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_GRAPH,
    locale: NS,
  }, (props: PropsRuntime<'root'>) => {
    // 图谱按「主视图会话绑定的检材范围」聚合：与 AI 分析左栏同一份勾选，
    // 勾几包画几张的网（锚归并跨包主体）。无会话时退回引导文案。
    const sessionId = props.useSessions(
      state => state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0),
    )
    return createElement(FaRenderGuard, {
      children: createElement(GraphPanel, {
        sessionId: sessionId === undefined ? undefined : String(sessionId),
      }),
    })
  }))
  // 证据中心 = 数据浏览（含微信/抖音聊天窗）的宿主面板。**必须包 FaRenderGuard**：
  // 宿主 slot 渲染器一旦遇到 entry 抛错就会把它从格子里摘掉，但注册记录还在——
  // 「侧栏高亮、中间空白」，刷新前不会自己回来。这是用户报的「聊天对话框崩溃
  // 消失」的宿主层成因，与「AI 分析」面板当初同一个坑（见 FaRenderGuard 注释）。
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_EVIDENCE_CENTER,
    locale: NS,
  }, (props: PropsRuntime<'root'> & PropsLocale<typeof NS>) => createElement(FaRenderGuard, {
    children: createElement(EvidenceCenterPanel, props),
  })))
  // 报告页和「AI 分析」「图谱」共用同一份勾选范围：研判到哪几份检材，
  // 报告就汇总哪几份（会话绑定优先，无会话时退回最近打开案件）。
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_REPORTS,
    locale: NS,
  }, (props: PropsRuntime<'root'>) => {
    const sessionId = props.useSessions(
      state => state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0),
    )
    // 同上：报表页也是一次渲染异常就会被宿主摘掉的 entry，包一层渲染守卫。
    return createElement(FaRenderGuard, {
      children: createElement(ReportPanel, {
        sessionId: sessionId === undefined ? undefined : String(sessionId),
      }),
    })
  }))
  // 管理员模块（2026-11-01 用户建议）：用户管理 + 模型配置从弹窗升级为
  // 侧边栏目的地。面板内容本身按 /bcp/api/auth/me 判角色；rail 入口的
  // 显隐由下面的 admin rail effect 用 CSS 控制（非管理员不渲染入口）。
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_USERS,
    locale: NS,
  }, (props: PropsRuntime<'root'> & PropsLocale<typeof NS>) => createElement(FaRenderGuard, {
    children: createElement(UserManagementPanel, props),
  })))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_MODELS,
    locale: NS,
  }, (props: PropsRuntime<'root'> & PropsLocale<typeof NS>) => createElement(FaRenderGuard, {
    children: createElement(ModelConfigPanel, props),
  })))
  // D6-b 审计查询面板（admin 专用，G4「谁在何时对哪个案件做了什么」）。
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_AUDIT,
    locale: NS,
  }, (props: PropsRuntime<'root'> & PropsLocale<typeof NS>) => createElement(FaRenderGuard, {
    children: createElement(AuditQueryPanel, props),
  })))
  // 专家管理面板（自建专家入口）：admin 专用，形态复刻模型配置。
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_EXPERTS,
    locale: NS,
  }, (props: PropsRuntime<'root'> & PropsLocale<typeof NS>) => createElement(FaRenderGuard, {
    children: createElement(ExpertsPanel, props),
  })))

  // 「分析范围」选择已移入三栏面板的左栏（ScopePanel），输入框上方的
  // ScopeBar 不再注册，避免两处重复。ScopeBar.tsx 留作历史参考，随后删除。

  // 「AI 分析」直达三栏取证面板：中列是 Host 的 agent 会话，模型、系统提示、
  // 技能与工具轨迹都来自 dsh 自身，而不是页面另一套 HTTP 客户端。
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ANALYSIS,
    order: 20,
    locale: NS,
    label: () => t('conversation'),
  }, ConversationIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_CASE_LIBRARY,
    order: 0,
    locale: NS,
    label: () => t('caseLibrary'),
  }, CaseLibraryIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_CASE_INFO,
    order: 5,
    locale: NS,
    label: () => t('caseInfo'),
  }, CaseInfoIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_CLUES,
    order: 15,
    locale: NS,
    label: () => t('clueLibrary'),
  }, ClueLibraryIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_GRAPH,
    order: 30,
    locale: NS,
    label: () => t('graph'),
  }, GraphIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_EVIDENCE_CENTER,
    order: 10,
    locale: NS,
    label: () => t('evidenceCenter'),
  }, EvidenceCenterIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_REPORTS,
    order: 40,
    locale: NS,
    label: () => t('reports'),
  }, ReportsIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_USERS,
    order: 90,
    locale: NS,
    label: () => t('userManagement'),
  }, UsersIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_MODELS,
    order: 91,
    locale: NS,
    label: () => t('modelConfig'),
  }, ModelsIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_AUDIT,
    order: 92,
    locale: NS,
    label: () => t('auditQuery'),
  }, UsersIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_EXPERTS,
    order: 93,
    locale: NS,
    label: () => t('expertPanel'),
  }, ModelsIcon))

  // 管理员 rail 入口显隐（2026-11-01）：非管理员不显示「用户管理」「模型
  // 配置」。机制与 rail visibility 相同——CSS 按 aria-label 隐藏；按钮的
  // aria-label 来自 locale 词典（双语都列进选择器，切语言不失效）。判角色
  // 用 /bcp/api/auth/me：401（未登录）时不加属性，登录探测成功且角色是
  // admin 才放行。显隐跟随登录态变化：登出后立即摘属性隐藏。
  ctx.effect(() => {
    const adminLabels = [zh.userManagement, en.userManagement, zh.modelConfig, en.modelConfig, zh.auditQuery, en.auditQuery, zh.expertPanel, en.expertPanel]
    const style = document.createElement('style')
    style.textContent = adminLabels
      .map((label) => `html:not([data-bcp-admin]) nav button[aria-label="${label}"] { display: none !important; }`)
      .join('\n')
    document.head.appendChild(style)
    let cancelled = false
    const sync = async (): Promise<void> => {
      let admin = false
      try {
        const response = await fetch('/bcp/api/auth/me', { headers: { accept: 'application/json' } })
        if (response.ok) {
          const payload = await response.json().catch(() => ({})) as { user?: { role?: string } }
          admin = payload.user?.role === 'admin'
        }
      } catch {
        // fetch 失败按非管理员处理（未登录态本来也无业务页面）。
      }
      if (cancelled) return
      if (admin) document.documentElement.setAttribute('data-bcp-admin', 'yes')
      else document.documentElement.removeAttribute('data-bcp-admin')
    }
    void sync()
    const poll = setInterval(sync, 15000)
    return () => {
      cancelled = true
      clearInterval(poll)
      style.remove()
      document.documentElement.removeAttribute('data-bcp-admin')
    }
  }, 'ui-forensics-nav: admin rail visibility')

  // 案件列表态隐藏非案件入口时，管理员模块也不该出现——它们与案件无关，
  // 但空列表态下点进去只有「仅管理员可用/账号列表」也算合理目的地；保持
  // 跟随 data-bcp-view 规则之外，即两个入口在任何视图都可见（admin）。
  // 上面 admin visibility 的选择器不含 data-bcp-view 条件，行为已如此。
}
