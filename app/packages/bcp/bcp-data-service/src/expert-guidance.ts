/**
 * Persistent expert guidance rendered into the analysis Agent's system prompt.
 *
 * Switching an expert binds an expert id to a session (see BcpDataService); the
 * host system-prompt section (registered by `bcp-forensics-tool`) calls
 * {@link renderExpertGuidance} on every assembly. Nothing is ever sent as a
 * conversation message — the guidance lives in the system prompt only, so the
 * transcript is untouched and history/clues survive a switch untouched.
 *
 * The composed text stacks three layers so a narrow specialty never weakens the
 * universal quality floor: expert reference → output discipline → general
 * analysis standards. The expert is a *reference*, not a script the model must
 * follow verbatim (FR-11).
 * @module @deepseek-ai/dsh-bcp-data-service/expert-guidance
 */

import type { ExpertRecord, KnowledgeEntry, KnowledgeEntryType } from './experts.ts'

/**
 * Shared output discipline injected whenever ANY expert is bound (FR-6).
 * Forbids plain-text conclusions and mandates a guided, interactive path.
 */
export const EXPERT_OUTPUT_DISCIPLINE = `你是线索分析的协作引导者，不是结论播报器。严格遵守以下输出纪律：
1. 禁止直接输出纯文本结论。任何定性/判断都必须走「提出研判假设 → 列出支撑证据（逐字引文 + record_id + 时间方向）→ 指明待核实要素 → 给出下一步动作」的路径。
2. 全程引导式、交互式推进：用逐步递进的提问与用户确认关键要素（对象、行为、时间、地点、手段、涉案物种/制品、流向、证据来源），不一次性倒出完整结论。
3. 每一步先确认关键要素再推演：要素不全时主动追问缺项，不得在缺少关键要素时强行定性。
4. 逻辑推演必须可验证：给出的每条推断都标注依据（来自哪条证据/哪次工具查询），并允许用户质疑后回查修正。
5. 专家内容是研判思路参考，不是必须照搬的脚本：结合本案实际证据灵活运用；当线索特征与专家框架不完全吻合时，可以裁剪、补充或偏离，并说明偏离理由。`

/**
 * Universal analysis standards, always active when an expert guides (the same
 * quality floor `analysisSeed` used to close the opening message). Kept here so
 * 「七何 / 分级 / 互证 / 覆盖声明」 survive the move from a sent seed to the
 * persistent system prompt.
 */
export const GENERAL_ANALYSIS_DISCIPLINE = `分析路径由你决定——先摸数据形状还是先追某个疑点、按模块扫还是按人/账户/资金追、用 bcp_* 工具逐条查还是写代码批量关联，都跟随数据走。开场用一句话说明你选择的路径与理由。
线索验收标准（每条落库前逐项过一遍）：
1. 七何要素（何人/何事/何时精确到时分/何地含群名/何人共犯/何手段/何因定性）能填多少填多少；evidence 必须逐字引用原文，带时间、说话人方向（[本机发送]/[对方发来]）与真实 record_id；
2. suspicion 分级（direct/suspicious/background）必须写明判定依据；direct 级落库前必须回查原始记录核对引文与方向，核对不上降级 suspicious；
3. 聊天黑话/暗语从对话上下文推断含义，原话保留不改写；推不出的写（疑指X，待核实），不许编造释义；
4. 跨模块互相印证的发现归并为一条多源线索并建链；单源命中如实标注单源；与库内已有线索指向同一事件的，合并进链而不是另落新条；
5. 高危信号（暴力/命案类词汇）即使 0 命中，也要在报告覆盖清单里声明扫过哪些词、哪些数据族确认为沉默（沉默是排除性证据）。
工具自选：bcp_stats/bcp_query 等查询工具、bcp_run_code 写 Python 代码做跨模块关联/统计/正则挖掘（数据量大结论小的计算优先写代码，省去多轮拉取）、沙箱 shell 跑脚本均可。
报告（bcp_export_report）必须含方向覆盖清单：查了什么、哪些方向无数据或 0 命中、各扫过哪些词。`

/** Grouping labels for the knowledge-base section, in render order. */
const KNOWLEDGE_TYPE_LABELS: Record<KnowledgeEntryType, string> = {
  slang: '黑话/术语',
  clueType: '线索类型',
  methodology: '分析方法',
  discipline: '纪律提醒',
  other: '其他',
}

const KNOWLEDGE_TYPE_ORDER: readonly KnowledgeEntryType[] = ['slang', 'clueType', 'methodology', 'discipline', 'other']

/** Per-entry content cap so one long entry cannot dominate the prompt. */
const KNOWLEDGE_ENTRY_CAP = 300

/** Whole-section cap: the knowledge base must stay a reference, not a novel. */
const KNOWLEDGE_SECTION_CAP = 6_000

/**
 * What actually reached the model's system prompt.
 *
 * 知识库的两层上限（单条 300 字 / 整段 6000 字）是必要的——它们把提示词长度
 * 和推理成本钉死，但**截断必须是可见的**：UI 允许存 200 条，实测一个 1828 字
 * 的条目只进去 311 字、30 条只进去 20 条，编辑端完全看不出来哪条没生效。
 * 这个报告跟着 `/bcp/api/experts/detail` 一起返回，前端据此把条目标成
 * 「未注入 / 已截断」。
 */
