/**
 * Bridge between the embedded `/bcp` pages and the host shell.
 *
 * The pages live in a same-origin iframe, so a link inside them cannot change
 * which sidebar panel the host shows. The pages therefore post the destination
 * they want (case list, case info, data browser, or AI analysis) and the plugin
 * answers by selecting that panel — the host, not the iframe, owns the
 * navigation.
 */

/** Message the case list posts when a case is opened. */
export interface OpenCaseMessage {
  type: 'bcp:open-case'
  /** Case to show; absent keeps whatever the case panel is showing. */
  caseId?: string | undefined
  /** Evidence to preselect, when the list was clicked on a specific 检材 row. */
  taskId?: string | undefined
  /** Preselected evidence archive name, so the AI panel can name the 检材. */
  label?: string | undefined
}

/** Message the case info page posts when the user goes back to the list. */
export interface OpenCasesMessage {
  type: 'bcp:open-cases'
}

/** Message the case page posts when the user opens the data browser. */
export interface OpenAnalysisMessage {
  type: 'bcp:open-analysis'
  /** Evidence task to select, absent when the case has none yet. */
  taskId?: string | undefined
  /** Case the evidence belongs to, so the tree opens scoped to it. */
  caseId?: string | undefined
  /** Module to show, when the hand-off points at one record. */
  moduleCode?: string | undefined
  /** Record to open in the detail drawer, e.g. from an AI citation. */
  recordId?: string | undefined
}

/** Message the case page posts when the user asks for AI analysis. */
export interface OpenChatMessage {
  type: 'bcp:open-chat'
  /** Evidence task the conversation should be scoped to. */
  taskId?: string | undefined
  /**
   * Every selected package, in priority order, when the analysis covers several
   * (串并案). An empty or absent list falls back to {@link taskId}.
   */
  taskIds?: string[] | undefined
  /** Case the conversation belongs to. */
  caseId?: string | undefined
  /** Evidence archive name, used as the Session title. */
  label?: string | undefined
  /**
   * Archive names of the selected packages, in the same order as `taskIds`.
   * Several packages make it a 串并案 conversation, titled and seeded by all
   * of them instead of only the first.
   */
  labels?: string[] | undefined
}

/** Message the AI panel posts after filing answer-derived clues. */
export interface OpenCluesMessage {
  type: 'bcp:open-clues'
  /** Case whose clue library should open, refreshed to show the new clues. */
  caseId?: string | undefined
}

/** Message any surface posts to open an admin panel (users / models). */
export interface OpenAdminMessage {
  type: 'bcp:open-admin'
  /** Which admin panel to show; anything but 'models' lands on users. */
  panel?: 'users' | 'models' | undefined
}

/** Message a page posts once its data is painted: the host may drop the skeleton. */
export interface ReadyMessage {
  type: 'bcp:ready'
}

/** Message a page posts at boot: what view (and case) this document is showing. */
export interface NavigatedMessage {
  type: 'bcp:navigated'
  /** Which routed page the document booted into. */
  view: BcpView
  /** Path caseId, empty string for the case-less views. */
  caseId?: string | undefined
}

/** The routed views the embedded pages render (§2.1 路由表；与 router.js 一致). */
export type BcpView = 'cases' | 'case' | 'clues' | 'data' | 'analysis'

/**
 * Hand-off ids survive a reload.
 *
 * The bridge is module state, so a refresh used to drop every id the panels
 * were opened with: the case page reloaded without its case, the data browser
 * without its task, and the host fell back to the case list. Keeping them in
 * sessionStorage makes a reload land on the same screen instead of the home
 * page. Private mode simply falls back to memory-only behaviour.
 */
const STORE_PREFIX = 'bcp:handoff:'

function remember(key: string, value: string | undefined): void {
  try {
    if (value === undefined || value.length === 0) sessionStorage.removeItem(STORE_PREFIX + key)
    else sessionStorage.setItem(STORE_PREFIX + key, value)
  } catch {
    // Private mode: the hand-off lives only in this frame.
  }
}

function recall(key: string): string | undefined {
  try {
    const value = sessionStorage.getItem(STORE_PREFIX + key)
    return value === null || value.length === 0 ? undefined : value
  } catch {
    return undefined
  }
}

/** Task the data panel should open next, handed over by the case page. */
let pendingTaskId: string | undefined = recall('pendingTask')

/**
 * Queue the task the data panel opens next.
 * @param taskId - evidence task id, or undefined to let the page choose.
 */
export function setPendingTaskId(taskId: string | undefined): void {
  pendingTaskId = taskId
  remember('pendingTask', taskId)
}

