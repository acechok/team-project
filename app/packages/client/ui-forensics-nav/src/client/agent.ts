/**
 * Native Agent hand-off for the AI panel.
 *
 * The analyst has to be the Host's own agent loop, not a second brain living
 * inside the engine: the conversation runs the `bcp` preset, whose tools
 * (`bcp_stats`, `bcp_query`, `bcp_save_clue`, `bcp_build_chain`,
 * `bcp_export_report`) are the only evidence surface the model gets. Model,
 * system prompt, skills and the tool trail therefore all follow the Host
 * settings instead of a private HTTP client.
 *
 * One Session per evidence task: reopening the same 检材 lands back in the same
 * conversation, with the evidence already bound to it, so follow-up questions
 * inherit everything the agent has already read.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: declares `ctx.uiWorkspace` (session selection lives there).
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Forensics rail addressing a case Session for one submission. */
    forensicsAgent: unknown
  }
}

/** SessionStorage key prefix: analysis scope (one or several 检材) → Session. */
const SESSION_KEY = 'bcp:agentSession:'

/**
 * Opening instruction for a fresh case Session.
 *
 * Standards, not a script: the preset persona states the disciplines, and this
 * seed only names the goal, the acceptance bar every filed clue must clear, and
 * the coverage declaration the report owes the investigator. HOW to analyse —
 * which modules, which order, how deep, code or tools — is the model's call,
 * matching the user requirement 「不强制限制分析流程，对研判出的线索定标准」.
 * The evidence name goes in the first line so the conversation both reads and
 * titles itself by 检材.
 *
 * Expert guidance no longer rides in this message: the bound expert's 专项
 * 路径 + 输出纪律 + 通用研判纪律 lives in the Host's system-prompt section
 * (registered per session by bcp-forensics-tool), so switching experts sends
 * no message and never re-seeds a conversation's history. This seed only names
 * the task and the quality gates every filed clue must clear.
 *
 * 这份 seed 只管「目标 + 验收标准 + 覆盖声明」三件事，绝不给操作序列
 * （没有 第1步/然后/逐一 类流程词）。
 * @param label - evidence archive name, when the caller knows it.
 * @param others - further package names in the same scope, for 串并案.
 * @returns the prompt text.
 */
export interface ExpertSeed {
  id: string
  name: string
  profession?: string
  promptMd: string
}

export function analysisSeed(
  label?: string | undefined,
  others?: readonly string[],
): string {
  const named = label === undefined || label.length === 0 ? '当前检材' : `检材「${label}」`
  const siblings = others === undefined ? [] : others.filter(name => name.length > 0 && name !== label)
  const subject = siblings.length === 0
    ? named
    : `${named} 等 ${siblings.length + 1} 份检材（${siblings.join('、')}）`
  const lines = [
    `对${subject}完成一次研判：把数据里值得立案的发现落成线索、串成事件链，并按需出具报告。`,
    '',
    '分析路径由你决定——先摸数据形状还是先追某个疑点、按模块扫还是按人/账户/资金追、用 bcp_* 工具逐条查还是写代码批量关联，都跟随数据走。开场用一句话说明你选择的路径与理由。',
    '',
    '线索验收标准（每条落库前逐项过一遍）：',
    '1. 七何要素（何人/何事/何时精确到时分/何地含群名/何人共犯/何手段/何因定性）能填多少填多少；evidence 必须逐字引用原文，带时间、说话人方向（[本机发送]/[对方发来]）与真实 record_id；',
    '2. suspicion 分级（direct/suspicious/background）必须写明判定依据；direct 级落库前必须回查原始记录核对引文与方向，核对不上降级 suspicious；',
    '3. 聊天黑话/暗语从对话上下文推断含义，原话保留不改写；推不出的写（疑指X，待核实），不许编造释义；',
    '4. 跨模块互相印证的发现归并为一条多源线索并建链；单源命中如实标注单源；与库内已有线索指向同一事件的，合并进链而不是另落新条；',
    '5. 高危信号（暴力/命案类词汇）即使 0 命中，也要在报告覆盖清单里声明扫过哪些词、哪些数据族确认为沉默（沉默是排除性证据）。',
    '',
    '工具自选：bcp_stats/bcp_query 等查询工具、bcp_run_code 写 Python 代码做跨模块关联/统计/正则挖掘（数据量大结论小的计算优先写代码，省去多轮拉取）、沙箱 shell 跑脚本均可。',
    '绑定专家后：先看系统提示里的「专家手册目录」，在定性/手法识别/线索归类前用 bcp_expert_kb 按章节名、触发词或条目 id 查手册原文（每次至多 10 条）；结论引用手册条目写「手册：条目 id 标题」，没有条目支撑的判断标注（经验判断），不要编造条目编号；手册与本案证据冲突时以证据为准并说明分歧。',
    '按需出报告/文件用 bcp_export_report：content 按用户这次的要求与本次分析实际撰写，章节结构与详略随需求而定（不套固定模板）；正文引用证据写真实线索编号 `#<id>`（导出 HTML 会自动生成可点击跳转的线索证据索引，Markdown 附文末索引，不要编造编号）；研判类报告须含方向覆盖清单：查了什么、哪些方向无数据或 0 命中、各扫过哪些词；写法上结论先行（开头 3–5 条核心结论）、标题清晰分段、表格列数尽量≤5 且单元格短句（长引文放表格下的列表）；关系网络图要信息完整：正文/表格/结论里的关键人物、账号、群组、平台都要成节点、每个节点至少连一条边（不留孤立节点，成员/数量挂到边或群组上，边标签写关系+金额/日期/次数+支撑线索 `#id`），按角色分层用 subgraph，图太大拆成总览图+分层/分主题子图，不要为了图小而漏人漏关系；HTML 排版可用 `> [!WARN] **案件定性：**…` 定性结论框、`:::profile`…`:::` 人物/账号画像卡（每行一个 `**字段**：值`）、`{{red:标签}}` 彩色标签、`>` 摘录末行 `— 时间 说话人 → 对方` 作出处落款、front matter `accent: red|purple|blue|green|orange` 设定主题色；专题报告可参考「定性结论框 → 画像卡 → 核心结论 → 分节论述（表格+带出处摘录）→ 分层关系图 → 证据索引 → 下一步建议」的节奏（按需取舍，不套模板）；导出后在回复里给出可点击的下载链接（结果里的 path），用户点击即可保存到本地。',
  ]
  if (siblings.length > 0) {
    lines.push(
      '范围是串并案：跨检材才能成立的线索单独成条并归并跨包关联（同一手机号/身份号/账号跨包出现），团伙/串并可加 bcp_network_mining 挖同伙圈。',
    )
  }
  return lines.join('\n')
}

/**
 * localStorage key: the expert bound to one analysis conversation.
 *
 * The binding is per **session**, not per case or per 检材 scope: the case can
 * run several parallel conversations, each under a different expert direction,
 * and switching tabs must not change which lens the thread is read through.
 * A session with no entry is the default 通用研判 — the exact pre-expert path,
 * so existing conversations are untouched.
 */
export const EXPERT_BINDING_KEY = 'bcp:agentSession:expert:'

/** Expert id bound to one conversation, if any. */
export function boundExpertOf(sessionId: SessionId | string): string | undefined {
  return recall(EXPERT_BINDING_KEY + sessionId)
}

const expertBindingListeners = new Set<() => void>()
/**
 * Subscribe to in-tab expert-binding changes. Writing localStorage from the
 * same tab does not fire the `storage` event, so the composer chip relies on
 * this bus to re-render right after a bind/unbind. Cross-tab changes still
 * arrive via the native `storage` event. Unsubscribe with the returned disposer.
 */
export function subscribeExpertBinding(listener: () => void): () => void {
  expertBindingListeners.add(listener)
  return () => { expertBindingListeners.delete(listener) }
}
function emitExpertBindingChange(): void {
  for (const listener of expertBindingListeners) listener()
}