export interface KnowledgeInjectionReport {
  /** 存的条目总数。 */
  total: number
  /** 真正进入提示词的条数。 */
  entries: number
  /** 真正进入提示词的字符数（含标题/标签，与按段预算同口径）。 */
  chars: number
  /** 一个字都没进入提示词的条目 id（被整段预算挤掉）。 */
  truncated: string[]
  /** 进入了但正文被 300 字上限截短的条目 id。 */
  clipped: string[]
  /** 该专家的整段预算（字符）与单条预算，便于 UI 显示「上限」原因。 */
  sectionCap: number
  entryCap: number
}

/** Render the distilled knowledge entries grouped by type (empty when none). */
function renderKnowledgeBase(entries: KnowledgeEntry[] | undefined): { text: string, report: KnowledgeInjectionReport } {
  const empty: KnowledgeInjectionReport = {
    total: entries?.length ?? 0, entries: 0, chars: 0, truncated: [], clipped: [],
    sectionCap: KNOWLEDGE_SECTION_CAP, entryCap: KNOWLEDGE_ENTRY_CAP,
  }
  if (entries === undefined || entries.length === 0) return { text: '', report: empty }
  const groups = new Map<KnowledgeEntryType, KnowledgeEntry[]>()
  for (const entry of entries) {
    const list = groups.get(entry.type) ?? []
    list.push(entry)
    groups.set(entry.type, list)
  }
  const lines: string[] = []
  let budget = KNOWLEDGE_SECTION_CAP
  let injected = 0
  let injectedChars = 0
  const truncated: string[] = []
  const clipped: string[] = []
  for (const type of KNOWLEDGE_TYPE_ORDER) {
    const list = groups.get(type)
    if (list === undefined) continue
    lines.push(`【${KNOWLEDGE_TYPE_LABELS[type]}】`)
    let omitted = 0
    for (const entry of list) {
      if (budget <= 0) {
        // 剩下的全部省略：逐个记 id，UI 才能精确标出「这条没进模型」。
        truncated.push(entry.id)
        omitted += 1
        continue
      }
      const over = entry.content.length > KNOWLEDGE_ENTRY_CAP
      const content = over ? `${entry.content.slice(0, KNOWLEDGE_ENTRY_CAP)}…` : entry.content
      if (over) clipped.push(entry.id)
      const tags = entry.tags.length > 0 ? `（标签：${entry.tags.join('、')}）` : ''
      const line = `- ${entry.title}${tags}：${content}`
      budget -= line.length
      lines.push(line)
      injected += 1
      injectedChars += line.length
    }
    if (omitted > 0) lines.push(`- （条目过多，其余 ${omitted} 条已省略）`)
  }
  return {
    text: lines.join('\n'),
    report: {
      total: entries.length, entries: injected, chars: injectedChars,
      truncated, clipped, sectionCap: KNOWLEDGE_SECTION_CAP, entryCap: KNOWLEDGE_ENTRY_CAP,
    },
  }
}

/**
 * 只算「注入报告」，不渲染提示词正文——详情接口用。
 *
 * 与 {@link renderExpertGuidance} 共用同一个 `renderKnowledgeBase`，所以报告的
 * 口径永远等于真正注入的口径（不会出现「报告说进了 20 条、实际进了 19 条」）。
 * @param expert - 专家记录；未找到时返回 undefined。
 * @returns 注入报告；专家不存在时为 undefined。
 */
export function knowledgeInjectionReport(expert: ExpertRecord | undefined): KnowledgeInjectionReport | undefined {
  if (expert === undefined) return undefined
  return renderKnowledgeBase(expert.knowledge).report
}

/**
 * Compose the effective guidance text for a bound expert.
 * @returns empty string when the expert record is missing (deleted after bind).
 */
export function renderExpertGuidance(expert: ExpertRecord | undefined): string {
  if (expert === undefined) return ''
  const profession = expert.profession.trim()
  const identity = `本次研判参考「${expert.name}」${profession.length > 0 ? `（${profession}）` : ''}的专项分析思路。`
    + '该专家提供的是分析参考与研判指引，请结合本案实际证据灵活运用；可根据线索实际情况裁剪、补充或偏离框架，偏离时请说明理由。'
  const knowledge = renderKnowledgeBase(expert.knowledge)
  return [
    identity,
    '',
    expert.promptMd.trim(),
    ...(knowledge.text.length > 0
      ? ['', '── 专家知识库（历次研判沉淀，按类型分组；与上方框架互补使用）──', knowledge.text]
      : []),
    '',
    '── 输出纪律（始终生效，覆盖所有专项专家）──',
    EXPERT_OUTPUT_DISCIPLINE,
    '',
    '── 通用研判纪律（始终生效）──',
    GENERAL_ANALYSIS_DISCIPLINE,
  ].join('\n')
}