/** The queued task, if the case page asked for a specific one. */
export function getPendingTaskId(): string | undefined {
  return pendingTaskId
}

/** Case the data panel should open scoped to, handed over by the case page. */
let pendingCaseId: string | undefined = recall('pendingCase')

/**
 * Remember which case the data browser belongs to.
 * @param caseId - case id, or undefined to forget it.
 */
export function setPendingCaseId(caseId: string | undefined): void {
  pendingCaseId = caseId
  remember('pendingCase', caseId)
}

/** The case the data browser is scoped to. */
export function getPendingCaseId(): string | undefined {
  return pendingCaseId
}

/** Case the 案件信息 panel is showing right now. */
let openCaseId: string | undefined = recall('openCase')

/** Evidence the info panel should preselect, when the list named one. */
let openCaseTaskId: string | undefined = recall('openCaseTask')

/**
 * Remember which case the info panel owns. Survives panel switches so the rail
 * entry reopens the same case instead of an empty frame.
 * @param caseId - case id, or undefined to forget it.
 * @param taskId - evidence to preselect, when the list was clicked on a row.
 */
export function setOpenCaseId(caseId: string | undefined, taskId?: string | undefined): void {
  openCaseId = caseId
  openCaseTaskId = taskId
  remember('openCase', caseId)
  remember('openCaseTask', taskId)
}

/** The case the info panel should render, if any was opened. */
export function getOpenCaseId(): string | undefined {
  return openCaseId
}

/** The evidence the info panel should preselect, if the list named one. */
export function getOpenCaseTaskId(): string | undefined {
  return openCaseTaskId
}

/**
 * Task the analysis panel is scoped to, handed over by the case page.
 */
let analysisTaskId: string | undefined = recall('analysisTask')

/**
 * Remember which task the AI panel should analyze.
 * @param taskId - evidence task id, or undefined to clear the scope.
 */
export function setAnalysisTaskId(taskId: string | undefined): void {
  analysisTaskId = taskId
  remember('analysisTask', taskId)
}

/** The task the AI panel is scoped to, when the case page named one. */
export function getAnalysisTaskId(): string | undefined {
  return analysisTaskId
}

/** Archive name of the evidence the AI panel is scoped to. */
let analysisLabel: string | undefined = recall('analysisLabel')

/**
 * Remember the evidence name alongside its task, so a rail entry that only knows
 * the task can still name the 检材 in the session title and opening prompt.
 * @param label - evidence archive name, or undefined to forget it.
 */
export function setAnalysisLabel(label: string | undefined): void {
  analysisLabel = label
  remember('analysisLabel', label)
}

/** Evidence archive name the AI panel is scoped to. */
export function getAnalysisLabel(): string | undefined {
  return analysisLabel
}

/** Case the AI panel is analyzing, so it lists that case's evidence. */
let analysisCaseId: string | undefined = recall('analysisCase')

/**
 * Remember which case the AI panel belongs to.
 * @param caseId - case id, or undefined to forget it.
 */
export function setAnalysisCaseId(caseId: string | undefined): void {
  analysisCaseId = caseId
  remember('analysisCase', caseId)
}

/** The case the AI panel should scope its evidence list to. */
export function getAnalysisCaseId(): string | undefined {
  return analysisCaseId
}

/** One record the data browser should open in its detail drawer. */
export interface PendingRecord {
  moduleCode?: string | undefined
  recordId: string
}

let pendingRecord: PendingRecord | undefined

/**
 * Queue a record for the data browser to open once it has its page.
 * @param record - module and record id, or undefined to clear the hand-off.
 */
export function setPendingRecord(record: PendingRecord | undefined): void {
  pendingRecord = record
}

/**
 * Take the queued record — one-shot, same contract as the page-side
 * `bcp:pendingRecord` (browse.js reads it once and deletes it). Reading it
 * clears it: if the value survived a panel remount, the data frame would
 * reopen the same drawer on every return to the module (11.07 regression).
 */
export function takePendingRecord(): PendingRecord | undefined {
  const record = pendingRecord
  pendingRecord = undefined
  return record
}

/** Every hand-off message the embedded pages can post. */
export type BcpMessage = OpenCaseMessage | OpenCasesMessage | OpenAnalysisMessage | OpenChatMessage | OpenCluesMessage | OpenAdminMessage

// ── openRoute 登记：案件信息面板当前路径（阶段二 §1.3 URL 作用域真源）───────