/** Bind (or unbind, with an empty id) an expert to a conversation. */
export function bindExpertToSession(sessionId: SessionId | string, expertId: string | undefined): void {
  const key = EXPERT_BINDING_KEY + sessionId
  if (expertId === undefined || expertId.length === 0) {
    try { localStorage.removeItem(key) } catch { /* private mode */ }
    void syncExpertBindingToHost(sessionId, '')
    emitExpertBindingChange()
    return
  }
  remember(key, expertId)
  void syncExpertBindingToHost(sessionId, expertId)
  emitExpertBindingChange()
}

/**
 * Persist the session→expert binding to the Host. The system-prompt section
 * registered by `bcp-forensics-tool` reads it on the next agent step, so a
 * switch sends no message and keeps all transcript history. Same-origin POST
 * with the seat cookie; the Host validates session ownership. Empty expertId
 * unbinds. Best-effort — a failure leaves the client chip state intact and the
 * binding is re-synced on the next session open. Never throws.
 */
async function syncExpertBindingToHost(sessionId: SessionId | string, expertId: string): Promise<void> {
  try {
    await fetch('/bcp/api/experts/bind', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, expertId }),
    })
  } catch {
    // Offline / Host restart: localStorage keeps the binding;
    // ensureExpertBindingSynced re-applies it on the next session open.
  }
}

/**
 * Re-apply the session's current client-side binding to the Host (idempotent).
 * Await before sending the opening prompt so the first agent step already
 * assembles the bound expert's guidance into its system prompt.
 */
export async function ensureExpertBindingSynced(sessionId: SessionId | string): Promise<void> {
  await syncExpertBindingToHost(sessionId, boundExpertOf(sessionId) ?? '')
}

/** What the page asks the Host to open. */
export interface AgentOpenRequest {
  /** Evidence task to analyse. */
  taskId: string
  /**
   * Every selected package when the analysis covers several (串并案), primary
   * first. Absent or empty means {@link taskId} alone.
   */
  taskIds?: readonly string[] | undefined
  /** Case the evidence belongs to, for the frame hand-off only. */
  caseId?: string | undefined
  /** Evidence archive name, used to title a freshly created Session. */
  label?: string | undefined
  /** Titles of the remaining packages in the scope, for the opening prompt. */
  otherLabels?: readonly string[] | undefined
  /**
   * Run the analysis right away: send the opening instruction instead of only
   * opening the conversation. true = 「交给 AI 会话研判」clicked (or the scope
   * confirm bar's 重新研判) — blank session gets the seed sent immediately;
   * false/absent = panel activation or a rail hand-off — the session opens
   * quiet (composer stays empty; the investigator starts from the button).
   */
  autoRun?: boolean | undefined
  /**
   * Expert to bind when this opens a **fresh** conversation. Existing
   * conversations keep their bound expert (no silent re-injection); pass the
   * expert only from an explicit 「以该专家新建对话」 action.
   */
  expert?: ExpertSeed | undefined
  /**
   * Called synchronously right after the Session takes the main view. The
   * Host's openSession clears the selected panel as a side effect (its
   * 'reveal' semantics end in `selectPanel(null)`), so the caller restores its
   * own panel immediately afterwards, in the same tick: two store updates
   * inside one task render as a single frame, and no intermediate host-hero
   * flash appears.
   */
  onSessionOpened?: (() => void) | undefined
}

/**
 * The storage key one analysis is remembered under.
 *
 * The key names the **case**, not the selected packages: changing the 检材
 * combination is an in-place scope change, so the conversation must continue
 * (the investigator keeps the thread and can follow up on earlier answers).
 * Only when no case is known does it fall back to naming the package set,
 * which keeps a scope-less hand-off from colliding with another one.
 * @param scope - case owning the analysis, and the packages in its scope.
 * @returns the sessionStorage key.
 */
export function sessionKeyOf(scope: { caseId?: string | undefined, taskIds: readonly string[] }): string {
  if (scope.caseId !== undefined && scope.caseId.length > 0) {
    return `${SESSION_KEY}case:${scope.caseId}`
  }
  return SESSION_KEY + [...new Set(scope.taskIds)].join('+')
}

/**
 * localStorage list that remembers every analysis conversation a case owns.
 *
 * The primary `case:{id}` key keeps its legacy meaning (the conversation the
 * default research entry reuses), while additional 「新建对话」 threads are
 * appended here. Storage mirrors the primary mapping: localStorage, so the
 * list survives tabs and restarts exactly like the main thread does.
 */
const CASE_CONVERSATIONS_KEY = 'bcp:agentSession:caseConversations:'

interface CaseConversationEntry {
  /** The remembered session id. */
  sessionId: string
  /** Display title, captured at creation (editable later by rename). */
  title: string
  /** Creation wall-clock ms, for stable ordering. */
  createdAt: number
}

function readCaseConversations(caseId: string): CaseConversationEntry[] {
  try {
    const raw = localStorage.getItem(CASE_CONVERSATIONS_KEY + caseId)
    if (raw === null || raw.length === 0) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object')
      .map(item => ({
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
        title: typeof item.title === 'string' ? item.title : '',
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
      }))
      .filter(item => item.sessionId.length > 0)
  } catch {
    // Damaged list: start over rather than block the panel.
    return []
  }
}

function writeCaseConversations(caseId: string, entries: CaseConversationEntry[]): void {
  try {
    localStorage.setItem(CASE_CONVERSATIONS_KEY + caseId, JSON.stringify(entries))
  } catch {
    // Private mode: the list lives only until the page closes, like the map.
  }
}

/**
 * Register a freshly created analysis conversation under its case.
 *
 * Duplicate session ids are ignored, so a retried creation cannot grow the
 * list; the newest conversation lands last for natural reading order.
 * @param caseId - case the conversation belongs to; absent = no-op.
 * @param sessionId - the created session.
 * @param title - display title shown in the panel list.
 */
export function registerCaseConversation(
  caseId: string | undefined, sessionId: string, title: string,
): void {
  if (caseId === undefined || caseId.length === 0 || sessionId.length === 0) return
  const entries = readCaseConversations(caseId)
  if (entries.some(item => item.sessionId === sessionId)) return
  entries.push({ sessionId, title, createdAt: Date.now() })
  writeCaseConversations(caseId, entries)
}

/**
 * Register (or re-pin) the case's **primary** conversation at the head of the
 * case list.
 *
 * The primary thread used to live only in the `case:{id}` mapping, invisible
 * to the panel list: once a「新建对话」thread took over the main view there
 * was no entry pointing back to it, so the earlier analysis looked "gone"
 * (the transcript itself was always intact — nothing was overwritten).
 * Registration is idempotent; an already-listed primary is moved to the front
 * rather than duplicated, so the panel always leads with the main thread.
 */
export function registerPrimaryCaseConversation(
  caseId: string | undefined, sessionId: string, title: string,
): void {
  if (caseId === undefined || caseId.length === 0 || sessionId.length === 0) return
  const entries = readCaseConversations(caseId)
  const existing = entries.find(item => item.sessionId === sessionId)
  if (existing === undefined) {
    writeCaseConversations(caseId, [{ sessionId, title, createdAt: Date.now() }, ...entries])
    return
  }
  // Already listed: pin it first so the primary stays the top entry.
  if (entries[0] !== existing) {
    writeCaseConversations(caseId, [existing, ...entries.filter(item => item !== existing)])
  }
}

/**
 * Rename one conversation in the case list (the title was edited in place).
 * @param caseId - case the conversation belongs to.
 * @param sessionId - conversation to retitle.
 * @param title - the new display title.
 */
export function renameCaseConversation(
  caseId: string | undefined, sessionId: string, title: string,
): void {
  if (caseId === undefined || caseId.length === 0) return
  const entries = readCaseConversations(caseId)
  const hit = entries.find(item => item.sessionId === sessionId)
  if (hit === undefined || hit.title === title) return
  hit.title = title
  writeCaseConversations(caseId, entries)
}

/**
 * Drop one conversation from the case's local list and its session mapping.
 *
 * The list is the panel's only source of rows, so removing the entry is what
 * makes a deleted thread disappear; the mapping keys are cleared too, or the
 * next open would resurrect the archived Session (the primary `case:{id}` key
 * is only cleared when it points at this exact session — another thread in the
 * same case must keep its mapping).
 * @param caseId - case the conversation belongs to.
 * @param sessionId - conversation being deleted.
 */
export function forgetCaseConversation(caseId: string | undefined, sessionId: string): void {
  // 列表是「每案件一份」的存储，案件未知时没有可清的行——直接返回。
  if (caseId === undefined || caseId.length === 0) return
  const entries = readCaseConversations(caseId)
  const kept = entries.filter(item => item.sessionId !== sessionId)
  if (kept.length !== entries.length) writeCaseConversations(caseId, kept)
  const primaryKey = sessionKeyOf({ caseId, taskIds: [] })
  if (recall(primaryKey) === sessionId) {
    try { localStorage.removeItem(primaryKey) } catch { /* private mode */ }
  }
  try { localStorage.removeItem(newConversationKey(caseId, sessionId)) } catch { /* private mode */ }
}

/**
 * localStorage key: the blank draft Session a case's 「新建会话」 is sitting in.
 *
 * 空会话**不进**案件对话列表：列表行只登记「真的发过消息」的对话，点一下
 * 新建就退出不会留下空壳。这条映射只用来事后认领——宿主把这条会话从
 * blank 翻成有正文时，面板拿它补登记（见 `pendingCaseDraft`）。
 */
const CASE_DRAFT_KEY = 'bcp:agentSession:draft:'

/**
 * The blank draft Session a case is currently sitting in, if any.
 * @param caseId - case whose draft to look up; absent = the shared bench.
 * @returns the remembered session id, without any existence check.
 */
export function pendingCaseDraft(caseId: string | undefined): string | undefined {
  return recall(CASE_DRAFT_KEY + (caseId ?? ''))
}

/**
 * Forget a case's draft pointer once it has been claimed (or abandoned).
 * @param caseId - case to clear; absent = the shared bench.
 */
export function clearCaseDraft(caseId: string | undefined): void {
  try { localStorage.removeItem(CASE_DRAFT_KEY + (caseId ?? '')) } catch { /* private mode */ }
}

/**
 * Rename one conversation: the Host projection first, the local list after.
 *
 * The panel prefers the Host title when it exists, so a local-only rename
 * would be invisible on any thread that already has a projection. The local
 * entry is still updated — it is the fallback for a thread whose projection
 * has not arrived yet.
 * @param ctx - browser plugin context.
 * @param caseId - case the conversation belongs to.
 * @param sessionId - conversation to retitle.
 * @param title - the new title; blank input is rejected by the caller.
 * @returns whether the Host accepted the rename (false = local title only).
 */
export async function renameCaseThread(
  ctx: Context, caseId: string | undefined, sessionId: string, title: string,
): Promise<boolean> {
  renameCaseConversation(caseId, sessionId, title)
  try {
    await ctx.sessions.using(sessionId as SessionId, { source: 'forensicsAgent' }, async (reference) => {
      await reference.ready
      await reference.binding.session.rename(title)
    })
    return true
  } catch {
    // 宿主拒绝（会话已归档/不存在）时本地列表仍是新名，刷新后回退旧名。
    return false
  }
}

/**
 * Delete one conversation: archive it on the Host, then forget it locally.
 *
 * Archive is this Host's delete primitive — it removes the thread from every
 * session surface and `stopActivity` lets a running analysis be stopped
 * instead of refusing the request. A Host refusal (already archived, unknown
 * id) must not trap a dead row in the panel, so the local cleanup runs either
 * way.
 * @param ctx - browser plugin context.
 * @param caseId - case the conversation belongs to.
 * @param sessionId - conversation to delete.
 */
export async function deleteCaseThread(
  ctx: Context, caseId: string | undefined, sessionId: string,
): Promise<void> {
  // 本地先摘：面板的行只来自这份列表，等 Host 归档 RPC 回来再摘会让被删的
  // 行继续留在屏幕上（用户看到「删了没反应，切换/刷新才消失」）。
  forgetCaseConversation(caseId, sessionId)
  const workspaces = ctx.get('workspaces') as IWorkspaces | undefined
  try {
    // 走 ui-workspace 的归档（而不是底层 controller）：它会顺手把主视图从
    // 被删的会话上撤下来。否则删掉的正是当前这条、又没有别的对话可切时，
    // 中列会停在一个已归档会话上（正文取不到，输入框还在）。
    const navigation = ctx.uiWorkspace
    if (navigation !== undefined && typeof navigation.archiveSession === 'function') {
      await navigation.archiveSession(sessionId as SessionId, { stopActivity: true })
    } else {
      await workspaces?.archiveSession(sessionId as SessionId, { stopActivity: true })
    }
  } catch {
    // 未知/已归档：本地已经摘掉，不会留死行；磁盘上的归档失败不影响面板。
  }
}

/**
 * Every conversation a case owns, oldest first, for the panel's list block.
 * @param caseId - case to list; absent = none.
 * @returns the remembered entries, filtered to sessions still alive when
 *          `sessions` is given (an archived/deleted thread disappears rather
 *          than rendering dead).
 */
export function caseConversations(
  caseId: string | undefined,
  sessions?: ISessions,
): Array<{ sessionId: string, title: string, createdAt: number }> {
  if (caseId === undefined || caseId.length === 0) return []
  const entries = readCaseConversations(caseId)
  if (sessions === undefined) return entries
  const byId = sessions.list.getSnapshot().byId
  return entries.filter(item => byId[item.sessionId as SessionId] !== undefined)
}

/**
 * Fill the case → Workspace cache from the Host without needing a plugin
 * Context (the analysis panel is a slot factory and has no `ctx`).
 *
 * A conversation started on the phone is a real Workspace member on the Host,
 * but this browser never opened the case's analysis entry, so the module-level
 * workspace caches are cold and `latestCaseWorkspaceSession` / the sync helper
 * cannot locate the Workspace. Calling this once per case (on panel mount)
 * makes the directory resolvable from the snapshot alone.
 * @param caseId - case whose Workspace coordinates should be cached.
 */
export async function ensureCaseWorkspaceCache(caseId: string | undefined): Promise<void> {
  if (caseId === undefined || caseId.length === 0) return
  if (sessionWorkspaceIdCache.has(caseId) || sessionWorkspacePathCache.has(caseId)) return
  await caseWorkspaceTarget(caseId)
}

/**
 * Conversations this case owns on the Host Workspace that the local
 * `caseConversations` registry does not know about — i.e. threads created from
 * another client (the phone). Read-only: never writes to localStorage, so a PC
 * rename/delete still follows the existing local-registration semantics.
 *
 * The Workspace directory is the durable source: every client binds new
 * Sessions to the same case Workspace, and `sessionIds` is kept in manual order
 * with the newest first. Cross-checking the Host Session catalog drops archived
 * ids and blank drafts, matching the panel's local-row filtering.
 * @param caseId - case to list external conversations for.
 * @param sessions - Host Session controller (for existence / title / blank).
 * @param workspaces - Host Workspace controller (for the case directory).
 */