/**
 * 案件信息面板（以及各 iframe）当前路径，由 EmbeddedBcpPage 每次生成 src 时
 * 登记。这是「分析面板 caseHint」的读取源：URL（路径形态）成为作用域真源，
 * 全局记忆 `openCaseId`（getOpenCaseId）降级为展示回显与兜底。
 * sessionStorage `bcp:handoff:openRoute`：随既有 handoff 家族惯例，隐私模式
 * 内存回退（§9；除本键外无新增存储键）。
 */
let openRoute: string | undefined = recall('openRoute')

/**
 * Register the path a panel's iframe is about to load.
 * @param path - the iframe src in path form (`/bcp/cases/<id>`), or undefined
 *   to forget it.
 */
export function setOpenRoute(path: string | undefined): void {
  openRoute = path
  remember('openRoute', path)
}

/** The most recently registered iframe path, if any. */
export function getOpenRoute(): string | undefined {
  return openRoute
}

/**
 * Resolve the caseId segment out of a path-form `/bcp` route.
 *
 * 与 assets/page/router.js 的 ROUTE_RE、bcp-data-service/src/routes.ts 的
 * ROUTE_TAIL_RE 保持同构（§9 三处正则，改一处必改三处）：caseId 段
 * `/bcp/cases/<caseId>(/clues|/data|/analysis)?`，不允许 `/`，≤128 字符；
 * `/bcp/cases`、`/bcp/clues`、`/bcp/data` 及非路由路径返回 undefined。
 * @param path - pathname or full src in path form.
 */
export function caseIdFromRoute(path: string): string | undefined {
  const match = /^\/bcp\/cases\/([^/?#]{1,128})(?:[/?#]|$)/u.exec(path)
  const raw = match?.[1]
  if (raw === undefined || raw.length === 0) return undefined
  try {
    const decoded = decodeURIComponent(raw)
    return decoded.length > 0 ? decoded : undefined
  } catch {
    // 非法 % 序列：按原样收窄（never widen——阶段一 hint 语义）。
    return raw
  }
}

/**
 * Recognise a page's hand-off message.
 * @param data - the message payload.
 * @returns the message when it is a hand-off, else undefined.
 */
export function asOpenAnalysis(data: unknown): BcpMessage | undefined {
  if (data === null || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  // bcp:ready / bcp:navigated 是就绪/导航信号，不是交接：宿主层 index.ts 的
  // 监听器消费 bcp:navigated（面板同步），EmbeddedBcpPage 消费 bcp:ready
  // （撤骨架）。这里显式认出并返回 undefined，避免它们落进兜底的
  // open-analysis 分支（旧契约的兜底会把任何未识别消息当引用跳转）。
  if (record['type'] === 'bcp:ready' || record['type'] === 'bcp:navigated') return undefined
  const taskId = record['taskId']
  const caseId = record['caseId']
  const moduleCode = record['moduleCode']
  const recordId = record['recordId']
  const label = record['label']
  const task = typeof taskId === 'string' ? taskId : undefined
  const taskIds = Array.isArray(record['taskIds'])
    ? [...new Set(record['taskIds'].filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : []
  const labels = Array.isArray(record['labels'])
    ? record['labels'].filter((name): name is string => typeof name === 'string' && name.length > 0)
    : []
  const scope = typeof caseId === 'string' ? caseId : undefined
  const module = typeof moduleCode === 'string' ? moduleCode : undefined
  const row = typeof recordId === 'string' ? recordId : undefined
  if (record['type'] === 'bcp:open-analysis') {
    return { type: 'bcp:open-analysis', taskId: task, caseId: scope, moduleCode: module, recordId: row }
  }
  if (record['type'] === 'bcp:open-chat') {
    return {
      type: 'bcp:open-chat',
      taskId: task,
      caseId: scope,
      label: typeof label === 'string' ? label : undefined,
      ...(taskIds.length === 0 ? {} : { taskIds }),
      ...(labels.length === 0 ? {} : { labels }),
    }
  }
  if (record['type'] === 'bcp:open-clues') return { type: 'bcp:open-clues', caseId: scope }
  if (record['type'] === 'bcp:open-case') {
    return {
      type: 'bcp:open-case',
      caseId: scope,
      taskId: task,
      label: typeof label === 'string' ? label : undefined,
    }
  }
  if (record['type'] === 'bcp:open-cases') return { type: 'bcp:open-cases' }
  if (record['type'] === 'bcp:open-admin') {
    return { type: 'bcp:open-admin', panel: record['panel'] === 'models' ? 'models' : 'users' }
  }
  return undefined
}