export function workspaceCaseConversations(
  caseId: string | undefined,
  sessionById: Record<string, { title?: string, blank?: boolean }>,
  workspaceItems: ReadonlyArray<{
    workspaceId: string, path: string, sessionIds: ReadonlyArray<string>,
  }>,
  workspaceReady: boolean,
): Array<{ sessionId: string, title: string, createdAt: number }> {
  if (caseId === undefined || caseId.length === 0) return []
  if (!workspaceReady) return []

  // Resolve the case Workspace: prefer the remembered id, fall back to path.
  let workspace = undefined as (typeof workspaceItems)[number] | undefined
  const rememberedId = sessionWorkspaceIdCache.get(caseId)
  if (rememberedId !== undefined) {
    workspace = workspaceItems.find(item => item.workspaceId === rememberedId)
  }
  if (workspace === undefined) {
    const target = sessionWorkspacePathCache.get(caseId)
    if (target !== undefined && target.length > 0) {
      workspace = workspaceItems.find(item => sameDirectory(item.path, target))
    }
  }
  if (workspace === undefined) return []

  const localIds = new Set(readCaseConversations(caseId).map(item => item.sessionId))
  const result: Array<{ sessionId: string, title: string, createdAt: number }> = []
  for (const id of workspace.sessionIds) {
    const sessionId = String(id)
    if (localIds.has(sessionId)) continue
    const summary = sessionById[sessionId]
    if (summary === undefined || summary.blank === true) continue
    result.push({
      sessionId,
      title: summary.title ?? '',
      createdAt: 0,
    })
  }
  return result
}

/**
 * The case's **primary** conversation id (the `case:{id}` mapping), if this
 * browser remembers one. Read-only list helper: the panel merges it into the
 * list head so存量案件（主对话尚未登记进列表）也能直接切回主对话，无需先
 * 走一遍研判入口。新建对话永远 mint 自己的 `conv:` 键，不会改写这个映射。
 * @param caseId - case whose primary thread to look up; absent = none.
 * @returns the remembered id, without any existence check.
 */
export function primaryCaseConversation(caseId: string | undefined): string | undefined {
  if (caseId === undefined || caseId.length === 0) return undefined
  return rememberedAgentSession(sessionKeyOf({ caseId, taskIds: [] }))
}

/**
 * Mint a storage key for one case conversation that is NOT the primary key.
 *
 * The default research entry keeps reusing the primary `case:{id}` thread;
 * 「新建对话」 mints an explicitly versioned key so a second thread never
 * collides with the first, while still sitting under the same case prefix.
 * @param caseId - case the conversation belongs to.
 * @param sessionId - the session the new key should remember.
 * @returns a unique storage key scoped to the case.
 */
function newConversationKey(caseId: string, sessionId: string): string {
  return `${SESSION_KEY}case:${caseId}:conv:${sessionId}`
}

/**
 * The session mapping lives in **localStorage**, not sessionStorage: the
 * conversation must survive a second tab (and a browser restart) — the
 * analysis scope has not changed, so the context must still be there. A
 * deleted Session is still safe: reuse re-validates Workspace membership, and
 * the creation retries drop a stale id when the Host refuses it.
 */
function recall(key: string): string | undefined {
  try {
    const value = localStorage.getItem(key)
    return value === null || value.length === 0 ? undefined : value
  } catch {
    return undefined
  }
}

function remember(key: string, sessionId: string): void {
  try {
    localStorage.setItem(key, sessionId)
  } catch {
    // Private mode: the mapping lives only until the page closes.
  }
}

/** localStorage key: the case whose analysis was opened most recently. */
const LAST_CASE_KEY = 'bcp:agentSession:lastCase'

/**
 * Remember which case's analysis is current, so a tab that never saw the
 * hand-off (fresh tab, expired sessionStorage) can still land on the same
 * case's conversation instead of minting a scope-less one.
 * @param caseId - case whose analysis just opened; absent = keep the old one.
 */
export function noteAnalysisCase(caseId: string | undefined): void {
  if (caseId === undefined || caseId.length === 0) return
  try {
    localStorage.setItem(LAST_CASE_KEY, caseId)
  } catch {
    // Private mode: no cross-tab memory, per-tab behaviour only.
  }
}

/**
 * The case whose analysis was opened most recently, as any tab wrote it.
 * @returns the case id, or undefined before any analysis was opened.
 */
export function lastAnalysisCase(): string | undefined {
  try {
    const value = localStorage.getItem(LAST_CASE_KEY)
    return value === null || value.length === 0 ? undefined : value
  } catch {
    return undefined
  }
}

/**
 * The Host directory one case's Workspace is rooted at.
 *
 * Served by the engine (`GET /bcp/api/caseWorkspace`) instead of derived here:
 * only the Host can create the directory, and registering a Workspace over a
 * directory that does not exist is refused.
 */
interface CaseWorkspaceTarget {
  /** Case the directory belongs to; absent for the shared workbench. */
  caseId?: string | undefined
  /** Title the rail should label the Workspace with. */
  title: string
  /** Absolute directory, already created Host-side. */
  path: string
  /**
   * Workspace id resolved Host-side. Non-admin answers hide the disk path
   * (`path: ''`) but carry this id instead: the session binds by id and the
   * path leg is skipped entirely. Absent on admin answers (path leg used) and
   * on any pre-fix server.
   */
  workspaceId?: string | undefined
}

/**
 * The Workspace this case's analysis Sessions are grouped under.
 *
 * Without one, the conversation renders its hero with no workspace chip, the
 * composer is disabled and reads 「选择一个工作区开始」 — which the forensics rail
 * cannot even offer, because it hides the picker. So the binding has to happen
 * at creation time, and the directory has to come from the Host.
 * @param caseId - case to root the Workspace at; omitted for the shared bench.
 * @returns the Host directory and title, or undefined when unreachable.
 */
async function caseWorkspaceTarget(caseId?: string | undefined): Promise<CaseWorkspaceTarget | undefined> {
  const query = caseId === undefined || caseId.length === 0 ? '' : `?caseId=${encodeURIComponent(caseId)}`
  try {
    const response = await fetch(`/bcp/api/caseWorkspace${query}`, { headers: { accept: 'application/json' } })
    if (!response.ok) return undefined
    const body = await response.json() as { caseId?: unknown, title?: unknown, path?: unknown, workspaceId?: unknown }
    const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.length > 0
      ? body.workspaceId
      : undefined
    const resolvedCaseId = typeof body.caseId === 'string' && body.caseId.length > 0
      ? body.caseId
      : (caseId ?? '')
    const title = typeof body.title === 'string' && body.title.length > 0 ? body.title : '电子数据取证'
    // 服务端已代为注册（非 admin 修复路径）：path 被保密为空串，但 id 在手，
    // 会话直接按 id 绑定——path 匹配/创建整段跳过。
    if (workspaceId !== undefined) {
      if (resolvedCaseId.length > 0) {
        // 记住 id：跨 tab 会话恢复（latestCaseWorkspaceSession）按 workspaceId
        // 直接查 registry 快照，非 admin 没有 path 可比对。
        sessionWorkspaceIdCache.set(resolvedCaseId, workspaceId)
      }
      return {
        ...(resolvedCaseId.length > 0 ? { caseId: resolvedCaseId } : {}),
        title,
        path: '',
        workspaceId,
      }
    }
    if (typeof body.path !== 'string' || body.path.length === 0) return undefined
    // Remember the directory so the workspace-session recall below can find
    // the case's Workspace without a second round-trip.
    if (resolvedCaseId.length > 0) sessionWorkspacePathCache.set(resolvedCaseId, body.path)
    return {
      ...(resolvedCaseId.length > 0 ? { caseId: resolvedCaseId } : {}),
      title,
      path: body.path,
    }
  } catch {
    return undefined
  }
}

/**
 * Compare two Host directory spellings.
 *
 * The Host hands back its canonical path, while a Workspace registered earlier
 * may carry the same directory with different separators or case — Windows
 * folds both, so treat them as one Workspace instead of registering a twin.
 * @param left - one directory path.
 * @param right - the other directory path.
 * @returns whether both name the same directory.
 */
function sameDirectory(left: string, right: string): boolean {
  const fold = (value: string): string => value
    .replace(/[\\/]+/gu, '/')
    .replace(/\/+$/u, '')
    .toLowerCase()
  return fold(left) === fold(right)
}

/**
 * Resolve (registering when needed) the Workspace one case's Sessions live in.
 *
 * Registration is idempotent Host-side, but the lookup comes first so an
 * existing Workspace keeps its user-given title instead of being renamed back
 * to the case name on every panel open.
 * @param ctx - browser plugin context.
 * @param caseId - case to resolve; omitted for the shared workbench.
 * @returns the Workspace id, or undefined when the rail cannot use one.
 */
export async function ensureCaseWorkspace(
  ctx: Context, caseId?: string | undefined,
): Promise<WorkspaceId | undefined> {
  const workspaces = ctx.get('workspaces') as IWorkspaces | undefined
  if (workspaces === undefined) return undefined
  const target = await caseWorkspaceTarget(caseId)
  if (target === undefined) return undefined
  // 服务端已注册（非 admin 修复路径）：id 在手直接用。registry 快照可能还没
  // 流到这条记录，但 sessions.create 只要求 id 合法——宿主侧按 id 解析。
  if (target.workspaceId !== undefined) return target.workspaceId as WorkspaceId
  const existing = workspaces.list.getSnapshot().items
    .find(item => sameDirectory(item.path, target.path))
  if (existing !== undefined) return existing.workspaceId
  try {
    const created = await workspaces.create({ path: target.path })
    // 新注册的标题是目录名（case_mxxx）；换成案件名，侧栏才读得懂。
    if (created.title !== target.title) {
      try {
        await workspaces.rename(created.workspaceId, target.title)
      } catch {
        // 同名工作区已存在时保留目录名：标题只是观感，归属才是硬需求。
      }
    }
    return created.workspaceId
  } catch {
    return undefined
  }
}

/**
 * Bind a Session to the evidence its tools resolve.
 *
 * The engine keeps the map Host-side; this is the same endpoint the data
 * browser uses when an investigator selects a 检材, so the agent and the
 * browsing surface agree on what "the evidence" means. A 串并案 selection binds
 * every package at once, so the tools read across them.
 * @param sessionId - Session the agent runs in.
 * @param taskIds - parsed evidence tasks, primary first.
 * @param caseId - case the packages belong to, when the page knows it.
 */
async function bindTasks(
  sessionId: string,
  taskIds: readonly string[],
  caseId?: string | undefined,
): Promise<void> {
  const response = await fetch('/bcp/api/bind', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, tasks: [...taskIds], ...(caseId === undefined ? {} : { caseId }) }),
  })
  if (!response.ok) throw new Error(`证据绑定失败（HTTP ${response.status}）`)
}

/**
 * The packages one request analyzes, primary first.
 * A page hands over its whole selection; an older page hands over one task,
 * which is just a scope of one.
 */
function requestedScope(request: AgentOpenRequest): string[] {
  const ids = (request.taskIds ?? []).filter(id => id.length > 0)
  if (request.taskId.length > 0 && !ids.includes(request.taskId)) ids.unshift(request.taskId)
  return [...new Set(ids)]
}

/**
 * The evidence a case currently owns, read Host-side.
 *
 * A rail entry (or a scope restore) can name a case without naming any
 * package — the packages live in the case registry, not in the hand-off. This
 * is the same endpoint the case list reads, so what the panel binds matches
 * what the case page shows.
 * @param caseId - the case whose packages are wanted.
 * @returns archive names keyed by task id, primary = registry order.
 */
async function caseTaskIds(caseId: string): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  try {
    const response = await fetch('/bcp/api/cases', { headers: { accept: 'application/json' } })
    if (!response.ok) return names
    const body = await response.json() as { cases?: unknown }
    if (!Array.isArray(body.cases)) return names
    for (const entry of body.cases) {
      const record = entry as { case?: { case_id?: unknown }, tasks?: unknown }
      if (typeof record.case?.case_id !== 'string' || record.case.case_id !== caseId) continue
      if (!Array.isArray(record.tasks)) break
      for (const task of record.tasks) {
        const id = (task as { task_id?: unknown }).task_id
        const name = (task as { archive_name?: unknown }).archive_name
        if (typeof id === 'string' && id.length > 0) {
          names.set(id, typeof name === 'string' ? name : '')
        }
      }
      break
    }
  } catch {
    // Network refusal keeps an empty map: the session still opens, unbound.
  }
  return names
}

/**
 * The latest Session a case's Workspace knows about.
 *
 * sessionStorage is per-tab, so a conversation started in another tab (or
 * before this tab existed) is invisible to the recall path — yet it is the
 * very thread the investigator expects to land in. The Workspace directory is
 * the durable record: new Sessions are prepended to its `sessionIds`, so the
 * first id is the most recent conversation of this case. Restoring from it is
 * what keeps 「分析范围没变 → 上下文还在」 true across tabs and reloads.
 * @param ctx - browser plugin context.
 * @param caseId - case whose Workspace holds the Sessions.
 * @returns the newest Workspace member's id, or undefined when unknown.
 */
function latestCaseWorkspaceSession(ctx: Context, caseId: string): SessionId | undefined {
  const workspaces = ctx.get('workspaces') as IWorkspaces | undefined
  if (workspaces === undefined) return undefined
  const snapshot = workspaces.list.getSnapshot()
  if (snapshot.phase !== 'ready') return undefined
  // 服务端已注册路径（非 admin）：按 workspaceId 直接查，无需 path。
  const rememberedId = sessionWorkspaceIdCache.get(caseId)
  if (rememberedId !== undefined) {
    const byId = snapshot.items.find(item => item.workspaceId === rememberedId)
    const id = byId?.sessionIds[0]
    if (id !== undefined) return id
  }
  const target = sessionWorkspacePathCache.get(caseId)
  if (target === undefined || target.length === 0) return undefined
  const workspace = snapshot.items.find(item => sameDirectory(item.path, target))
  const id = workspace?.sessionIds[0]
  return id === undefined ? undefined : id
}

/** Case → its Workspace directory (or id), remembered across the two lookups per open. */
const sessionWorkspacePathCache = new Map<string, string>()
/** Case → its Workspace id, from the server-resolved (non-admin) answers. */
const sessionWorkspaceIdCache = new Map<string, string>()

/**
 * The Session one case (or one scope-less hand-off) was analysed in, when this
 * browser knows it.
 * @param sessions - Client Session controller.
 * @param key - the session key, from {@link sessionKeyOf}.
 * @returns the catalogued Session id, or undefined before the case was opened.
 */
export function agentSessionFor(sessions: ISessions, key: string): SessionId | undefined {
  return knownSession(sessions, key)
}

/**
 * The Session this scope was analysed in, as this browser remembers it.
 *
 * The Session catalog is lazily filled and is still empty when a reload lands
 * straight on the analysis panel, so "is this id still alive?" cannot be read
 * off it. Callers that only need the hand-off (and will verify placement
 * against the Workspace registry instead) use this.
 * @param key - the session key, from {@link sessionKeyOf}.
 * @returns the remembered id, without any existence check.
 */
export function rememberedAgentSession(key: string): SessionId | undefined {
  const value = recall(key)
  return value === undefined ? undefined : value as SessionId
}

/**
 * The Session some evidence was analysed in, when it still exists.
 * @param sessions - Client Session controller.
 * @param key - the session key, from {@link sessionKeyOf}.
 * @returns the catalogued Session id, or undefined on first use.
 */
function knownSession(sessions: ISessions, key: string): SessionId | undefined {
  const remembered = recall(key)
  if (remembered === undefined) return undefined
  const id = remembered as SessionId
  return sessions.list.getSnapshot().byId[id] === undefined ? undefined : id
}

/**
 * Whether a Session is a member of some Workspace.
 *
 * This is the same fact the conversation hero reads to decide whether the
 * composer is typable, so it also decides whether a remembered Session can be
 * reopened as-is. It is a snapshot answer: while the registry is still loading
 * (or absent in a headless composition) the question is unanswered, and the
 * caller treats "unknown" as "keep it" rather than rebuilding the Session.
 * @param ctx - browser plugin context.
 * @param sessionId - Session to place.
 * @returns membership, or undefined while it cannot be determined.
 */
function attachedToWorkspace(ctx: Context, sessionId: SessionId): boolean | undefined {
  const workspaces = ctx.get('workspaces') as IWorkspaces | undefined
  if (workspaces === undefined) return undefined
  const snapshot = workspaces.list.getSnapshot()
  if (snapshot.phase !== 'ready') return undefined
  return snapshot.items.some(item => item.sessionIds.includes(sessionId))
}

/**
 * The same membership answer, waiting out a registry that is still streaming.
 *
 * The panel activates on a reload before the Workspace baseline arrives, so the
 * first read is "unknown" for every Session — including the pre-Workspace ones
 * this check exists to retire. A short bounded wait turns that window into a
 * real answer instead of a coin flip.
 * @param ctx - browser plugin context.
 * @param sessionId - Session to place.
 * @returns membership, or undefined when the registry never becomes ready.
 */
async function attachedToWorkspaceSettled(
  ctx: Context, sessionId: SessionId,
): Promise<boolean | undefined> {
  const immediate = attachedToWorkspace(ctx, sessionId)
  if (immediate !== undefined) return immediate
  const deadline = Date.now() + 1200
  while (Date.now() < deadline) {
    await new Promise<void>(resolve => { setTimeout(resolve, 150) })
    const next = attachedToWorkspace(ctx, sessionId)
    if (next !== undefined) return next
  }
  return undefined
}

/**
 * Whether a Session sits inside one specific Workspace (by id).
 *
 * The cross-case guard in {@link openAgentSession} needs THIS workspace's
 * answer, not the any-workspace boolean: a session born in another case's
 * Workspace must never be reused for this case — the reuse path used to
 * rebind its evidence scope across the case boundary (the 串案 observed on
 * 11.26: case 11's conversation showing in the GLM case's panel). Only a
 * workspace that IS in the registry but does not list the session counts as
 * a definitive `false`; an unseen workspace id answers `undefined` (it may
 * still be streaming into the snapshot).
 * @param ctx - browser plugin context.
 * @param sessionId - Session to place.
 * @param workspaceId - the exact Workspace to test membership in.
 * @returns membership, or undefined while it cannot be determined.
 */
function memberOfWorkspace(ctx: Context, sessionId: SessionId, workspaceId: WorkspaceId): boolean | undefined {
  const workspaces = ctx.get('workspaces') as IWorkspaces | undefined
  if (workspaces === undefined) return undefined
  const snapshot = workspaces.list.getSnapshot()
  if (snapshot.phase !== 'ready') return undefined
  const item = snapshot.items.find(entry => entry.workspaceId === workspaceId)
  if (item === undefined) return undefined
  return item.sessionIds.includes(sessionId)
}

/** The same membership answer, waiting out a registry that is still streaming. */
async function memberOfWorkspaceSettled(
  ctx: Context, sessionId: SessionId, workspaceId: WorkspaceId,
): Promise<boolean | undefined> {
  const immediate = memberOfWorkspace(ctx, sessionId, workspaceId)
  if (immediate !== undefined) return immediate
  const deadline = Date.now() + 1200
  while (Date.now() < deadline) {
    await new Promise<void>(resolve => { setTimeout(resolve, 150) })
    const next = memberOfWorkspace(ctx, sessionId, workspaceId)
    if (next !== undefined) return next
  }
  return undefined
}

/**
 * Bind a case's current evidence to a session that has no binding yet.
 *
 * The hand-off 「open this case's analysis」 carries no package: the case
 * registry is what holds the evidence, so an unbound session would leave the
 * panel's left column at zero selections even though the case page lists
 * packages right there. Reading the session's existing scope first keeps an
 * explicit subset (or a 串并案 set chosen elsewhere) from being flattened.
 * Fire-and-forget: a refusal costs one manual tick in the picker, not the
 * conversation.
 * @param _ctx - browser plugin context (reserved for future scope reads).
 * @param sessionId - the session to seed.
 * @param caseId - case whose packages are seeded; absent = no-op.
 */
async function bindCaseScopeIfUnbound(
  _ctx: Context,
  sessionId: string,
  caseId: string | undefined,
): Promise<void> {
  if (caseId === undefined || caseId.length === 0) return
  try {
    const scopeResponse = await fetch(`/bcp/api/scope?session=${encodeURIComponent(sessionId)}`, {
      headers: { accept: 'application/json' },
    })
    if (scopeResponse.ok) {
      const scope = await scopeResponse.json() as { task_ids?: unknown }
      if (Array.isArray(scope.task_ids) && scope.task_ids.length > 0) return
    }
    const names = await caseTaskIds(caseId)
    if (names.size === 0) return
    await bindTasks(sessionId, [...names.keys()], caseId)
  } catch {
    // Best effort: the picker still shows the case's packages for a manual pick.
  }
}

/**
 * Open the native Agent on one evidence task, and start the run when the
 * conversation is still empty.
 * @param ctx - browser plugin context.
 * @param request - evidence task and the case it belongs to.
 * @returns whether the native path was taken; a false answer means the caller
 *          should fall back to the embedded analysis page.
 */
export async function openAgentSession(ctx: Context, request: AgentOpenRequest): Promise<boolean> {
  const { sessions } = ctx
  // One conversation per **case**: changing the 检材 combination is an in-place
  // scope change, so the thread continues and earlier answers stay followable.
  const scope = requestedScope(request)
  const [primary] = scope
  const key = sessionKeyOf({ caseId: request.caseId, taskIds: scope })
  // The Session has to be born inside a Workspace: a Session with none cannot
  // be typed into at all (the hero disables the composer behind a workspace
  // chip this rail hides), so the case's Workspace is resolved before creation.
  const workspaceId = await ensureCaseWorkspace(ctx, request.caseId)
  // Reuse is decided by **Workspace membership**, not by the Session catalog:
  // the catalog is still empty on a reload that lands on this panel, so asking
  // it would report every remembered Session as gone and mint a fresh one on
  // each rebuild (the opening brief would reset every time). Membership is the
  // same fact the composer reads to decide it is typable.
  let remembered = rememberedAgentSession(key)
  // The recall above now reads the cross-tab mapping; the Workspace fallback
  // below still covers a mapping written before this upgrade (or a wiped
  // localStorage): the case Workspace's newest member is the same thread.
  let recovered = false
  if (remembered === undefined && request.caseId !== undefined && request.caseId.length > 0) {
    const fromWorkspace = latestCaseWorkspaceSession(ctx, request.caseId)
    if (fromWorkspace !== undefined) {
      remembered = fromWorkspace
      recovered = true
    }
  }
  // Rescue a session the host's Ctrl+Alt+A archive shortcut retired. Archiving
  // never touches workspace accounting (the session keeps its seat), so
  // dropping the id from the global archive set restores it in place — the
  // transcript, the bindings, and this mapping all stay valid. Without this,
  // the forensics shell has no archive list to undo from and the conversation
  // looks wiped. Best effort: the next panel open retries.
  if (remembered !== undefined) {
    const workspaces = ctx.get('workspaces') as IWorkspaces | undefined
    if (workspaces !== undefined && workspaces.list.getSnapshot().archivedSessionIds.includes(remembered)) {
      try {
        await workspaces.unarchiveSession(remembered)
      } catch {
        // Host refused (transient): the session stays archived and the reuse
        // path below still opens it directly, which the host allows.
      }
    }
  }
  const attached = remembered === undefined
    ? undefined
    : await attachedToWorkspaceSettled(ctx, remembered)
  // 跨案件复用防线（11.26 串案）：会话只要有「任意」工作区就复用的旧判定，
  // 会把别的案件工作区里的会话捡来直接重绑本案检材——兼容性测试案件的会话
  // 因此被 case 11 借走，GLM 案面板显示的也是 case 11 的范围。有案件上下文
  // 时必须证明会话就在**本案工作区**里；否则放弃复用（转下方创建分支），
  // 旧会话留在原工作区原封不动。undefined（registry 未就绪）与旧判定一致
  // 按可复用处理：不能用「不确定」去拆一条正在恢复的会话。
  let memberOfCaseWorkspace = false
  if (remembered !== undefined) {
    if (workspaceId === undefined) {
      // 没有案件工作区可对照（共享工作台形态）：保持旧行为。
      memberOfCaseWorkspace = attached !== false
    } else {
      const exact = await memberOfWorkspaceSettled(ctx, remembered, workspaceId)
      memberOfCaseWorkspace = exact === true
        // registry 里根本查不到这个 workspaceId（宿主刚注册、快照未流到）：
        // 退回 any-workspace 判定，避免误拆正在恢复的会话。
        || (exact === undefined && attached !== false)
    }
  }
  let sessionId: SessionId
  let created = false
  // A Session already filed under a Workspace is reopened as-is. Only one the
  // registry proves has no Workspace (created by the pre-Workspace builds) is
  // replaced; its transcript stays in the sidebar. 跨案件防线收紧后：非本案
  // 工作区的会话不再复用，走下方创建分支另起一条，绝不重绑它的证据范围。
  if (remembered !== undefined && memberOfCaseWorkspace) {
    sessionId = remembered
    // A workspace-recovered id is written back so the next lookup in this tab
    // hits the recall path directly, without another registry round-trip.
    if (recovered) remember(key, sessionId)
    noteAnalysisCase(request.caseId)
  } else {
    // 跨案件防线放弃复用时，不把旧会话 id 塞进 reuse：它会带着别的案件的
    // 工作区/证据上下文走进创建分支。只有「未记住 id」才可能 reuse 为空。
    const reuse = remembered === undefined || !memberOfCaseWorkspace
      ? {}
      : { sessionId: remembered }
    // Two things can go wrong and they need different answers. A stale Session
    // that cannot join this Workspace (its recorded cwd differs, or it is no
    // longer reusable) is a reason to **drop the id**, not the Workspace: the
    // retry below still creates the conversation inside the case, so the one
    // thing that must never happen is falling back to a Workspace-less Session
    // — that is exactly the composer the investigator cannot type into.
    try {
      sessionId = await sessions.create(workspaceId === undefined ? reuse : { ...reuse, workspaceId })
    } catch {
      try {
        sessionId = await sessions.create(workspaceId === undefined ? {} : { workspaceId })
      } catch {
        try {
          // Last resort: a Workspace the Host refuses outright (unwritable or
          // name-conflicted) still must not cost the conversation.
          sessionId = await sessions.create({})
        } catch {
          return false
        }
      }
    }
    created = sessionId !== remembered
    remember(key, sessionId)
    noteAnalysisCase(request.caseId)
  }
  // 主对话进列表（幂等置顶）：它此前只活在 `case:{id}` 映射里，面板列表
  // 看不见——「新建对话」占据主视图后没有任何入口能切回主对话，历史分析
  // 看起来像被清空（实际数据一直完整）。登记一次即可同时修复存量案件：
  // 下一次研判入口打开主对话时自动补进列表。
  registerPrimaryCaseConversation(request.caseId, sessionId, '主对话')
  // 专家绑定只在**新建**会话时写入：复用已有对话时保留它原来的专家，
  // 绝不因一次新的入口点击而静默换视角（对齐 WorkBuddy 不静默替换铁律）。
  if (created && request.expert !== undefined) bindExpertToSession(sessionId, request.expert.id)
  if (primary === undefined) {
    // A case-named hand-off with no package named (rail entry, scope restore)
    // must still land the case's current evidence into the session: the
    // packages live in the case registry, and the investigator already sees
    // them on the case page — the panel silently showing zero selections is
    // the bug, not a waiting state. Existing bindings are preserved (an
    // explicitly picked subset, or a 串并案 set from another tab, must not be
    // flattened); only an unbound session gets the case's full set.
    void bindCaseScopeIfUnbound(ctx, sessionId, request.caseId)
    try {
      // Nothing to analyse yet: open the conversation rather than nothing at all.
      ctx.uiWorkspace.openSession(sessionId)
    } catch {
      return false
    }
    // AFTER openSession, same tick: openSession's 'reveal' semantics end in
    // selectPanel(null); the restore must come last for React's batching to
    // render the final value (the panel), not the cleared one.
    request.onSessionOpened?.()
    return true
  }

  try {
    await bindTasks(sessionId, scope, request.caseId)
  } catch {
    // A binding the Host refused still leaves a usable conversation; the tools
    // report the missing evidence themselves, so opening it is still right.
  }

  try {
    ctx.uiWorkspace.openSession(sessionId)
  } catch {
    return false
  }
  // Same tick as the openSession above — see the rationale in the branch above.
  request.onSessionOpened?.()

  // A fresh Session is left blank on purpose for the standard entry: the
  // composer comes prefilled with the ready-to-run analysis prompt (draft,
  // NOT sent), and the investigator reads it, edits if needed, and presses
  // send to start. Auto-running the sweep on every panel open / scope change
  // surprised people and burned tokens silently - the run starts only by an
  // explicit send. 面板自动建会话（rail 入口/ensureCaseScope）保持安静：只
  // 开会话不发送；只有「交给 AI 会话研判」按钮（autoRun）才直接下发开场
  // 指令——用户显式点击触发，不存在静默烧 token。复用已有空白会话时同样
  // 生效（否则点按钮没反应）。
  const others = request.otherLabels ?? []
  const expertLabel = request.expert === undefined ? '' : ` · 专家「${request.expert.name}」`
  const title = request.label === undefined || request.label.length === 0
    ? undefined
    : (others.length > 0
      ? `AI 分析 · ${request.label} 等 ${scope.length} 份检材${expertLabel}`
      : `AI 分析 · ${request.label}${expertLabel}`)
  try {
    await sessions.using(sessionId, { source: 'forensicsAgent' }, async (reference) => {
      await reference.ready
      const session = reference.binding.session
      if (created && title !== undefined) await session.rename(title)
    })
  } catch {
    // Rename is cosmetic; the prompt/draft below still lands.
  }
  // Make sure the Host has this session's expert binding before the first
  // agent step assembles its system prompt (localhost POST, <50 ms).
  await ensureExpertBindingSynced(sessionId)
  if (request.autoRun === true) {
    await promptConversation(ctx, sessionId, analysisSeed(request.label, others))
  }
  return true
}

// Expert binding is now silent and in-place: bindExpertToSession() writes
// localStorage and syncs the Host's system-prompt section. Switching sends no
// opening message and creates no new conversation, so the transcript is kept.

/**
 * Queue one text prompt into a conversation, best effort.
 * @param ctx - browser plugin context.
 * @param sessionId - the conversation to prompt.
 * @param text - the instruction text.
 */
export async function promptConversation(
  ctx: Context, sessionId: SessionId, text: string,
): Promise<void> {
  try {
    await ctx.sessions.using(sessionId, { source: 'forensicsAgent' }, async (reference) => {
      await reference.ready
      await reference.binding.session.prompt([{ type: 'text', text }], 'queue')
    })
  } catch {
    // The prompt is best effort; the investigator can resend by hand.
  }
}

/**
 * Tell a continuing conversation that its 检材 scope changed in place.
 *
 * A non-blank session never sees the opening instruction again, so this
 * one-liner is what keeps the Agent aware that the next turns read a different
 * package set. The binding itself already took effect server-side; a failed
 * prompt only costs the awareness note, not the scope.
 * @param ctx - browser plugin context.
 * @param sessionId - the continuing conversation.
 * @param taskIds - the new scope, primary first (task ids the tools accept).
 */
export async function notifyScopeChange(
  ctx: Context, sessionId: SessionId, taskIds: readonly string[],
): Promise<void> {
  const text = [
    `分析范围已更新：现在读取 ${taskIds.length} 份检材（${taskIds.join('、')}）。`,
    '后续的统计与检索都按新范围执行；此前的结论仍然有效，但新结论请以当前范围的数据为准。',
  ].join('\n')
  await promptConversation(ctx, sessionId, text)
}

/**
 * Start (or continue) an autonomous run over the current scope, from the
 * panel's 研判 button. A blank session gets the full opening instruction
 * sent right away; a non-blank session gets it queued as an incremental
 * sweep (queue 语义，不打断在途 turn——用户再点一次研判 = 再扫一轮增量).
 * @param ctx - browser plugin context.
 * @param sessionId - the analysis conversation.
 * @param labels - archive names of the current scope, primary first.
 */
export async function startConversationRun(
  ctx: Context,
  sessionId: SessionId,
  labels: readonly string[],
): Promise<void> {
  const subject = labels[0] === undefined ? '当前检材' : `检材「${labels[0]}」`
  const others = labels.slice(1).filter(name => name.length > 0)
  // Expert guidance is system-prompt resident; this only (re)kicks the sweep.
  await promptConversation(ctx, sessionId, analysisSeed(subject, others))
}

/**
 * Create a brand-new analysis conversation inside one case's Workspace.
 *
 * This is the 「新建对话」 entry: unlike {@link openAgentSession}, it never
 * reuses the primary case thread — the whole point is a fresh context for a
 * new analysis direction, while the evidence binding, the clue library and the
 * workspace stay shared at the case level. The new session is bound to the
 * case's current packages (an explicitly picked subset must not be flattened,
 * so this mirrors `bindCaseScopeIfUnbound`: seed only when unbound) and is
 * registered in the case's conversation list for the panel.
 * @param ctx - browser plugin context.
 * @param caseId - case to open the conversation in; absent conversations fall
 *        back to the shared workbench (same as the rail's scope-less entry).
 * @param title - display title for the list block.
 * @param onOpened - called synchronously right after the Session takes the
 *        main view; same contract as {@link AgentOpenRequest.onSessionOpened}.
 *        The Host's openSession clears the selected panel as a side effect
 *        (its 'reveal' semantics end in `selectPanel(null)`), so the caller
 *        restores its own panel here, in the same tick: two store updates
 *        inside one task render as a single frame, and no intermediate
 *        host-hero flash appears.
 * @param firstMessage - the investigator's opening turn, when creation is
 *        triggered by a send rather than a click. The panel keeps the message
 *        as a local draft until now, so an abandoned 「新建会话」 leaves no
 *        empty Session behind; the text is queued after the evidence binding
 *        settles so the tools already see the case's packages.
 * @returns whether the conversation was created and opened; a false answer
 *          means the caller should surface a plain error toast.
 */
export async function createCaseConversation(
  ctx: Context,
  caseId: string | undefined,
  title: string,
  onOpened?: (() => void) | undefined,
  firstMessage?: string | undefined,
): Promise<boolean> {
  const { sessions } = ctx
  const workspaceId = await ensureCaseWorkspace(ctx, caseId)
  let sessionId: SessionId
  try {
    sessionId = await sessions.create(workspaceId === undefined ? {} : { workspaceId })
  } catch {
    try {
      sessionId = await sessions.create({})
    } catch {
      return false
    }
  }
  remember(newConversationKey(caseId ?? '', sessionId), sessionId)
  registerCaseConversation(caseId, sessionId, title)
  noteAnalysisCase(caseId)
  // 首个回合要看见本案检材：绑定等待完成再下发，别让工具在空范围上跑。
  const opening = firstMessage?.trim() ?? ''
  await bindCaseScopeIfUnbound(ctx, sessionId, caseId)
  // 先开会话再投递：promptConversation 走 reference.ready，未进入主视图的
  // 会话不保证 ready，先投递会把草稿位卡在「创建中…」。
  try {
    ctx.uiWorkspace.openSession(sessionId)
  } catch {
    return false
  }
  // Same tick as the openSession above — see the rationale in the param doc:
  // openSession's 'reveal' semantics end in selectPanel(null), so the caller's
  // restore must come last for React's batching to render the panel, not the
  // cleared state.
  onOpened?.()
  if (opening.length > 0) await promptConversation(ctx, sessionId, opening)
  return true
}

/**
 * Open a blank draft Session for 「＋ 新建会话」 — no custom composer, the
 * Host's own hero does the talking.
 *
 * The panel used to draw a private draft pane, which put a second composer
 * under the native one (the exact redundancy the investigator flagged). The
 * native route is also the only one that keeps the real input box: model
 * picker, command/@ triggers, attachments, stop button and the workspace chip
 * all come from the Host. A blank Session renders the Host hero
 * （「探索未至之境」）on its own, so "click new → type in the hero → first
 * message materialises the conversation" needs no UI from this plugin at all.
 *
 * Two details make that safe:
 * - the blank Session is created **inside the case Workspace** (and the Host
 *   reuses an existing blank one there), so the hero's workspace chip already
 *   points at the case and the first turn lands in the right 工作区;
 * - the evidence scope is bound **now**, not on submit: the first message goes
 *   through the Host composer, which this plugin never sees, so binding at
 *   click time is the only moment that still precedes the first turn.
 *
 * The Session is deliberately **not** registered in the case conversation
 * list: abandonment leaves neither a list row nor a visible empty thread, and
 * the panel claims it later, when the Host reports it non-blank.
 * @param ctx - browser plugin context.
 * @param caseId - case to open the draft in; absent = the shared workbench.
 * @param onOpened - same contract as {@link createCaseConversation}.
 * @returns the blank Session id, or undefined when the Host refused.
 */
export async function startCaseDraft(
  ctx: Context,
  caseId: string | undefined,
  onOpened?: (() => void) | undefined,
): Promise<SessionId | undefined> {
  const workspaceId = await ensureCaseWorkspace(ctx, caseId)
  let sessionId: SessionId | undefined
  if (workspaceId !== undefined) {
    try {
      // 复用该工作区里已有的空白会话：连点几次「新建」只会有同一个草稿位，
      // 不会在磁盘上堆一串空壳（宿主 createInWorkspace 的语义）。
      sessionId = await ctx.uiWorkspace.connectWorkspace(workspaceId)
    } catch {
      sessionId = undefined
    }
  }
  if (sessionId === undefined) {
    try {
      sessionId = await ctx.sessions.create({})
    } catch {
      return undefined
    }
  }
  noteAnalysisCase(caseId)
  remember(CASE_DRAFT_KEY + (caseId ?? ''), sessionId)
  // 首条消息由宿主输入框直接发出，插件拦不到提交那一刻——范围只能在这里绑。
  await bindCaseScopeIfUnbound(ctx, sessionId, caseId)
  try {
    ctx.uiWorkspace.openSession(sessionId)
  } catch {
    return undefined
  }
  // 与 createCaseConversation 同理由：openSession 的 reveal 语义以
  // selectPanel(null) 收尾，恢复面板必须是同一 tick 的最后一步。
  onOpened?.()
  return sessionId
}
